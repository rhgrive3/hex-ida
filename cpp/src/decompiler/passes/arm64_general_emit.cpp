#include "decompiler/passes/arm64_general_emit.hpp"
#include "decompiler/passes/arm64_frame_helpers.hpp"

namespace hex::decompiler::passes {

static hex::Arena* g_general_scratch_arena = nullptr;
static uint64_t g_rodata_va = 0ULL;
static const uint8_t* g_rodata_ptr = nullptr;
static uint32_t g_rodata_len = 0u;
static uint32_t g_general_loss_flags = 0u;

static constexpr uint32_t kLossUnresolvedIndirectBranch = (1u << 0);
static constexpr uint32_t kLossUnknownCallArgs          = (1u << 1);
[[maybe_unused]] static constexpr uint32_t kLossDroppedTailCall = (1u << 2);
static constexpr uint32_t kLossUnsupportedInsn          = (1u << 3);
static constexpr uint32_t kLossIndirectCall             = (1u << 4);

void set_general_scratch_arena(hex::Arena* scratch) {
  g_general_scratch_arena = scratch;
}

void set_general_rodata_slice(uint64_t va, const uint8_t* ptr, uint32_t len) {
  g_rodata_va = va;
  g_rodata_ptr = ptr;
  g_rodata_len = len;
}

void clear_general_rodata_slice() {
  g_rodata_va = 0ULL;
  g_rodata_ptr = nullptr;
  g_rodata_len = 0u;
}

void reset_general_loss_flags() {
  g_general_loss_flags = 0u;
}

void add_general_loss_flags(uint32_t flags) {
  g_general_loss_flags |= flags;
}

uint32_t get_general_loss_flags() {
  return g_general_loss_flags;
}

namespace {

static constexpr uint32_t kMinGeneralWords = 1u;
static constexpr uint32_t kMaxGeneralWords = 8192u;
static constexpr uint32_t kMaxNormNameLen = 512u;
static constexpr uint32_t kMaxGlobals = 2048u;
static constexpr uint32_t kMaxCallees = 2048u;
static constexpr uint32_t kMaxTextCap = 131072u;
static constexpr uint32_t kMaxLineMapCap = 8192u;
static constexpr uint32_t kMaxJumpTables = 32u;
static constexpr uint32_t kMaxJumpTableCases = 256u;
static constexpr uint32_t kMaxSpSlots = 192u;

static bool read_rodata_bytes(
    uint64_t va,
    uint32_t nbytes,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    uint8_t* out) {
  if (!out || nbytes == 0u) return false;
  if (g_rodata_ptr && g_rodata_len > 0u && va >= g_rodata_va) {
    const uint64_t off = va - g_rodata_va;
    const uint64_t rlen = static_cast<uint64_t>(g_rodata_len);
    if (off <= rlen && static_cast<uint64_t>(nbytes) <= rlen - off) {
      for (uint32_t k = 0u; k < nbytes; ++k) out[k] = g_rodata_ptr[off + k];
      return true;
    }
  }
  if (words && word_count > 0u && va >= base_addr) {
    const uint64_t off = va - base_addr;
    const uint64_t clen = static_cast<uint64_t>(word_count) * 4ULL;
    if (off <= clen && static_cast<uint64_t>(nbytes) <= clen - off) {
      for (uint32_t k = 0u; k < nbytes; ++k) {
        const uint64_t bo = off + k;
        out[k] = static_cast<uint8_t>((words[bo >> 2u] >> ((bo & 3u) * 8u)) & 0xFFu);
      }
      return true;
    }
  }
  return false;
}

static bool read_rodata_u8(uint64_t va, const uint32_t* words, uint32_t word_count, uint64_t base_addr, uint8_t* out) {
  return read_rodata_bytes(va, 1u, words, word_count, base_addr, out);
}

static bool read_rodata_s8(uint64_t va, const uint32_t* words, uint32_t word_count, uint64_t base_addr, int8_t* out) {
  uint8_t b = 0u;
  if (!read_rodata_u8(va, words, word_count, base_addr, &b)) return false;
  *out = static_cast<int8_t>(b);
  return true;
}

static bool read_rodata_u16(uint64_t va, const uint32_t* words, uint32_t word_count, uint64_t base_addr, uint16_t* out) {
  uint8_t b[2];
  if (!read_rodata_bytes(va, 2u, words, word_count, base_addr, b)) return false;
  *out = static_cast<uint16_t>(static_cast<uint16_t>(b[0]) | (static_cast<uint16_t>(b[1]) << 8u));
  return true;
}

static bool read_rodata_s16(uint64_t va, const uint32_t* words, uint32_t word_count, uint64_t base_addr, int16_t* out) {
  uint16_t v = 0u;
  if (!read_rodata_u16(va, words, word_count, base_addr, &v)) return false;
  *out = static_cast<int16_t>(v);
  return true;
}

static bool read_rodata_u32(uint64_t va, const uint32_t* words, uint32_t word_count, uint64_t base_addr, uint32_t* out) {
  uint8_t b[4];
  if (!read_rodata_bytes(va, 4u, words, word_count, base_addr, b)) return false;
  *out = static_cast<uint32_t>(b[0]) |
         (static_cast<uint32_t>(b[1]) << 8u) |
         (static_cast<uint32_t>(b[2]) << 16u) |
         (static_cast<uint32_t>(b[3]) << 24u);
  return true;
}

static bool read_rodata_s32(uint64_t va, const uint32_t* words, uint32_t word_count, uint64_t base_addr, int32_t* out) {
  uint32_t v = 0u;
  if (!read_rodata_u32(va, words, word_count, base_addr, &v)) return false;
  *out = static_cast<int32_t>(v);
  return true;
}

static bool read_rodata_u64(uint64_t va, const uint32_t* words, uint32_t word_count, uint64_t base_addr, uint64_t* out) {
  uint8_t b[8];
  if (!read_rodata_bytes(va, 8u, words, word_count, base_addr, b)) return false;
  *out = static_cast<uint64_t>(b[0]) |
         (static_cast<uint64_t>(b[1]) << 8u) |
         (static_cast<uint64_t>(b[2]) << 16u) |
         (static_cast<uint64_t>(b[3]) << 24u) |
         (static_cast<uint64_t>(b[4]) << 32u) |
         (static_cast<uint64_t>(b[5]) << 40u) |
         (static_cast<uint64_t>(b[6]) << 48u) |
         (static_cast<uint64_t>(b[7]) << 56u);
  return true;
}

struct JumpTableInfo {
  uint32_t br_idx;
  uint32_t load_idx;
  uint8_t br_reg;
  uint8_t index_reg;
  bool index_is32;
  bool index_clobbered;
  bool resolved;
  bool is_func_table;
  bool is_indirect_tail;
  bool has_default_target;
  uint64_t default_target;
  uint32_t case_count;
  uint64_t* case_targets;
};

struct SpSlot {
  int64_t canon_off;
  uint32_t slot_id;
  uint8_t width;
  bool is_fp;
  bool conflicted;
  bool written;
  bool live_in_arg;
  bool is_callee_save_spill;
  bool spill_bad;
  uint8_t spill_reg;
  uint8_t spill_store_count;
};

struct SpPromoState {
  static constexpr int64_t kUnvisited = (-9223372036854775807LL - 1LL);
  static constexpr uint32_t kMaxStackArgs = 16u;
  static constexpr uint32_t kMaxProbeAllocas = 4u;
  struct ProbeAlloca {
    uint32_t emit_idx;
    uint32_t hi_reg;
    uint32_t rem_reg;
    bool has_rem;
  };
  bool active;
  bool all_sp_promoted;
  bool omit_x29_sp_mov;
  bool x29_fixed_valid;
  bool has_dynamic_sp;
  bool alloca_split_active;
  bool sp_used_after_alloca;
  bool escaped_const_frame;
  uint32_t escaped_frame_size;
  int64_t x29_canon_off;
  int64_t min_sp_off;
  int64_t* insn_sp_off;
  uint8_t* elide_sp_restore;
  struct RegAlloca {
    uint32_t emit_idx;
    uint32_t rd;
  };
  static constexpr uint32_t kMaxRegAllocas = 8u;
  ProbeAlloca probe_allocas[kMaxProbeAllocas];
  uint32_t probe_alloca_count;
  RegAlloca reg_allocas[kMaxRegAllocas];
  uint32_t reg_alloca_count;
  SpSlot slots[kMaxSpSlots];
  uint32_t slot_count;
  uint32_t stack_arg_count;
  uint32_t live_in_stack_arg_mask;

  const SpSlot* find_promoted(int64_t canon_off, uint8_t width, bool is_fp) const {
    if (!active) return nullptr;
    for (uint32_t i = 0u; i < slot_count; ++i) {
      if (slots[i].canon_off == canon_off) {
        if (!slots[i].conflicted && slots[i].width == width && slots[i].is_fp == is_fp) {
          return &slots[i];
        }
        return nullptr;
      }
    }
    return nullptr;
  }
};

static inline bool is_ascii_alpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

static inline bool is_ascii_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ident_char(char c) {
  return is_ascii_alpha(c) || is_ascii_digit(c) || c == '_';
}

static inline int64_t sign_extend(uint64_t v, uint32_t bits) {
  const uint64_t mask = (bits >= 64u) ? ~0ULL : ((1ULL << bits) - 1ULL);
  const uint64_t sign = 1ULL << (bits - 1u);
  const uint64_t masked = v & mask;
  return static_cast<int64_t>((masked ^ sign) - sign);
}

// ARM64 DecodeBitMasks(N, imms, immr) for logical immediate instructions.
static bool decode_bitmask_imm(uint32_t N, uint32_t imms, uint32_t immr, bool is64, uint64_t* out_val) {
  if (!is64 && N != 0u) return false;
  const uint32_t combined = ((N & 1u) << 6u) | ((~imms) & 0x3Fu);
  if (combined == 0u) return false;
  uint32_t len = 0u;
  for (uint32_t b = 6u; b > 0u; --b) {
    if ((combined & (1u << b)) != 0u) {
      len = b;
      break;
    }
  }
  if (len == 0u) return false;
  const uint32_t levels = (1u << len) - 1u;
  const uint32_t S = imms & levels;
  if (S == levels) return false;
  const uint32_t R = immr & levels;
  const uint32_t esize = 1u << len;
  const uint32_t ones = S + 1u;
  uint64_t welem = (ones >= 64u) ? ~0ULL : ((1ULL << ones) - 1ULL);
  // Rotate right within esize bits.
  const uint32_t rot = R & (esize - 1u);
  if (rot != 0u) {
    const uint64_t emask = (esize >= 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);
    welem = ((welem >> rot) | (welem << (esize - rot))) & emask;
  }
  // Replicate element across 64 bits.
  uint64_t res = welem;
  for (uint32_t shift = esize; shift < 64u; shift <<= 1u) {
    res |= (res << shift);
  }
  if (!is64) res &= 0xFFFFFFFFULL;
  *out_val = res;
  return true;
}



struct TextBuf {
  char* data;
  uint32_t cap;
  uint32_t len;
  uint32_t line_no;
  bool overflow;
  HexLineMapEntry* lm;
  uint32_t lm_cap;
  uint32_t lm_count;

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

  void put_u64_dec(uint64_t val) {
    char tmp[24];
    uint32_t n = 0u;
    do {
      tmp[n++] = static_cast<char>('0' + (val % 10u));
      val /= 10u;
    } while (val != 0u);
    while (n > 0u) put_char(tmp[--n]);
  }

  void put_imm(uint64_t val) {
    if (val >= 100ULL) {
      put_str("0x");
      put_u64_hex(val, true);
      if (val > 0xFFFFFFFFULL) put_str("ULL");
    } else {
      put_u64_dec(val);
    }
  }

  void put_fmov_imm(double v) {
    if (v < 0.0) {
      put_char('-');
      v = -v;
    }
    const uint64_t scaled = static_cast<uint64_t>(v * 10000000.0 + 0.5);
    put_u64_dec(scaled / 10000000ULL);
    put_char('.');
    uint64_t frac = scaled % 10000000ULL;
    char digits[7];
    for (int i = 6; i >= 0; --i) {
      digits[i] = static_cast<char>('0' + (frac % 10ULL));
      frac /= 10ULL;
    }
    int last = 6;
    while (last > 0 && digits[last] == '0') --last;
    for (int i = 0; i <= last; ++i) put_char(digits[i]);
  }

  // Exact integer formatting of ARM64 VFPExpandImm(imm8) for all 256 encodings (0 rounding error).
  void put_fmov_imm8(uint32_t imm8) {
    if (((imm8 >> 7u) & 1u) != 0u) put_char('-');
    const uint32_t b6 = (imm8 >> 6u) & 1u;
    const uint32_t b54 = (imm8 >> 4u) & 3u;
    const uint32_t frac4 = imm8 & 0xFu;
    const uint32_t shift = (b6 == 0u) ? (4u + b54) : b54;  // e + 3 in [0, 7]
    const uint64_t num = static_cast<uint64_t>(16u + frac4) << shift;
    put_u64_dec(num >> 7u);
    put_char('.');
    uint64_t frac = (num & 127ULL) * 78125ULL;
    char digits[7];
    for (int i = 6; i >= 0; --i) {
      digits[i] = static_cast<char>('0' + (frac % 10ULL));
      frac /= 10ULL;
    }
    int last = 6;
    while (last > 0 && digits[last] == '0') --last;
    for (int i = 0; i <= last; ++i) put_char(digits[i]);
  }

  void put_reg_x(uint32_t r) {
    if (r == 31u) {
      put_str("0ULL");
      return;
    }
    put_char('x');
    put_u64_dec(r);
  }

  void put_reg_x_or_sp(uint32_t r) {
    if (r == 31u) {
      put_str("sp");
      return;
    }
    put_char('x');
    put_u64_dec(r);
  }

  void put_reg_d(uint32_t r) {
    put_char('d');
    put_u64_dec(r & 31u);
  }

  void put_reg_q(uint32_t r) {
    put_char('q');
    put_u64_dec(r & 31u);
  }

  void record_line(uint64_t va) {
    if (!lm || lm_count >= lm_cap) return;
    lm[lm_count].line_no = line_no;
    lm[lm_count].block_id = 0u;
    lm[lm_count].addr = va;
    ++lm_count;
  }
};

static bool normalize_func_name(
    const char* raw,
    uint32_t raw_len,
    uint64_t base_addr,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if (!raw || raw_len == 0u) {
    TextBuf tb{out_buf, out_cap, 0u, 1u, false, nullptr, 0u, 0u};
    tb.put_str("sub_");
    tb.put_u64_hex(base_addr, false);
    if (tb.overflow) return false;
    *out_len = tb.len;
    return true;
  }
  if (raw_len >= 2u && (raw[0] == '-' || raw[0] == '+') && raw[1] == '[') {
    return false;
  }
  uint32_t start = 0u;
  while (start < raw_len && raw[start] == '_') ++start;
  uint32_t rem = raw_len - start;
  if (rem == 0u || out_cap < 2u) return false;
  if (rem >= kMaxNormNameLen) rem = kMaxNormNameLen - 1u;
  if (rem + 1u > out_cap) rem = out_cap - 1u;
  for (uint32_t i = 0u; i < rem; ++i) {
    const char c = raw[start + i];
    out_buf[i] = is_ident_char(c) ? c : '_';
  }
  out_buf[rem] = '\0';
  if (is_ascii_digit(out_buf[0])) return false;
  *out_len = rem;
  return true;
}

struct GlobalEntry {
  uint64_t addr;
  bool needs_addr_of;
};

struct CmpState {
  bool valid = false;
  bool is32 = false;
  bool is_fp = false;
  bool is_imm = false;
  bool is_cmn = false;
  bool is_tst = false;
  bool is_bic = false;
  bool lhs_is_sp = false;
  uint32_t lhs_reg = 0u;
  uint32_t rhs_reg = 0u;
  uint64_t rhs_imm = 0ULL;
  uint8_t rhs_kind = 0u;          // 0=plain reg/imm, 1=shifted reg, 2=extended reg, 3=post-op self rd (TST/BICS)
  uint8_t rhs_shift_or_opt = 0u;  // shift_type (0..3) or ext option (0..7)
  uint8_t rhs_amount = 0u;        // imm6 (0..63) or imm3 (0..7)
  bool is_nzcv_var = false;
  bool is_ccmp = false;
  bool ccmp_else_val = false;
  uint32_t ccmp_outer_cond = 0u;
  const CmpState* ccmp_outer = nullptr;
  bool is_snap = false;
  uint32_t snap_id = 0u;
  uint32_t snap_cond = 0u;
};

static inline CmpState make_nzcv_cmp(bool is32 = false) {
  CmpState c{};
  c.valid = true;
  c.is32 = is32;
  c.is_nzcv_var = true;
  return c;
}

static inline CmpState make_snap_cmp(uint32_t snap_id, uint32_t snap_cond) {
  CmpState c{};
  c.valid = true;
  c.is_snap = true;
  c.snap_id = snap_id;
  c.snap_cond = snap_cond & 0xFu;
  return c;
}

struct AnalysisCtx {
  uint32_t gpr_read_before_write;  // bits 0..30
  uint32_t gpr_written;            // bits 0..30
  uint32_t gpr_written_32;         // bits 0..30: written by a 32-bit W-op
  uint32_t gpr_written_64;         // bits 0..30: written by a 64-bit X-op
  uint32_t gpr_read_64;            // bits 0..30: read as 64-bit X-op / pointer / call arg / ret
  uint32_t gpr_signed_ev;          // bits 0..30: signed 32-bit evidence (CMP W lt/le/gt/ge, ASR, SDIV, SXTW, TBZ#31)
  uint32_t gpr_unsigned_ev;        // bits 0..30: unsigned 32-bit evidence (CMP W lo/ls/hi/hs, LSR, UDIV)
  uint32_t gpr_wrap_arith_32;      // bits 0..30: used in 32-bit wrapping ADD/SUB/MUL/LSL (keep uint32_t)
  uint32_t gpr_narrow_u32;         // bits 0..30: finalized uint32_t locals
  uint32_t gpr_narrow_i32;         // bits 0..30: finalized int32_t locals
  uint32_t gpr_written_insn;       // per-instruction non-call write tracker
  uint32_t gpr_read_insn;          // per-instruction GPR read tracker
  uint32_t fp_read_insn;           // per-instruction FP read tracker
  uint32_t fp_written_insn;        // per-instruction FP write tracker
  uint32_t gpr_used;               // bits 0..30
  uint32_t fp_read_before_write;   // bits 0..31 (d0..d31)
  uint32_t fp_written;             // bits 0..31
  uint32_t fp_used;                // bits 0..31
  uint32_t fp_read;                // bits 0..31
  uint32_t q_used;                 // bits 0..31
  uint32_t q_written;              // bits 0..31
  bool uses_sp;
  bool uses_uint8;
  bool uses_int8;
  bool uses_uint16;
  bool uses_int16;
  bool uses_uint32;
  bool uses_int32;
  bool uses_uint64_t;
  bool uses_int64_t;
  bool uses_uintptr;
  bool uses_uint128;
  uint32_t fp_single_mask;
  uint32_t fp_double_mask;
  uint32_t fp_param_single_mask;
  uint32_t fp_param_double_mask;
  uint32_t fp_reg_is_f32;          // bits 0..31: 1 if dN currently holds promoted f32, 0 if raw/f64
  bool uses_nzcv;
  bool uses_sw_idx;
  bool uses_fp_bitcast;
  uint32_t neon_helper_mask;  // bits: 0=vadd,1=vsub,2=vmul,3=vmla,4=vmls,5=vshl,6=vshru,7=vshrs,8=vaddv,9=vaddlv,10=vdup
  bool uses_math;
  bool has_unknown_call;
  bool has_ret;
  bool has_ext_tail_call;
  bool returns_double;
  bool returns_float;
  bool returns_int32;
  bool returns_value;
  bool last_ret_is_fp;
  bool x0_read_since_write;
  bool x1_read_since_write;
  bool x1_def_before_ret;
  bool d0_read_since_write;
  bool d0_compared;
  bool d0_stored_since_write;
  uint8_t last_d0_width;  // 0=unknown, 1=f32 (s0), 2=f64 (d0)
  bool x0_written_32;
  bool x0_written_64;
  bool last_x0_is32;
  uint32_t ret_fp_count;
  uint32_t ret_f32_count;
  uint32_t ret_f64_count;
  uint32_t ret_gpr_count;
  uint32_t ret_int32_count;
  uint32_t ret_int64_count;
  bool table_overflow;
  const char* norm_name;
  uint32_t norm_len;
  uint32_t int_param_count;
  uint32_t fp_param_count;
  bool is_swift_abi;
  bool has_sret_x8;
  bool has_swift_self;
  bool has_swift_error;
  bool has_swift_async;
  const JumpTableInfo* jts;
  uint32_t jt_count;
  const uint8_t* call_argc;
  const uint8_t* call_ret_dead;
  uint8_t* ret_x1_live;
  const SpPromoState* sp_promo;
  uint32_t cur_insn_idx;
  const uint32_t* words;
  const uint8_t* is_label;
  uint64_t adrp_page[31];
  bool adrp_valid[31];
  uint64_t saved_adrp_page[31];
  bool saved_adrp_valid[31];
  bool adrp_consumed[31];
  uint32_t adrp_def_idx[31];
  uint32_t adrp_consume_idx[31];
  static constexpr uint32_t kMaxAdrpSlots = 16u;
  int64_t adrp_slot_off[kMaxAdrpSlots];
  uint64_t adrp_slot_page[kMaxAdrpSlots];
  bool adrp_slot_valid[kMaxAdrpSlots];
  GlobalEntry globals[kMaxGlobals];
  uint32_t global_count;
  uint64_t callees[kMaxCallees];
  uint32_t callee_count;

  void mark_gpr_read(uint32_t r, bool is64 = true) {
    if (r >= 31u) return;
    const uint32_t bit = 1u << r;
    gpr_used |= bit;
    gpr_read_insn |= bit;
    if (is64) gpr_read_64 |= bit;
    if ((gpr_written & bit) == 0u) {
      gpr_read_before_write |= bit;
    }
    if (r == 0u) x0_read_since_write = true;
    if (r == 1u) {
      x1_read_since_write = true;
      x1_def_before_ret = false;
    }
  }

  void mark_gpr_signed32(uint32_t r) {
    if (r < 31u) gpr_signed_ev |= (1u << r);
  }

  void mark_gpr_unsigned32(uint32_t r) {
    if (r < 31u) gpr_unsigned_ev |= (1u << r);
  }
  void mark_gpr_wrap32(uint32_t r) {
    if (r < 31u) gpr_wrap_arith_32 |= (1u << r);
  }

  bool is_gpr_u32(uint32_t r) const {
    return r < 31u && ((gpr_narrow_u32 & (1u << r)) != 0u);
  }

  bool is_gpr_i32(uint32_t r) const {
    return r < 31u && ((gpr_narrow_i32 & (1u << r)) != 0u);
  }

  bool is_gpr_narrow32(uint32_t r) const {
    return r < 31u && (((gpr_narrow_u32 | gpr_narrow_i32) & (1u << r)) != 0u);
  }

  void clear_adrp(uint32_t r) {
    if (r >= 31u) return;
    adrp_valid[r] = false;
    saved_adrp_valid[r] = false;
    adrp_consumed[r] = false;
  }

  void clear_adrp_slots() {
    for (uint32_t k = 0u; k < kMaxAdrpSlots; ++k) adrp_slot_valid[k] = false;
  }

  void invalidate_adrp_slot_range(int64_t off, int64_t bytes) {
    for (uint32_t k = 0u; k < kMaxAdrpSlots; ++k) {
      if (!adrp_slot_valid[k]) continue;
      if (off < adrp_slot_off[k] + 8LL && off + bytes > adrp_slot_off[k]) {
        adrp_slot_valid[k] = false;
      }
    }
  }

  void set_adrp_slot(int64_t off, uint64_t page) {
    invalidate_adrp_slot_range(off, 8LL);
    for (uint32_t k = 0u; k < kMaxAdrpSlots; ++k) {
      if (!adrp_slot_valid[k]) {
        adrp_slot_off[k] = off;
        adrp_slot_page[k] = page;
        adrp_slot_valid[k] = true;
        return;
      }
    }
    adrp_slot_off[0] = off;
    adrp_slot_page[0] = page;
    adrp_slot_valid[0] = true;
  }

  bool lookup_adrp_slot(int64_t off, uint64_t* out_page) const {
    for (uint32_t k = 0u; k < kMaxAdrpSlots; ++k) {
      if (adrp_slot_valid[k] && adrp_slot_off[k] == off) {
        if (out_page) *out_page = adrp_slot_page[k];
        return true;
      }
    }
    return false;
  }

  void mark_gpr_write(uint32_t r, bool is64 = true) {
    if (r >= 31u) return;
    const uint32_t bit = 1u << r;
    gpr_used |= bit;
    gpr_written |= bit;
    gpr_written_insn |= bit;
    if (is64) gpr_written_64 |= bit;
    else gpr_written_32 |= bit;
    clear_adrp(r);
    if (r == 0u) {
      last_ret_is_fp = false;
      x0_read_since_write = false;
      last_x0_is32 = !is64;
      if (is64) x0_written_64 = true;
      else x0_written_32 = true;
    } else if (r == 1u) {
      x1_read_since_write = false;
      x1_def_before_ret = true;
    }
  }

  void mark_fp_read(uint32_t r, int width = 0) {
    r &= 31u;
    fp_used |= (1u << r);
    fp_read |= (1u << r);
    fp_read_insn |= (1u << r);
    if (((fp_written | q_written) & (1u << r)) == 0u) {
      fp_read_before_write |= (1u << r);
      if (width == 1) fp_param_single_mask |= (1u << r);
      else if (width == 2) fp_param_double_mask |= (1u << r);
    }
    if (r == 0u) d0_read_since_write = true;
  }

  void mark_fp_write(uint32_t r, int width = 0) {
    r &= 31u;
    fp_used |= (1u << r);
    fp_written |= (1u << r);
    fp_written_insn |= (1u << r);
    if (r == 0u) {
      last_ret_is_fp = true;
      d0_read_since_write = false;
      d0_compared = false;
      d0_stored_since_write = false;
      if (width != 0) last_d0_width = static_cast<uint8_t>(width);
    }
  }

  void mark_fp_written_raw(uint32_t r) {
    const uint32_t bit = 1u << (r & 31u);
    fp_written |= bit;
    fp_written_insn |= bit;
  }

  void set_fp_is_f32(uint32_t r, bool is_f32) {
    if (r >= 32u) return;
    if (is_f32) fp_reg_is_f32 |= (1u << r);
    else fp_reg_is_f32 &= ~(1u << r);
  }

  void mark_q(uint32_t r) {
    q_used |= (1u << (r & 31u));
    uses_uint128 = true;
  }

  void mark_q_write(uint32_t r) {
    const uint32_t bit = 1u << (r & 31u);
    q_used |= bit;
    q_written |= bit;
    fp_written_insn |= bit;
    uses_uint128 = true;
  }

  void add_global(uint64_t addr, bool addr_of) {
    for (uint32_t i = 0u; i < global_count; ++i) {
      if (globals[i].addr == addr) {
        if (addr_of) globals[i].needs_addr_of = true;
        return;
      }
    }
    if (global_count < kMaxGlobals) {
      globals[global_count].addr = addr;
      globals[global_count].needs_addr_of = addr_of;
      ++global_count;
    } else {
      table_overflow = true;
    }
  }

  void add_callee(uint64_t addr) {
    for (uint32_t i = 0u; i < callee_count; ++i) {
      if (callees[i] == addr) return;
    }
    if (callee_count < kMaxCallees) {
      callees[callee_count++] = addr;
    } else {
      table_overflow = true;
    }
  }

  void sort_tables() {
    for (uint32_t i = 1u; i < global_count; ++i) {
      const GlobalEntry key = globals[i];
      uint32_t j = i;
      while (j > 0u && globals[j - 1u].addr > key.addr) {
        globals[j] = globals[j - 1u];
        --j;
      }
      globals[j] = key;
    }
    for (uint32_t i = 1u; i < callee_count; ++i) {
      const uint64_t key = callees[i];
      uint32_t j = i;
      while (j > 0u && callees[j - 1u] > key) {
        callees[j] = callees[j - 1u];
        --j;
      }
      callees[j] = key;
    }
  }
};

static bool is_internal_target(uint64_t target, uint64_t base_addr, uint32_t word_count, uint32_t* out_idx) {
  if (target < base_addr) return false;
  const uint64_t diff = target - base_addr;
  if ((diff & 3ULL) != 0ULL) return false;
  const uint64_t idx = diff >> 2u;
  if (idx >= static_cast<uint64_t>(word_count)) return false;
  if (out_idx) *out_idx = static_cast<uint32_t>(idx);
  return true;
}

static bool insn_reads_nzcv(uint32_t w) {
  if ((w & 0xFF000010u) == 0x54000000u) return true;  // B.cond
  if ((w & 0x3FE00800u) == 0x1A800000u) return true;  // CSEL/CSINC/CSINV/CSNEG
  if ((w & 0x3FE00410u) == 0x3A400000u) return true;  // CCMP/CCMN
  if ((w & 0x1FE0FC00u) == 0x1A000000u) return true;  // ADC/ADCS/SBC/SBCS
  if ((w & 0xFF200C00u) == 0x1E200C00u && ((w >> 22u) & 3u) <= 1u) return true;  // FCSEL
  if ((w & 0xFF200C00u) == 0x1E200400u && ((w >> 22u) & 3u) <= 1u) return true;  // FCCMP/FCCMPE
  return false;
}

static bool insn_writes_nzcv(uint32_t w) {
  if ((w & 0x1F800000u) == 0x12000000u && ((w >> 29u) & 3u) == 3u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    uint64_t imm = 0ULL;
    return decode_bitmask_imm((w >> 22u) & 1u, (w >> 10u) & 0x3Fu, (w >> 16u) & 0x3Fu, is64, &imm);
  }
  if ((w & 0x1F800000u) == 0x11000000u && ((w >> 29u) & 1u) != 0u) return true;  // ADDS/SUBS imm
  if ((w & 0x1F200000u) == 0x0B000000u && ((w >> 29u) & 1u) != 0u) return true;  // ADDS/SUBS shifted reg
  if ((w & 0x1FE00000u) == 0x0B200000u && ((w >> 29u) & 1u) != 0u) return true;  // ADDS/SUBS extended reg
  if ((w & 0x1F000000u) == 0x0A000000u && ((w >> 29u) & 3u) == 3u) return true;  // ANDS/BICS shifted reg
  if ((w & 0x5F203C00u) == 0x1E202000u) return true;                              // FCMP
  if ((w & 0x3FE00410u) == 0x3A400000u) return true;                              // CCMP/CCMN
  if ((w & 0x1FE0FC00u) == 0x1A000000u && ((w >> 29u) & 1u) != 0u) return true;   // ADCS/SBCS
  if ((w & 0xFF200C00u) == 0x1E200400u && ((w >> 22u) & 3u) <= 1u) return true;   // FCCMP/FCCMPE
  return false;
}

static bool try_decode_fusable_cmp(uint32_t w, CmpState* out) {
  // CMP / CMN immediate (SUBS/ADDS with rd == 31)
  if ((w & 0x1F800000u) == 0x11000000u && ((w >> 29u) & 1u) != 0u && (w & 31u) == 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t sh = (w >> 22u) & 1u;
    const uint64_t imm = static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
    const uint32_t rn = (w >> 5u) & 31u;
    CmpState c{};
    c.valid = true; c.is32 = !is64; c.is_imm = true; c.is_cmn = !is_sub;
    c.lhs_is_sp = (rn == 31u); c.lhs_reg = rn; c.rhs_imm = imm;
    *out = c;
    return true;
  }
  // CMP / CMN shifted register (SUBS/ADDS with rd == 31, any valid shift)
  if ((w & 0x1F200000u) == 0x0B000000u && ((w >> 29u) & 1u) != 0u && (w & 31u) == 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    if (shift_type < 3u && imm6 < (is64 ? 64u : 32u)) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      CmpState c{};
      c.valid = true; c.is32 = !is64; c.is_cmn = !is_sub;
      c.lhs_reg = rn; c.rhs_reg = rm;
      if (imm6 != 0u) {
        c.rhs_kind = 1u;
        c.rhs_shift_or_opt = static_cast<uint8_t>(shift_type);
        c.rhs_amount = static_cast<uint8_t>(imm6);
      }
      *out = c;
      return true;
    }
  }
  // CMP / CMN extended register (SUBS/ADDS extended reg with rd == 31)
  if ((w & 0x1FE00000u) == 0x0B200000u && ((w >> 29u) & 1u) != 0u && (w & 31u) == 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t option = (w >> 13u) & 7u;
    const uint32_t imm3 = (w >> 10u) & 7u;
    const uint32_t rn = (w >> 5u) & 31u;
    if (imm3 <= 4u) {
      CmpState c{};
      c.valid = true; c.is32 = !is64; c.is_cmn = !is_sub;
      c.lhs_is_sp = (rn == 31u); c.lhs_reg = rn; c.rhs_reg = rm;
      c.rhs_kind = 2u; c.rhs_shift_or_opt = static_cast<uint8_t>(option); c.rhs_amount = static_cast<uint8_t>(imm3);
      *out = c;
      return true;
    }
  }
  // TST immediate (ANDS imm with rd == 31)
  if ((w & 0x1F800000u) == 0x12000000u && ((w >> 29u) & 3u) == 3u && (w & 31u) == 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    uint64_t imm = 0ULL;
    if (decode_bitmask_imm((w >> 22u) & 1u, (w >> 10u) & 0x3Fu, (w >> 16u) & 0x3Fu, is64, &imm)) {
      const uint32_t rn = (w >> 5u) & 31u;
      CmpState c{};
      c.valid = true; c.is32 = !is64; c.is_imm = true; c.is_tst = true;
      c.lhs_reg = rn; c.rhs_imm = imm;
      *out = c;
      return true;
    }
  }
  // TST / BICS shifted register (ANDS/BICS reg with rd == 31, any valid shift)
  if ((w & 0x1F000000u) == 0x0A000000u && ((w >> 29u) & 3u) == 3u && (w & 31u) == 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const bool invert = ((w >> 21u) & 1u) != 0u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    if (imm6 < (is64 ? 64u : 32u)) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      CmpState c{};
      c.valid = true; c.is32 = !is64; c.is_tst = true; c.is_bic = invert;
      c.lhs_reg = rn; c.rhs_reg = rm;
      if (imm6 != 0u) {
        c.rhs_kind = 1u;
        c.rhs_shift_or_opt = static_cast<uint8_t>(shift_type);
        c.rhs_amount = static_cast<uint8_t>(imm6);
      }
      *out = c;
      return true;
    }
  }
  // FCMP (reg or #0.0)
  if ((w & 0x5F203C00u) == 0x1E202000u) {
    const bool is_zero = ((w >> 3u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    CmpState c{};
    c.valid = true; c.is_fp = true; c.is_imm = is_zero;
    c.lhs_reg = rn; c.rhs_reg = rm;
    *out = c;
    return true;
  }
  return false;
}

// Decodes flag-setting ALU instructions with rd < 31 (SUBS/ADDS imm/shifted/extended, ANDS imm, ANDS/BICS shifted).
// out_pre: exact CmpState evaluated BEFORE rd is written (valid for all 16 conditions).
// out_post: CmpState evaluated AFTER rd is written.
// out_zn_only: true when out_post is only exact for EQ/NE/MI/PL (non-Z/N requires pre-op snapshot via out_pre).
static bool try_decode_fusable_addsub(uint32_t w, CmpState* out_post, bool* out_zn_only, CmpState* out_pre = nullptr) {
  // SUBS / ADDS immediate (S=1, rd < 31)
  if ((w & 0x1F800000u) == 0x11000000u && ((w >> 29u) & 1u) != 0u && (w & 31u) < 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t sh = (w >> 22u) & 1u;
    const uint64_t imm = static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    CmpState pre{};
    pre.valid = true; pre.is32 = !is64; pre.is_imm = true; pre.is_cmn = !is_sub;
    pre.lhs_is_sp = (rn == 31u); pre.lhs_reg = rn; pre.rhs_imm = imm;
    if (out_pre) *out_pre = pre;
    if (imm == 0ULL) {
      CmpState post{};
      post.valid = true; post.is32 = !is64; post.is_imm = true; post.is_cmn = !is_sub;
      post.lhs_reg = rd; post.rhs_imm = 0ULL;
      *out_post = post;
      if (out_zn_only) *out_zn_only = false;
      return true;
    }
    if (rd != rn) {
      *out_post = pre;
      if (out_zn_only) *out_zn_only = false;
      return true;
    }
    CmpState post{};
    post.valid = true; post.is32 = !is64; post.is_imm = true;
    post.lhs_reg = rd; post.rhs_imm = 0ULL;
    *out_post = post;
    if (out_zn_only) *out_zn_only = true;
    return true;
  }
  // SUBS / ADDS shifted register (S=1, rd < 31)
  if ((w & 0x1F200000u) == 0x0B000000u && ((w >> 29u) & 1u) != 0u && (w & 31u) < 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    if (shift_type < 3u && imm6 < (is64 ? 64u : 32u)) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      CmpState pre{};
      pre.valid = true; pre.is32 = !is64; pre.is_cmn = !is_sub;
      pre.lhs_reg = rn; pre.rhs_reg = rm;
      if (imm6 != 0u) {
        pre.rhs_kind = 1u; pre.rhs_shift_or_opt = static_cast<uint8_t>(shift_type); pre.rhs_amount = static_cast<uint8_t>(imm6);
      }
      if (out_pre) *out_pre = pre;
      if (rd != rn && rd != rm) {
        *out_post = pre;
        if (out_zn_only) *out_zn_only = false;
        return true;
      }
      CmpState post{};
      post.valid = true; post.is32 = !is64; post.is_imm = true;
      post.lhs_reg = rd; post.rhs_imm = 0ULL;
      *out_post = post;
      if (out_zn_only) *out_zn_only = true;
      return true;
    }
  }
  // SUBS / ADDS extended register (S=1, rd < 31)
  if ((w & 0x1FE00000u) == 0x0B200000u && ((w >> 29u) & 1u) != 0u && (w & 31u) < 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t option = (w >> 13u) & 7u;
    const uint32_t imm3 = (w >> 10u) & 7u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (imm3 <= 4u) {
      CmpState pre{};
      pre.valid = true; pre.is32 = !is64; pre.is_cmn = !is_sub;
      pre.lhs_is_sp = (rn == 31u); pre.lhs_reg = rn; pre.rhs_reg = rm;
      pre.rhs_kind = 2u; pre.rhs_shift_or_opt = static_cast<uint8_t>(option); pre.rhs_amount = static_cast<uint8_t>(imm3);
      if (out_pre) *out_pre = pre;
      if (rd != rn && rd != rm) {
        *out_post = pre;
        if (out_zn_only) *out_zn_only = false;
        return true;
      }
      CmpState post{};
      post.valid = true; post.is32 = !is64; post.is_imm = true;
      post.lhs_reg = rd; post.rhs_imm = 0ULL;
      *out_post = post;
      if (out_zn_only) *out_zn_only = true;
      return true;
    }
  }
  // ANDS immediate (opc=3, rd < 31)
  if ((w & 0x1F800000u) == 0x12000000u && ((w >> 29u) & 3u) == 3u && (w & 31u) < 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    uint64_t imm = 0ULL;
    if (decode_bitmask_imm((w >> 22u) & 1u, (w >> 10u) & 0x3Fu, (w >> 16u) & 0x3Fu, is64, &imm)) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      CmpState pre{};
      pre.valid = true; pre.is32 = !is64; pre.is_imm = true; pre.is_tst = true;
      pre.lhs_reg = rn; pre.rhs_imm = imm;
      if (out_pre) *out_pre = pre;
      CmpState post{};
      post.valid = true; post.is32 = !is64; post.is_tst = true;
      post.lhs_reg = rd; post.rhs_kind = 3u;
      *out_post = post;
      if (out_zn_only) *out_zn_only = false;
      return true;
    }
  }
  // ANDS / BICS shifted register (opc=3, rd < 31)
  if ((w & 0x1F000000u) == 0x0A000000u && ((w >> 29u) & 3u) == 3u && (w & 31u) < 31u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const bool invert = ((w >> 21u) & 1u) != 0u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    if (imm6 < (is64 ? 64u : 32u)) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      CmpState pre{};
      pre.valid = true; pre.is32 = !is64; pre.is_tst = true; pre.is_bic = invert;
      pre.lhs_reg = rn; pre.rhs_reg = rm;
      if (imm6 != 0u) {
        pre.rhs_kind = 1u; pre.rhs_shift_or_opt = static_cast<uint8_t>(shift_type); pre.rhs_amount = static_cast<uint8_t>(imm6);
      }
      if (out_pre) *out_pre = pre;
      CmpState post{};
      post.valid = true; post.is32 = !is64; post.is_tst = true;
      post.lhs_reg = rd; post.rhs_kind = 3u;
      *out_post = post;
      if (out_zn_only) *out_zn_only = false;
      return true;
    }
  }
  return false;
}

static bool is_call_insn(uint32_t w) {
  if ((w & 0xFC000000u) == 0x94000000u) return true;  // BL
  if ((w & 0xFFFFFC1Fu) == 0xD63F0000u || (w & 0xFFFFF81Fu) == 0xD63F081Fu || (w & 0xFFFFF800u) == 0xD73F0800u) return true;  // BLR/BLRAA/BLRAB
  return false;
}

static bool is_cond_branch_non_nzcv(uint32_t w) {
  return (w & 0x7E000000u) == 0x34000000u || (w & 0x7E000000u) == 0x36000000u;  // CBZ/CBNZ/TBZ/TBNZ
}

static bool is_control_flow_or_call(uint32_t w) {
  if (is_call_insn(w)) return true;
  if ((w & 0xFC000000u) == 0x14000000u) return true;  // B
  if ((w & 0xFFFFFC1Fu) == 0xD61F0000u || (w & 0xFFFFF81Fu) == 0xD61F081Fu || (w & 0xFFFFF800u) == 0xD71F0800u) return true;  // BR/BRAA/BRAB
  if ((w & 0xFFFFFC1Fu) == 0xD65F0000u || w == 0xD65F0BFFu || w == 0xD65F0FFFu) return true;  // RET/RETAA/RETAB
  if ((w & 0x7E000000u) == 0x34000000u) return true;  // CBZ/CBNZ
  if ((w & 0x7E000000u) == 0x36000000u) return true;  // TBZ/TBNZ
  if ((w & 0xFF000010u) == 0x54000000u) return true;  // B.cond
  if ((w & 0xFF000000u) == 0xD4000000u) return true;  // Exception-generating (SVC/HVC/SMC/BRK/HLT)
  if ((w & 0xFFFFFC1Fu) == 0xD69F0000u || w == 0xD69F0BFFu || w == 0xD69F0FFFu) return true;  // ERET/ERETAA/ERETAB
  return false;
}

static bool try_decode_ccmp(uint32_t w, CmpState* out_inner, uint32_t* out_outer_cond, uint32_t* out_nzcv_imm) {
  // CCMP / CCMN (register & immediate)
  if ((w & 0x3FE00410u) == 0x3A400000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const bool is_imm = ((w >> 11u) & 1u) != 0u;
    const uint32_t rm_or_imm = (w >> 16u) & 31u;
    const uint32_t cond = (w >> 12u) & 15u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t nzcv_imm = w & 15u;
    CmpState c{};
    c.valid = true; c.is32 = !is64; c.is_imm = is_imm; c.is_cmn = !is_sub;
    c.lhs_reg = rn;
    c.rhs_reg = is_imm ? 0u : rm_or_imm;
    c.rhs_imm = is_imm ? static_cast<uint64_t>(rm_or_imm) : 0ULL;
    *out_inner = c;
    *out_outer_cond = cond;
    *out_nzcv_imm = nzcv_imm;
    return true;
  }
  // FCCMP / FCCMPE (single & double)
  if ((w & 0xFF200C00u) == 0x1E200400u && ((w >> 22u) & 3u) <= 1u) {
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t cond = (w >> 12u) & 15u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t nzcv_imm = w & 15u;
    CmpState c{};
    c.valid = true; c.is_fp = true; c.is_imm = false;
    c.lhs_reg = rn; c.rhs_reg = rm;
    *out_inner = c;
    *out_outer_cond = cond;
    *out_nzcv_imm = nzcv_imm;
    return true;
  }
  return false;
}

static bool eval_nzcv_imm(uint32_t nzcv, uint32_t cond) {
  const bool n = ((nzcv >> 3u) & 1u) != 0u;
  const bool z = ((nzcv >> 2u) & 1u) != 0u;
  const bool c = ((nzcv >> 1u) & 1u) != 0u;
  const bool v = (nzcv & 1u) != 0u;
  switch (cond & 0xFu) {
    case 0x0u: return z;
    case 0x1u: return !z;
    case 0x2u: return c;
    case 0x3u: return !c;
    case 0x4u: return n;
    case 0x5u: return !n;
    case 0x6u: return v;
    case 0x7u: return !v;
    case 0x8u: return c && !z;
    case 0x9u: return !c || z;
    case 0xAu: return n == v;
    case 0xBu: return n != v;
    case 0xCu: return !z && (n == v);
    case 0xDu: return z || (n != v);
    default: return true;
  }
}

static bool try_get_fusable_consumer_cond(
    uint32_t w, uint64_t pc, uint64_t base_addr, uint32_t word_count, uint32_t* out_cond) {
  if ((w & 0xFF000010u) == 0x54000000u) {
    const int64_t delta = sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    if (!is_internal_target(target, base_addr, word_count, nullptr)) return false;
    *out_cond = w & 0xFu;
    return true;
  }
  if ((w & 0x3FE00800u) == 0x1A800000u) {
    *out_cond = (w >> 12u) & 0xFu;
    return true;
  }
  if ((w & 0xFF200C00u) == 0x1E200C00u && ((w >> 22u) & 3u) <= 1u) {
    *out_cond = (w >> 12u) & 0xFu;
    return true;
  }
  if ((w & 0x3FE00410u) == 0x3A400000u) {
    *out_cond = (w >> 12u) & 0xFu;
    return true;
  }
  if ((w & 0xFF200C00u) == 0x1E200400u && ((w >> 22u) & 3u) <= 1u) {
    *out_cond = (w >> 12u) & 0xFu;
    return true;
  }
  if ((w & 0x3FE0FC00u) == 0x1A000000u) {
    // ADC / SBC (S == 0) reads Carry flag C (HS/CS == 0x2u).
    *out_cond = 0x2u;
    return true;
  }
  return false;
}

static bool cond_fusable_for_cmp(const CmpState& c, uint32_t cond) {
  (void)c;
  (void)cond;
  return true;
}

static void mark_ext_types(AnalysisCtx& ctx, uint32_t option, uint32_t imm3 = 0u) {
  if (imm3 != 0u) ctx.uses_uint64_t = true;
  switch (option) {
    case 0u: ctx.uses_uint8 = true; break;
    case 1u: ctx.uses_uint16 = true; break;
    case 2u: ctx.uses_uint32 = true; break;
    case 3u: ctx.uses_uint64_t = true; break;
    case 4u: ctx.uses_int8 = true; ctx.uses_int64_t = true; break;
    case 5u: ctx.uses_int16 = true; ctx.uses_int64_t = true; break;
    case 6u: ctx.uses_int32 = true; ctx.uses_int64_t = true; break;
    case 7u: ctx.uses_int64_t = true; break;
  }
}

static void emit_ext_reg(TextBuf& tb, uint32_t rm, uint32_t option, uint32_t imm3) {
  if (imm3 != 0u) tb.put_str("((uint64_t)");
  switch (option) {
    case 0u: tb.put_str("(uint8_t)"); tb.put_reg_x(rm); break;
    case 1u: tb.put_str("(uint16_t)"); tb.put_reg_x(rm); break;
    case 2u: tb.put_str("(uint32_t)"); tb.put_reg_x(rm); break;
    case 3u: tb.put_reg_x(rm); break;
    case 4u: tb.put_str("(int64_t)(int8_t)"); tb.put_reg_x(rm); break;
    case 5u: tb.put_str("(int64_t)(int16_t)"); tb.put_reg_x(rm); break;
    case 6u: tb.put_str("(int64_t)(int32_t)"); tb.put_reg_x(rm); break;
    default: tb.put_reg_x(rm); break;
  }
  if (imm3 != 0u) {
    tb.put_str(" << ");
    tb.put_u64_dec(imm3);
    tb.put_char(')');
  }
}

static void emit_shifted_reg(TextBuf& tb, uint32_t rm, uint32_t shift_type, uint32_t imm6, bool is64) {
  const uint32_t bits = is64 ? 64u : 32u;
  const uint32_t sh = imm6 & (bits - 1u);
  if (sh == 0u) {
    if (!is64) tb.put_str("(uint32_t)");
    tb.put_reg_x(rm);
    return;
  }
  if (shift_type == 2u) {
    if (is64) {
      tb.put_str("((int64_t)");
      tb.put_reg_x(rm);
      tb.put_str(" >> ");
      tb.put_u64_dec(sh);
      tb.put_char(')');
    } else {
      tb.put_str("(uint32_t)((int32_t)");
      tb.put_reg_x(rm);
      tb.put_str(" >> ");
      tb.put_u64_dec(sh);
      tb.put_char(')');
    }
  } else if (shift_type == 3u) {
    tb.put_str(is64 ? "(((uint64_t)" : "(((uint32_t)");
    tb.put_reg_x(rm);
    tb.put_str(" >> ");
    tb.put_u64_dec(sh);
    tb.put_str(is64 ? ") | ((uint64_t)" : ") | ((uint32_t)");
    tb.put_reg_x(rm);
    tb.put_str(" << ");
    tb.put_u64_dec((bits - sh) & (bits - 1u));
    tb.put_str("))");
  } else {
    tb.put_str(is64 ? "((uint64_t)" : "((uint32_t)");
    tb.put_reg_x(rm);
    tb.put_str(shift_type == 0u ? " << " : " >> ");
    tb.put_u64_dec(sh);
    tb.put_char(')');
  }
}

static void emit_nzcv_addsub_tail(TextBuf& tb, bool is64, bool is_sub, uint32_t rd) {
  if (is64) {
    if (is_sub) {
      tb.put_str("; uint64_t __cr = __ca - __cb; __hex_nzcv = ((uint32_t)((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((uint32_t)((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u));");
    } else {
      tb.put_str("; uint64_t __cr = __ca + __cb; __hex_nzcv = ((uint32_t)((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__cr < __ca) ? 2u : 0u) | ((uint32_t)(((~(__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u));");
    }
  } else {
    if (is_sub) {
      tb.put_str("; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u);");
    } else {
      tb.put_str("; uint32_t __cr = __ca + __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__cr < __ca) ? 2u : 0u) | (((~(__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u);");
    }
  }
  if (rd < 31u) {
    tb.put_char(' ');
    tb.put_reg_x(rd);
    tb.put_str(" = __cr;");
  }
  tb.put_str(" }\n");
}

static void emit_fused_addsub_clean(uint32_t w, uint64_t pc, AnalysisCtx& ctx, TextBuf& tb) {
  if ((w & 0x1F800000u) == 0x11000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t sh = (w >> 22u) & 1u;
    const uint64_t imm = static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    tb.record_line(pc);
    tb.put_str("    ");
    tb.put_reg_x(rd);
    tb.put_str(" = ");
    if (!is64) tb.put_str("(uint32_t)(");
    tb.put_reg_x_or_sp(rn);
    if (imm != 0ULL) {
      tb.put_str(is_sub ? " - " : " + ");
      tb.put_imm(imm);
    }
    if (!is64) tb.put_char(')');
    tb.put_str(";\n");
    ctx.clear_adrp(rd);
    return;
  }
  if ((w & 0x1F200000u) == 0x0B000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    tb.record_line(pc);
    tb.put_str("    ");
    tb.put_reg_x(rd);
    tb.put_str(" = ");
    if (!is64) tb.put_str("(uint32_t)(");
    if (rn == 31u && is_sub) {
      tb.put_str("-");
    } else {
      tb.put_reg_x(rn);
      tb.put_str(is_sub ? " - " : " + ");
    }
    emit_shifted_reg(tb, rm, shift_type, imm6, is64);
    if (!is64) tb.put_char(')');
    tb.put_str(";\n");
    ctx.clear_adrp(rd);
    return;
  }
  if ((w & 0x1FE00000u) == 0x0B200000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t option = (w >> 13u) & 7u;
    const uint32_t imm3 = (w >> 10u) & 7u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    tb.record_line(pc);
    tb.put_str("    ");
    tb.put_reg_x(rd);
    tb.put_str(" = ");
    if (!is64) tb.put_str("(uint32_t)(");
    tb.put_reg_x_or_sp(rn);
    tb.put_str(is_sub ? " - " : " + ");
    emit_ext_reg(tb, rm, option, imm3);
    if (!is64) tb.put_char(')');
    tb.put_str(";\n");
    ctx.clear_adrp(rd);
    return;
  }
  if ((w & 0x1F800000u) == 0x12000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    uint64_t imm = 0ULL;
    if (decode_bitmask_imm((w >> 22u) & 1u, (w >> 10u) & 0x3Fu, (w >> 16u) & 0x3Fu, is64, &imm)) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      tb.record_line(pc);
      tb.put_str("    ");
      tb.put_reg_x(rd);
      tb.put_str(" = ");
      if (!is64) tb.put_str("(uint32_t)(");
      tb.put_reg_x(rn);
      tb.put_str(" & ");
      tb.put_imm(imm);
      if (!is64) tb.put_char(')');
      tb.put_str(";\n");
      ctx.clear_adrp(rd);
    }
    return;
  }
  if ((w & 0x1F000000u) == 0x0A000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const bool invert = ((w >> 21u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    tb.record_line(pc);
    tb.put_str("    ");
    tb.put_reg_x(rd);
    tb.put_str(" = ");
    if (!is64) tb.put_str("(uint32_t)(");
    tb.put_reg_x(rn);
    tb.put_str(invert ? " & ~(" : " & (");
    emit_shifted_reg(tb, rm, shift_type, imm6, is64);
    tb.put_char(')');
    if (!is64) tb.put_char(')');
    tb.put_str(";\n");
    ctx.clear_adrp(rd);
    return;
  }
}

static void emit_reg_as(TextBuf& tb, const AnalysisCtx* ctx, uint32_t r, uint8_t want_bits, bool want_signed) {
  if (ctx && r < 31u) {
    const bool is_u32 = ctx->is_gpr_u32(r);
    const bool is_i32 = ctx->is_gpr_i32(r);
    if (want_bits == 32u) {
      if (want_signed) {
        if (!is_i32) tb.put_str("(int32_t)");
      } else {
        if (!is_u32) tb.put_str("(uint32_t)");
      }
      tb.put_reg_x(r);
      return;
    }
    if (want_bits == 64u) {
      if (want_signed) tb.put_str("(int64_t)");
      else if (is_u32 || is_i32) tb.put_str("(uint64_t)");
      tb.put_reg_x(r);
      return;
    }
  }
  if (want_bits == 32u) tb.put_str(want_signed ? "(int32_t)" : "(uint32_t)");
  else if (want_signed) tb.put_str("(int64_t)");
  tb.put_reg_x(r);
}

static void emit_cmp_lhs_raw(TextBuf& tb, const CmpState& cmp) {
  if (cmp.lhs_is_sp) tb.put_reg_x_or_sp(cmp.lhs_reg);
  else tb.put_reg_x(cmp.lhs_reg);
}

static void emit_cmp_rhs_u(TextBuf& tb, const CmpState& cmp, bool include_u_cast, const AnalysisCtx* ctx = nullptr) {
  const char* ucast = cmp.is32 ? "(uint32_t)" : "(uint64_t)";
  if (cmp.is_imm) {
    if (include_u_cast) tb.put_str(ucast);
    tb.put_imm(cmp.rhs_imm);
  } else if (cmp.rhs_kind == 1u) {
    emit_shifted_reg(tb, cmp.rhs_reg, cmp.rhs_shift_or_opt, cmp.rhs_amount, !cmp.is32);
  } else if (cmp.rhs_kind == 2u) {
    tb.put_str(ucast);
    emit_ext_reg(tb, cmp.rhs_reg, cmp.rhs_shift_or_opt, cmp.rhs_amount);
  } else {
    if (include_u_cast && cmp.is32 && ctx && ctx->is_gpr_u32(cmp.rhs_reg)) {
      tb.put_reg_x(cmp.rhs_reg);
    } else {
      if (include_u_cast) tb.put_str(ucast);
      tb.put_reg_x(cmp.rhs_reg);
    }
  }
}

static void emit_cond_expr(TextBuf& tb, uint32_t cond, const CmpState& cmp, const AnalysisCtx* ctx = nullptr) {
  if (!cmp.valid) {
    tb.put_str("(1)");
    return;
  }
  const uint32_t c = cond & 0xFu;
  if (cmp.is_snap) {
    if (c == 0xEu || c == 0xFu) {
      tb.put_str("(1)");
    } else if (c == cmp.snap_cond) {
      tb.put_str("(__cc_");
      tb.put_u64_dec(cmp.snap_id);
      tb.put_char(')');
    } else if (c == (cmp.snap_cond ^ 1u)) {
      tb.put_str("(!__cc_");
      tb.put_u64_dec(cmp.snap_id);
      tb.put_char(')');
    } else {
      tb.put_str("(1)");
    }
    return;
  }
  if (cmp.is_ccmp && cmp.ccmp_outer) {
    CmpState inner_only = cmp;
    inner_only.is_ccmp = false;
    inner_only.ccmp_outer = nullptr;
    tb.put_char('(');
    if (cmp.ccmp_else_val) {
      tb.put_char('!');
      emit_cond_expr(tb, cmp.ccmp_outer_cond, *cmp.ccmp_outer, ctx);
      tb.put_str(" || ");
    } else {
      emit_cond_expr(tb, cmp.ccmp_outer_cond, *cmp.ccmp_outer, ctx);
      tb.put_str(" && ");
    }
    emit_cond_expr(tb, cond, inner_only, ctx);
    tb.put_char(')');
    return;
  }
  if (c == 0xEu || c == 0xFu) {
    tb.put_str("(1)");
    return;
  }
  if (cmp.is_nzcv_var) {
    switch (c) {
      case 0x0u: tb.put_str("((__hex_nzcv & 4u) != 0u)"); return;
      case 0x1u: tb.put_str("((__hex_nzcv & 4u) == 0u)"); return;
      case 0x2u: tb.put_str("((__hex_nzcv & 2u) != 0u)"); return;
      case 0x3u: tb.put_str("((__hex_nzcv & 2u) == 0u)"); return;
      case 0x4u: tb.put_str("((__hex_nzcv & 8u) != 0u)"); return;
      case 0x5u: tb.put_str("((__hex_nzcv & 8u) == 0u)"); return;
      case 0x6u: tb.put_str("((__hex_nzcv & 1u) != 0u)"); return;
      case 0x7u: tb.put_str("((__hex_nzcv & 1u) == 0u)"); return;
      case 0x8u: tb.put_str("(((__hex_nzcv & 2u) != 0u) && ((__hex_nzcv & 4u) == 0u))"); return;
      case 0x9u: tb.put_str("(((__hex_nzcv & 2u) == 0u) || ((__hex_nzcv & 4u) != 0u))"); return;
      case 0xAu: tb.put_str("((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u)))"); return;
      case 0xBu: tb.put_str("((((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u)))"); return;
      case 0xCu: tb.put_str("(((__hex_nzcv & 4u) == 0u) && (((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u)))"); return;
      case 0xDu: tb.put_str("(((__hex_nzcv & 4u) != 0u) || (((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u)))"); return;
      default: tb.put_str("(1)"); return;
    }
  }
  if (cmp.is_fp) {
    auto emit_fp_b = [&]() {
      if (cmp.is_imm) tb.put_str("0.0");
      else tb.put_reg_d(cmp.rhs_reg);
    };
    if (c == 0x6u) {  // VS: unordered (NaN)
      tb.put_char('(');
      tb.put_reg_d(cmp.lhs_reg);
      tb.put_str(" != ");
      tb.put_reg_d(cmp.lhs_reg);
      if (!cmp.is_imm) {
        tb.put_str(" || ");
        tb.put_reg_d(cmp.rhs_reg);
        tb.put_str(" != ");
        tb.put_reg_d(cmp.rhs_reg);
      }
      tb.put_char(')');
      return;
    }
    if (c == 0x7u) {  // VC: ordered (not NaN)
      tb.put_char('(');
      tb.put_reg_d(cmp.lhs_reg);
      tb.put_str(" == ");
      tb.put_reg_d(cmp.lhs_reg);
      if (!cmp.is_imm) {
        tb.put_str(" && ");
        tb.put_reg_d(cmp.rhs_reg);
        tb.put_str(" == ");
        tb.put_reg_d(cmp.rhs_reg);
      }
      tb.put_char(')');
      return;
    }
    // NaN-true negated conditions: HS(2)/PL(5) -> !(a < b), HI(8) -> !(a <= b), LT(B) -> !(a >= b), LE(D) -> !(a > b)
    const char* neg_op = nullptr;
    if (c == 0x2u || c == 0x5u) neg_op = " < ";
    else if (c == 0x8u) neg_op = " <= ";
    else if (c == 0xBu) neg_op = " >= ";
    else if (c == 0xDu) neg_op = " > ";
    if (neg_op) {
      tb.put_str("(!(");
      tb.put_reg_d(cmp.lhs_reg);
      tb.put_str(neg_op);
      emit_fp_b();
      tb.put_str("))");
      return;
    }
    const char* fp_op = nullptr;
    switch (c) {
      case 0x0u: fp_op = " == "; break;
      case 0x1u: fp_op = " != "; break;
      case 0x3u: case 0x4u: fp_op = " < "; break;
      case 0x9u: fp_op = " <= "; break;
      case 0xAu: fp_op = " >= "; break;
      case 0xCu: fp_op = " > "; break;
      default: tb.put_str("(1)"); return;
    }
    tb.put_char('(');
    tb.put_reg_d(cmp.lhs_reg);
    tb.put_str(fp_op);
    emit_fp_b();
    tb.put_char(')');
    return;
  }
  if (cmp.is_tst) {
    // ANDS/BICS always set C=0, V=0: HS(2)/HI(8)/VS(6) -> 0, LO(3)/LS(9)/VC(7) -> 1.
    if (c == 0x2u || c == 0x6u || c == 0x8u) { tb.put_str("(0)"); return; }
    if (c == 0x3u || c == 0x7u || c == 0x9u) { tb.put_str("(1)"); return; }
    auto emit_tst_expr = [&](bool eq_zero_cmp) {
      const bool lhs_narrow = cmp.is32 && ctx && ctx->is_gpr_narrow32(cmp.lhs_reg);
      const bool lhs_u32 = cmp.is32 && ctx && ctx->is_gpr_u32(cmp.lhs_reg);
      if (cmp.rhs_kind == 3u) {
        if (cmp.is32 && !(eq_zero_cmp ? lhs_narrow : lhs_u32)) tb.put_str("(uint32_t)");
        tb.put_reg_x(cmp.lhs_reg);
        return;
      }
      if (cmp.is32 && !lhs_u32) tb.put_str("(uint32_t)");
      tb.put_reg_x(cmp.lhs_reg);
      tb.put_str(cmp.is_bic ? " & ~(" : " & ");
      emit_cmp_rhs_u(tb, cmp, cmp.is32 && !cmp.is_imm, ctx);
      if (cmp.is_bic) tb.put_char(')');
    };
    if (c == 0x0u || c == 0x1u) {
      tb.put_char('(');
      if (cmp.rhs_kind != 3u) tb.put_char('(');
      emit_tst_expr(true);
      if (cmp.rhs_kind != 3u) tb.put_char(')');
      tb.put_str(c == 0x0u ? " == 0)" : " != 0)");
      return;
    }
    const char* tst_op = nullptr;
    if (c == 0x4u || c == 0xBu) tst_op = " < 0)";
    else if (c == 0x5u || c == 0xAu) tst_op = " >= 0)";
    else if (c == 0xCu) tst_op = " > 0)";
    else if (c == 0xDu) tst_op = " <= 0)";
    if (!tst_op) { tb.put_str("(1)"); return; }
    if (cmp.rhs_kind == 3u && cmp.is32 && ctx && ctx->is_gpr_i32(cmp.lhs_reg)) {
      tb.put_char('(');
      tb.put_reg_x(cmp.lhs_reg);
      tb.put_str(tst_op);
      return;
    }
    tb.put_char('(');
    tb.put_str(cmp.is32 ? "(int32_t)(" : "(int64_t)(");
    emit_tst_expr(false);
    tb.put_char(')');
    tb.put_str(tst_op);
    return;
  }

  const char* scast = cmp.is32 ? "(int32_t)" : "(int64_t)";
  const char* ucast = cmp.is32 ? "(uint32_t)" : "(uint64_t)";

  // VS(6) / VC(7): signed overflow predicate for SUBS/CMP (a - b) and ADDS/CMN (a + b)
  if (c == 0x6u || c == 0x7u) {
    const uint32_t sh = cmp.is32 ? 31u : 63u;
    tb.put_str("((((");
    if (cmp.is_cmn) tb.put_str("~(");
    tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
    tb.put_str(" ^ "); emit_cmp_rhs_u(tb, cmp, true);
    if (cmp.is_cmn) tb.put_char(')');
    tb.put_str(") & (");
    tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
    tb.put_str(" ^ "); tb.put_str(ucast); tb.put_char('(');
    tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
    tb.put_str(cmp.is_cmn ? " + " : " - ");
    emit_cmp_rhs_u(tb, cmp, true);
    tb.put_str("))) >> ");
    tb.put_u64_dec(sh);
    tb.put_str(c == 0x6u ? ") != 0)" : ") == 0)");
    return;
  }

  // MI(4) / PL(5): sign bit of (lhs +/- rhs)
  if (c == 0x4u || c == 0x5u) {
    tb.put_char('(');
    if (cmp.is_imm && cmp.rhs_imm == 0ULL) {
      if (cmp.is32 && !cmp.lhs_is_sp && ctx) {
        emit_reg_as(tb, ctx, cmp.lhs_reg, 32u, true);
      } else {
        tb.put_str(scast);
        emit_cmp_lhs_raw(tb, cmp);
      }
    } else {
      tb.put_str(scast);
      tb.put_char('(');
      tb.put_str(ucast);
      emit_cmp_lhs_raw(tb, cmp);
      tb.put_str(cmp.is_cmn ? " + " : " - ");
      emit_cmp_rhs_u(tb, cmp, true);
      tb.put_char(')');
    }
    tb.put_str(c == 0x4u ? " < 0)" : " >= 0)");
    return;
  }

  // CMN / ADDS: exact unsigned (HS/LO/HI/LS), equality (EQ/NE), and signed (GE/LT/GT/LE) predicates
  if (cmp.is_cmn) {
    if (c == 0x0u || c == 0x1u) {
      if (cmp.is_imm && cmp.rhs_imm == 0ULL) {
        tb.put_char('(');
        if (cmp.is32 && !(ctx && !cmp.lhs_is_sp && ctx->is_gpr_narrow32(cmp.lhs_reg))) tb.put_str("(uint32_t)");
        emit_cmp_lhs_raw(tb, cmp);
        tb.put_str(c == 0x0u ? " == 0)" : " != 0)");
        return;
      }
      tb.put_char('(');
      tb.put_str(ucast);
      tb.put_char('(');
      tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
      tb.put_str(" + "); emit_cmp_rhs_u(tb, cmp, true);
      tb.put_str(c == 0x0u ? ") == 0)" : ") != 0)");
      return;
    }
    if (c == 0x2u || c == 0x3u) {
      // C=1 iff (uN)(a + b) < (uN)a
      tb.put_char('(');
      tb.put_str(ucast); tb.put_char('(');
      tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
      tb.put_str(" + "); emit_cmp_rhs_u(tb, cmp, true);
      tb.put_str(c == 0x2u ? ") < " : ") >= ");
      tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
      tb.put_char(')');
      return;
    }
    if (c == 0x8u || c == 0x9u) {
      // HI: C==1 && Z==0; LS: C==0 || Z==1
      tb.put_str("((");
      tb.put_str(ucast); tb.put_char('(');
      tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
      tb.put_str(" + "); emit_cmp_rhs_u(tb, cmp, true);
      tb.put_str(c == 0x8u ? ") < " : ") >= ");
      tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
      tb.put_str(c == 0x8u ? ") && (" : ") || (");
      tb.put_str(ucast); tb.put_char('(');
      tb.put_str(ucast); emit_cmp_lhs_raw(tb, cmp);
      tb.put_str(" + "); emit_cmp_rhs_u(tb, cmp, true);
      tb.put_str(c == 0x8u ? ") != 0))" : ") == 0))");
      return;
    }
    // Signed GE(A), LT(B), GT(C), LE(D) for a + b
    const char* sop = (c == 0xAu) ? " >= " : ((c == 0xBu) ? " < " : ((c == 0xCu) ? " > " : " <= "));
    if (cmp.is_imm && cmp.rhs_imm <= 0x7FFFFFFFULL) {
      tb.put_char('(');
      if (cmp.is32 && !cmp.lhs_is_sp && ctx) {
        emit_reg_as(tb, ctx, cmp.lhs_reg, 32u, true);
      } else {
        tb.put_str(scast); emit_cmp_lhs_raw(tb, cmp);
      }
      tb.put_str(sop);
      if (cmp.rhs_imm == 0ULL) {
        tb.put_char('0');
      } else if (cmp.is32 && cmp.rhs_imm < 0x80000000ULL) {
        tb.put_char('-');
        tb.put_imm(cmp.rhs_imm);
      } else {
        tb.put_str("-(");
        tb.put_str(scast);
        tb.put_imm(cmp.rhs_imm);
        tb.put_char(')');
      }
      tb.put_char(')');
      return;
    }
    const char* wcast = cmp.is32 ? "(int64_t)" : "(__int128)";
    tb.put_str("((");
    tb.put_str(wcast); tb.put_str(scast); emit_cmp_lhs_raw(tb, cmp);
    tb.put_str(" + ");
    tb.put_str(wcast); tb.put_str(scast); emit_cmp_rhs_u(tb, cmp, true);
    tb.put_char(')');
    tb.put_str(sop);
    tb.put_str("0)");
    return;
  }

  // CMP / SUBS: EQ, NE, HS, LO, HI, LS, GE, LT, GT, LE
  const bool signed_cmp = (c == 0xAu || c == 0xBu || c == 0xCu || c == 0xDu);
  const char* op = "==";
  switch (c) {
    case 0x0u: op = "=="; break;
    case 0x1u: op = "!="; break;
    case 0x2u: op = ">="; break;
    case 0x3u: op = "<";  break;
    case 0x8u: op = ">";  break;
    case 0x9u: op = "<="; break;
    case 0xAu: op = ">="; break;
    case 0xBu: op = "<";  break;
    case 0xCu: op = ">";  break;
    case 0xDu: op = "<="; break;
    default: tb.put_str("(1)"); return;
  }

  const char* cast = cmp.is32 ? (signed_cmp ? scast : ucast) : (signed_cmp ? scast : ucast);
  const bool omit_u64_cast = (!cmp.is32 && !signed_cmp);
  const bool eq_ne = (c == 0x0u || c == 0x1u);
  const bool eq_ne_lhs_any32 =
      (eq_ne && cmp.is32 && !cmp.lhs_is_sp && ctx && ctx->is_gpr_narrow32(cmp.lhs_reg) &&
       ((cmp.is_imm && cmp.rhs_imm <= 0x7FFFFFFFULL) ||
        (!cmp.is_imm && cmp.rhs_kind == 0u && ctx->is_gpr_i32(cmp.lhs_reg) && ctx->is_gpr_i32(cmp.rhs_reg))));
  const bool eq_ne_both_i32 =
      (eq_ne && cmp.is32 && !cmp.lhs_is_sp && !cmp.is_imm && cmp.rhs_kind == 0u &&
       ctx && ctx->is_gpr_i32(cmp.lhs_reg) && ctx->is_gpr_i32(cmp.rhs_reg));

  tb.put_char('(');
  if (eq_ne_lhs_any32) {
    tb.put_reg_x(cmp.lhs_reg);
  } else if (cmp.is32 && !cmp.lhs_is_sp && ctx) {
    emit_reg_as(tb, ctx, cmp.lhs_reg, 32u, signed_cmp);
  } else {
    if (!omit_u64_cast) tb.put_str(cast);
    emit_cmp_lhs_raw(tb, cmp);
  }
  tb.put_char(' ');
  tb.put_str(op);
  tb.put_char(' ');
  if (cmp.rhs_kind == 1u || cmp.rhs_kind == 2u) {
    if (signed_cmp) tb.put_str(scast);
    emit_cmp_rhs_u(tb, cmp, false, ctx);
  } else {
    const bool omit_imm_cast = cmp.is_imm && (!signed_cmp || cmp.rhs_imm <= 0x7FFFFFFFULL);
    if (cmp.is_imm) {
      if (!omit_u64_cast && !omit_imm_cast) tb.put_str(cast);
      tb.put_imm(cmp.rhs_imm);
    } else if (eq_ne_both_i32) {
      tb.put_reg_x(cmp.rhs_reg);
    } else if (cmp.is32 && ctx) {
      emit_reg_as(tb, ctx, cmp.rhs_reg, 32u, signed_cmp);
    } else {
      if (!omit_u64_cast) tb.put_str(cast);
      tb.put_reg_x(cmp.rhs_reg);
    }
  }
  tb.put_char(')');
}

static bool resolve_const_reg_before(const uint32_t* words, uint32_t idx, uint32_t reg, uint64_t* out_val, const uint8_t* is_label = nullptr) {
  if (!words || idx == 0u || reg >= 31u) return false;
  uint64_t val = 0ULL;
  uint32_t movk_mask = 0u;
  uint64_t movk_bits = 0ULL;
  const uint32_t lo = (idx > 16u) ? (idx - 16u) : 0u;
  for (uint32_t k = idx; k > lo; --k) {
    // Stop at CFG merge label boundary so we never fold a constant from a single predecessor.
    if (is_label && is_label[k] != 0u) return false;
    const uint32_t pw = words[k - 1u];
    // Stop on any branch/call/ret
    if ((pw & 0x7C000000u) == 0x14000000u || (pw & 0xFE000000u) == 0xD6000000u ||
        (pw & 0x7E000000u) == 0x34000000u || (pw & 0x7E000000u) == 0x36000000u ||
        (pw & 0xFF000010u) == 0x54000000u) {
      return false;
    }
    // MOVZ / MOVK / MOVN: sf opc(2) 100101 hw(2) imm16 Rd
    if ((pw & 0x1F800000u) == 0x12800000u && (pw & 31u) == reg) {
      const uint32_t opc = (pw >> 29u) & 3u;
      const uint32_t hw = (pw >> 21u) & 3u;
      const uint64_t imm16 = (pw >> 5u) & 0xFFFFULL;
      const uint32_t sh = hw * 16u;
      if (opc == 2u) {  // MOVZ
        val = imm16 << sh;
        for (uint32_t h = 0u; h < 4u; ++h) {
          if (movk_mask & (1u << h)) {
            val = (val & ~(0xFFFFULL << (h * 16u))) | (movk_bits & (0xFFFFULL << (h * 16u)));
          }
        }
        *out_val = val;
        return true;
      } else if (opc == 3u) {  // MOVK
        if ((movk_mask & (1u << hw)) == 0u) {
          movk_mask |= (1u << hw);
          movk_bits |= (imm16 << sh);
        }
        continue;
      } else {
        return false;
      }
    }
    // ORR (immediate) with Rn == XZR/WZR: mov xR, #bitmask_imm
    if ((pw & 0x7F8003E0u) == 0x320003E0u && (pw & 31u) == reg) {
      const bool is64 = ((pw >> 31u) & 1u) != 0u;
      uint64_t imm = 0ULL;
      if (decode_bitmask_imm(is64, (pw >> 22u) & 1u, (pw >> 16u) & 63u, (pw >> 10u) & 63u, &imm)) {
        *out_val = imm;
        return true;
      }
      return false;
    }
    // Any other write to reg -> abort (ignore stores where Rt is bit 0..4!)
    const bool is_store = ((pw & 0x3A400000u) == 0x28000000u) ||
                          (((pw & 0x3B000000u) == 0x39000000u || (pw & 0x3B200000u) == 0x38000000u) && (((pw >> 22u) & 3u) == 0u));
    if (!is_store && (pw & 31u) == reg) return false;
  }
  return false;
}

static void emit_mem_addr(TextBuf& tb, uint32_t rn, int64_t disp) {
  if (rn == 31u || rn == 29u) {
    tb.put_str("(uintptr_t)(");
    tb.put_reg_x_or_sp(rn);
    tb.put_char(')');
  } else {
    tb.put_reg_x_or_sp(rn);
  }
  if (disp > 0) {
    tb.put_str(" + ");
    tb.put_imm(static_cast<uint64_t>(disp));
  } else if (disp < 0) {
    tb.put_str(" - ");
    const uint64_t mag = static_cast<uint64_t>(-(disp + 1)) + 1ULL;
    tb.put_imm(mag);
  }
}

static const char* mem_load_type_name(uint32_t size_bits, bool is_signed, bool is_fp) {
  if (is_fp) {
    if (size_bits == 128u) return "uint128";
    if (size_bits == 64u) return "double";
    return "float";
  }
  if (size_bits == 8u) return is_signed ? "int8_t" : "uint8_t";
  if (size_bits == 16u) return is_signed ? "int16_t" : "uint16_t";
  if (size_bits == 32u) return is_signed ? "int32_t" : "uint32_t";
  return "uint64";
}

static void emit_mem_load_type(TextBuf& tb, uint32_t size_bits, bool is_signed, bool is_fp) {
  tb.put_str("*(");
  tb.put_str(mem_load_type_name(size_bits, is_signed, is_fp));
  tb.put_str(" *)(");
}

static void emit_mem_deref_typed(TextBuf& tb, const char* type_name, uint32_t rn, int64_t disp) {
  tb.put_str("*(");
  tb.put_str(type_name);
  if (disp == 0) {
    tb.put_str((rn == 31u || rn == 29u) ? " *)(uintptr_t)" : " *)");
    tb.put_reg_x_or_sp(rn);
  } else {
    tb.put_str(" *)(");
    emit_mem_addr(tb, rn, disp);
    tb.put_char(')');
  }
}

static void emit_mem_deref(TextBuf& tb, uint32_t size_bits, bool is_signed, bool is_fp, uint32_t rn, int64_t disp) {
  emit_mem_deref_typed(tb, mem_load_type_name(size_bits, is_signed, is_fp), rn, disp);
}

static void mark_mem_types(AnalysisCtx& ctx, uint32_t size_bits, bool is_signed, bool is_fp) {
  ctx.uses_uintptr = true;
  if (is_fp) {
    if (size_bits == 128u) ctx.uses_uint128 = true;
    return;
  }
  if (size_bits == 8u) {
    if (is_signed) ctx.uses_int8 = true;
    else ctx.uses_uint8 = true;
  } else if (size_bits == 16u) {
    if (is_signed) ctx.uses_int16 = true;
    else ctx.uses_uint16 = true;
  } else if (size_bits == 32u) {
    if (is_signed) ctx.uses_int32 = true;
    else ctx.uses_uint32 = true;
  }
}

static void mark_neon_types(AnalysisCtx& ctx, uint32_t esize, bool is_signed) {
  if (esize == 8u) { ctx.uses_uint8 = true; if (is_signed) ctx.uses_int8 = true; }
  else if (esize == 16u) { ctx.uses_uint16 = true; if (is_signed) ctx.uses_int16 = true; }
  else if (esize == 32u) { ctx.uses_uint32 = true; if (is_signed) ctx.uses_int32 = true; }
  else { ctx.uses_uint64_t = true; if (is_signed) ctx.uses_int64_t = true; }
}

static const char* neon_utype(uint32_t esize) {
  if (esize == 8u) return "uint8_t";
  if (esize == 16u) return "uint16_t";
  if (esize == 32u) return "uint32_t";
  return "uint64_t";
}

static const char* neon_stype(uint32_t esize) {
  if (esize == 8u) return "int8_t";
  if (esize == 16u) return "int16_t";
  if (esize == 32u) return "int32_t";
  return "int64_t";
}

static void emit_sync_d_to_q(TextBuf* tb, AnalysisCtx& ctx, uint32_t r, bool is_double) {
  if (r < 32u) ctx.set_fp_is_f32(r, !is_double);
  if (!tb || r >= 32u || (ctx.q_used & (1u << r)) == 0u) return;
  tb->put_str("    ");
  tb->put_reg_q(r);
  if (is_double) {
    tb->put_str(" = (uint128)__hex_f64_to_u64(");
    tb->put_reg_d(r);
    tb->put_str(");\n");
  } else {
    tb->put_str(" = (uint128)__hex_f32_to_u32((float)");
    tb->put_reg_d(r);
    tb->put_str(");\n");
  }
}

static void emit_sync_q_to_d(TextBuf* tb, AnalysisCtx& ctx, uint32_t r, bool prefer_double = false) {
  const bool use_double = prefer_double || (r < 32u && ((ctx.fp_double_mask & (1u << r)) != 0u) && ((ctx.fp_single_mask & (1u << r)) == 0u));
  if (r < 32u) ctx.set_fp_is_f32(r, !use_double);
  if (!tb || r >= 32u || (ctx.fp_used & (1u << r)) == 0u) return;
  if ((ctx.fp_read & (1u << r)) == 0u && !(r == 0u && (ctx.returns_float || ctx.returns_double))) return;
  tb->put_str("    ");
  tb->put_reg_d(r);
  if (use_double) {
    tb->put_str(" = __hex_u64_to_f64((uint64_t)");
    tb->put_reg_q(r);
    tb->put_str(");\n");
  } else {
    tb->put_str(" = (double)__hex_u32_to_f32((uint32_t)");
    tb->put_reg_q(r);
    tb->put_str(");\n");
  }
}

static uint64_t decode_advsimd_imm64(uint32_t op, uint32_t cmode, uint32_t imm8) {
  if ((cmode & 0x8u) == 0x0u) {
    // cmode 0,2,4,6 (MOVI/MVNI 32-bit) and 1,3,5,7 (ORR/BIC 32-bit)
    const uint32_t shift = (cmode >> 1u) * 8u;
    uint32_t v = imm8 << shift;
    if ((cmode & 1u) == 0u && op != 0u) v = ~v;
    return static_cast<uint64_t>(v) | (static_cast<uint64_t>(v) << 32u);
  }
  if ((cmode & 0xCu) == 0x8u) {
    // cmode 8,10 (MOVI/MVNI 16-bit) and 9,11 (ORR/BIC 16-bit)
    const uint32_t shift = ((cmode >> 1u) & 1u) * 8u;
    uint16_t v = static_cast<uint16_t>(imm8 << shift);
    if ((cmode & 1u) == 0u && op != 0u) v = static_cast<uint16_t>(~v);
    const uint64_t w16 = static_cast<uint64_t>(v);
    return w16 | (w16 << 16u) | (w16 << 32u) | (w16 << 48u);
  }
  if ((cmode & 0xEu) == 0xCu) {
    const uint32_t ones_bits = ((cmode & 1u) + 1u) * 8u;
    uint32_t v = (imm8 << ones_bits) | ((1u << ones_bits) - 1u);
    if (op != 0u) v = ~v;
    return static_cast<uint64_t>(v) | (static_cast<uint64_t>(v) << 32u);
  }
  if (cmode == 0xEu) {
    if (op == 0u) {
      return static_cast<uint64_t>(imm8) * 0x0101010101010101ULL;
    }
    uint64_t r = 0ULL;
    for (uint32_t b = 0u; b < 8u; ++b) {
      if (((imm8 >> b) & 1u) != 0u) r |= (0xFFULL << (b * 8u));
    }
    return r;
  }
  const uint32_t a = (imm8 >> 7u) & 1u;
  const uint32_t b = (imm8 >> 6u) & 1u;
  const uint32_t cdefgh = imm8 & 0x3Fu;
  if (op == 0u) {
    const uint32_t v = (a << 31u) | ((b ^ 1u) << 30u) | (b ? (0x1Fu << 25u) : 0u) | (cdefgh << 19u);
    return static_cast<uint64_t>(v) | (static_cast<uint64_t>(v) << 32u);
  }
  return (static_cast<uint64_t>(a) << 63u) | (static_cast<uint64_t>(b ^ 1u) << 62u) |
         (b ? (0xFFULL << 54u) : 0ULL) | (static_cast<uint64_t>(cdefgh) << 48u);
}

static const JumpTableInfo* find_jump_table(const AnalysisCtx& ctx, uint32_t insn_idx) {
  if (!ctx.jts) return nullptr;
  for (uint32_t i = 0u; i < ctx.jt_count; ++i) {
    if (ctx.jts[i].br_idx == insn_idx) return &ctx.jts[i];
  }
  return nullptr;
}

static void emit_indirect_call_expr(TextBuf& tb, const char* ret_type, uint32_t fn_reg, uint32_t argc) {
  tb.put_str("((");
  tb.put_str(ret_type);
  tb.put_str(" (*)(");
  if (argc == 0u) {
    tb.put_str("void");
  } else {
    for (uint32_t a = 0u; a < argc; ++a) {
      if (a > 0u) tb.put_str(", ");
      tb.put_str("uint64");
    }
  }
  tb.put_str("))");
  tb.put_reg_x(fn_reg);
  tb.put_str(")(");
  for (uint32_t a = 0u; a < argc; ++a) {
    if (a > 0u) tb.put_str(", ");
    tb.put_reg_x(a);
  }
  tb.put_char(')');
}

static void emit_local_sp_name(TextBuf& tb, uint32_t slot_id) {
  tb.put_str("local_sp_");
  tb.put_u64_hex(static_cast<uint64_t>(slot_id), false);
}

// Single-instruction processor used in both analysis pass (emit=false) and emission pass (emit=true).
static void process_insn(
    uint32_t w,
    uint64_t pc,
    uint64_t base_addr,
    uint32_t word_count,
    AnalysisCtx& ctx,
    CmpState& cmp,
    bool emit,
    TextBuf* tb) {
  auto rec = [&]() {
    if (emit && tb) tb->record_line(pc);
  };

  // NOP / HINT / BTI / PACIASP / AUTIASP
  if (w == 0xD503201Fu || (w & 0xFFFFF01Fu) == 0xD503201Fu) {
    return;
  }

  // Memory/instruction barriers: DSB (op2=4), DMB (op2=5), ISB (op2=6); strictly excludes CLREX (op2=2)
  if ((w & 0xFFFFF01Fu) == 0xD503301Fu) {
    const uint32_t op2 = (w >> 5u) & 7u;
    if (op2 == 4u || op2 == 5u || op2 == 6u) {
      if (emit && tb) {
        rec();
        if (op2 == 6u) tb->put_str("    (void)0; /* isb */\n");
        else tb->put_str("    __sync_synchronize();\n");
      }
      return;
    }
  }

  // MRS/MSR for FPCR (0xD53B4400/0xD51B4400), FPSR (0xD53B4420/0xD51B4420), and MRS TPIDR_EL0 (0xD53BD040)
  {
    const uint32_t sys_op = w & 0xFFFFFFE0u;
    if (sys_op == 0xD53BD040u) {
      const uint32_t rt = w & 31u;
      if (!emit) {
        if (rt < 31u) {
          ctx.mark_gpr_write(rt, true);
          ctx.uses_uintptr = true;
        }
      } else if (tb && rt < 31u) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rt);
        tb->put_str(" = (uint64)(uintptr_t)__builtin_thread_pointer(); /* mrs tpidr_el0 */\n");
        ctx.clear_adrp(rt);
      }
      return;
    }
    if (sys_op == 0xD53B4400u || sys_op == 0xD53B4420u) {
      const uint32_t rt = w & 31u;
      if (!emit) {
        if (rt < 31u) ctx.mark_gpr_write(rt, true);
      } else if (tb && rt < 31u) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rt);
        tb->put_str(" = 0ULL; /* mrs */\n");
        ctx.clear_adrp(rt);
      }
      return;
    }
    if (sys_op == 0xD51B4400u || sys_op == 0xD51B4420u) {
      const uint32_t rt = w & 31u;
      if (!emit) {
        if (rt < 31u) ctx.mark_gpr_read(rt);
      } else if (tb) {
        rec();
        if (rt < 31u) {
          tb->put_str("    (void)");
          tb->put_reg_x(rt);
          tb->put_str("; /* msr */\n");
        } else {
          tb->put_str("    (void)0; /* msr */\n");
        }
      }
      return;
    }
  }

  // BRK / UDF
  if ((w & 0xFFE0001Fu) == 0xD4200000u || (w & 0xFFFF0000u) == 0x00000000u) {
    if (emit && tb) {
      rec();
      tb->put_str("    __builtin_trap();\n");
    }
    return;
  }

  // PAC* / AUT* / XPAC* (Data-processing 1-source opcode2 == 00001)
  if (((w & 0xFFFF0000u) == 0xDAC10000u && (((w >> 10u) & 0x3Fu) <= 17u))) {
    if (emit && tb) {
      rec();
      tb->put_str("    (void)0; /* pac */\n");
    }
    return;
  }

  // RET (x30 or reg) / RETAA (0xD65F0BFF) / RETAB (0xD65F0FFF)
  if ((w & 0xFFFFFC1Fu) == 0xD65F0000u || w == 0xD65F0BFFu || w == 0xD65F0FFFu) {
    if (!emit) {
      ctx.has_ret = true;
      if (ctx.ret_x1_live && ctx.x1_def_before_ret && !ctx.x1_read_since_write) {
        ctx.ret_x1_live[ctx.cur_insn_idx] = 1u;
      }
      const bool fp_w = (ctx.fp_written & 1u) != 0u && (ctx.fp_used & 1u) != 0u && (((ctx.fp_single_mask | ctx.fp_double_mask) & 1u) != 0u);
      const bool gpr_written_any = (ctx.gpr_written & 1u) != 0u && (ctx.gpr_used & 1u) != 0u;
      const bool x0_is_bare_adrp = ctx.adrp_valid[0] || (ctx.saved_adrp_valid[0] && !ctx.adrp_consumed[0]);
      const bool x0_adrp_scratch = x0_is_bare_adrp && ctx.x0_read_since_write;
      const bool gpr_w = gpr_written_any && !x0_adrp_scratch;
      const bool x0_passthrough = !gpr_written_any && ((ctx.gpr_read_before_write & 1u) != 0u);
      bool voted_gpr = false;
      bool voted_fp = false;
      if (fp_w && ctx.d0_stored_since_write && x0_passthrough) {
        // Scratch s0/d0 was stored to memory after its last def while x0 is pass-through.
        ctx.ret_gpr_count += 1u;
        voted_gpr = true;
      } else if (fp_w && !ctx.d0_compared && (!gpr_w || (!ctx.d0_read_since_write && (ctx.x0_read_since_write || ctx.last_ret_is_fp)))) {
        ctx.ret_fp_count += 3u;
        voted_fp = true;
      } else if (fp_w && ctx.d0_compared && gpr_w && !ctx.x0_read_since_write) {
        ctx.ret_gpr_count += 3u;
        voted_gpr = true;
      } else if (fp_w && ctx.d0_compared && gpr_w && ctx.x0_read_since_write && !ctx.last_ret_is_fp) {
        // e.g. tid 35: x0 is loop ptr (read by cmp), s0 is running max (compared by fcmpe)
        ctx.ret_fp_count += 2u;
        voted_fp = true;
      } else if (gpr_w && !ctx.x0_read_since_write && (!fp_w || ctx.d0_read_since_write || !ctx.last_ret_is_fp)) {
        ctx.ret_gpr_count += 2u;
        voted_gpr = true;
      } else if (gpr_w && fp_w && ctx.d0_read_since_write && !ctx.d0_compared) {
        // x0 was defined and survives to ret, while d0/s0 was consumed by another op after its last def.
        ctx.ret_gpr_count += 2u;
        voted_gpr = true;
      } else if (ctx.last_ret_is_fp && fp_w && !ctx.d0_compared && !ctx.d0_read_since_write) {
        ctx.ret_fp_count += 1u;
        voted_fp = true;
      } else if (gpr_w) {
        ctx.ret_gpr_count += 1u;
        voted_gpr = true;
      } else if (fp_w) {
        ctx.ret_fp_count += 1u;
        voted_fp = true;
      }
      if (voted_gpr) {
        if (ctx.last_x0_is32) ctx.ret_int32_count++;
        else ctx.ret_int64_count++;
      }
      if (voted_fp) {
        if (ctx.last_d0_width == 1u) ctx.ret_f32_count++;
        else if (ctx.last_d0_width == 2u) ctx.ret_f64_count++;
      }
    } else if (tb) {
      rec();
      if (ctx.returns_float) {
        tb->put_str("    return (float)d0;\n");
      } else if (ctx.returns_double) {
        tb->put_str("    return d0;\n");
      } else if (ctx.returns_int32) {
        tb->put_str("    return x0;\n");
      } else if (ctx.returns_value) {
        if (ctx.ret_x1_live && ctx.ret_x1_live[ctx.cur_insn_idx] != 0u && ((ctx.gpr_used & (1u << 1u)) != 0u)) {
          tb->put_str("    (void)x1; /* ret_pair: (x0, x1) */\n");
        }
        tb->put_str("    return x0;\n");
      } else {
        tb->put_str("    return;\n");
      }
    }
    return;
  }

  // B #imm26 (unconditional branch or external tail call)
  if ((w & 0xFC000000u) == 0x14000000u) {
    const int64_t delta = sign_extend(w & 0x03FFFFFFu, 26u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    uint32_t tidx = 0u;
    if (is_internal_target(target, base_addr, word_count, &tidx)) {
      if (emit && tb) {
        rec();
        tb->put_str("    goto loc_");
        tb->put_u64_hex(target, true);
        tb->put_str(";\n");
      }
    } else {
      if (!emit) {
        ctx.add_callee(target);
        ctx.has_ext_tail_call = true;
      } else if (tb) {
        rec();
        g_general_loss_flags |= kLossUnknownCallArgs;
        if (ctx.returns_value) {
          tb->put_str("    return sub_");
          tb->put_u64_hex(target, true);
          tb->put_str("(/* arguments unknown */);\n");
        } else {
          tb->put_str("    sub_");
          tb->put_u64_hex(target, true);
          tb->put_str("(/* arguments unknown */);\n");
          rec();
          tb->put_str("    return;\n");
        }
      }
    }
    return;
  }

  // BL #imm26
  if ((w & 0xFC000000u) == 0x94000000u) {
    const int64_t delta = sign_extend(w & 0x03FFFFFFu, 26u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    if (!emit) {
      if (target != base_addr) ctx.add_callee(target);
      ctx.mark_gpr_write(0u);
      ctx.mark_fp_written_raw(0u);
      ctx.last_d0_width = 0u;
      ctx.d0_stored_since_write = false;
      // Caller-saved ADRP pages may be clobbered by call (x0..x18).
      for (uint32_t r = 0u; r < 19u; ++r) ctx.clear_adrp(r);
    } else if (tb) {
      rec();
      if (target == base_addr && ctx.norm_name && ctx.norm_len > 0u) {
        tb->put_str("    ");
        if (ctx.returns_double) tb->put_str("d0 = ");
        else if (ctx.returns_value) tb->put_str("x0 = ");
        tb->put_bytes(ctx.norm_name, ctx.norm_len);
        tb->put_char('(');
        bool first = true;
        for (uint32_t r = 0u; r < ctx.int_param_count; ++r) {
          if (!first) tb->put_str(", ");
          if ((ctx.gpr_used & (1u << r)) != 0u) {
            tb->put_reg_x(r);
          } else {
            tb->put_char('a');
            tb->put_u64_dec(r + 1u);
          }
          first = false;
        }
        for (uint32_t r = 0u; r < ctx.fp_param_count; ++r) {
          if (!first) tb->put_str(", ");
          if ((ctx.fp_used & (1u << r)) != 0u) {
            tb->put_reg_d(r);
          } else {
            tb->put_str("fa");
            tb->put_u64_dec(r + 1u);
          }
          first = false;
        }
        if (ctx.has_sret_x8) {
          if (!first) tb->put_str(", ");
          tb->put_str(((ctx.gpr_used & (1u << 8u)) != 0u) ? "(void *)(uintptr_t)x8" : "sret");
          first = false;
        }
        if (ctx.has_swift_self) {
          if (!first) tb->put_str(", ");
          tb->put_str(((ctx.gpr_used & (1u << 20u)) != 0u) ? "x20" : "swift_self");
          first = false;
        }
        if (ctx.has_swift_error) {
          if (!first) tb->put_str(", ");
          tb->put_str(((ctx.gpr_used & (1u << 21u)) != 0u) ? "x21" : "swift_error");
          first = false;
        }
        if (ctx.has_swift_async) {
          if (!first) tb->put_str(", ");
          tb->put_str(((ctx.gpr_used & (1u << 22u)) != 0u) ? "x22" : "swift_async");
          first = false;
        }
        tb->put_str(");\n");
      } else {
        g_general_loss_flags |= kLossUnknownCallArgs;
        const bool omit_ret_assign = (ctx.call_ret_dead && ctx.call_ret_dead[ctx.cur_insn_idx] != 0u);
        tb->put_str(omit_ret_assign ? "    sub_" : "    x0 = sub_");
        tb->put_u64_hex(target, true);
        tb->put_str("(/* arguments unknown */);\n");
      }
      for (uint32_t r = 0u; r < 19u; ++r) ctx.clear_adrp(r);
    }
    if (!cmp.is_nzcv_var) cmp.valid = false;
    return;
  }

  // BLR Xn / BLRAAZ / BLRABZ / BLRAA / BLRAB
  if ((w & 0xFFFFFC1Fu) == 0xD63F0000u || (w & 0xFFFFF81Fu) == 0xD63F081Fu || (w & 0xFFFFF800u) == 0xD73F0800u) {
    const uint32_t rn = (w >> 5u) & 31u;
    const bool has_rm = ((w & 0xFFFFF800u) == 0xD73F0800u);
    const uint32_t rm = w & 31u;
    if (!emit) {
      ctx.uses_uintptr = true;
      ctx.mark_gpr_read(rn);
      if (has_rm && rm < 31u) ctx.mark_gpr_read(rm);
      ctx.mark_gpr_write(0u);
      for (uint32_t r = 0u; r < 19u; ++r) ctx.clear_adrp(r);
    } else if (tb) {
      rec();
      if (!ctx.call_argc) g_general_loss_flags |= kLossIndirectCall;
      const uint32_t argc = ctx.call_argc ? static_cast<uint32_t>(ctx.call_argc[ctx.cur_insn_idx]) : 1u;
      tb->put_str("    x0 = ");
      emit_indirect_call_expr(*tb, "uint64", rn, argc);
      tb->put_str(";\n");
      for (uint32_t r = 0u; r < 19u; ++r) ctx.clear_adrp(r);
    }
    if (!cmp.is_nzcv_var) cmp.valid = false;
    return;
  }

  // BR Xn / BRAAZ / BRABZ / BRAA / BRAB (indirect branch / jump table / indirect tail call)
  if ((w & 0xFFFFFC1Fu) == 0xD61F0000u || (w & 0xFFFFF81Fu) == 0xD61F081Fu || (w & 0xFFFFF800u) == 0xD71F0800u) {
    const uint32_t rn = (w >> 5u) & 31u;
    const bool has_rm = ((w & 0xFFFFF800u) == 0xD71F0800u);
    const uint32_t rm = w & 31u;
    const JumpTableInfo* jt = find_jump_table(ctx, ctx.cur_insn_idx);
    if (!emit) {
      ctx.mark_gpr_read(rn);
      if (has_rm && rm < 31u) ctx.mark_gpr_read(rm);
      if (jt && jt->resolved) {
        if (jt->index_reg < 31u) ctx.mark_gpr_read(jt->index_reg);
        ctx.uses_uint64_t = true;
        if (jt->index_is32) ctx.uses_uint32 = true;
        if (jt->index_clobbered) ctx.uses_sw_idx = true;
        if (jt->is_func_table && jt->case_targets) {
          for (uint32_t c = 0u; c < jt->case_count; ++c) {
            if (jt->case_targets[c] != base_addr) ctx.add_callee(jt->case_targets[c]);
          }
        }
      } else if (jt && jt->is_indirect_tail) {
        ctx.uses_uintptr = true;
      }
    } else if (tb) {
      rec();
      if (jt && jt->resolved && jt->case_targets && jt->case_count > 0u) {
        if (jt->index_clobbered) {
          tb->put_str("    switch (__hex_sw_idx) {\n");
        } else {
          tb->put_str((jt->index_is32 && !ctx.is_gpr_narrow32(jt->index_reg)) ? "    switch ((uint32_t)" : "    switch (");
          tb->put_reg_x(jt->index_reg < 31u ? jt->index_reg : rn);
          tb->put_str(") {\n");
        }
        if (jt->is_func_table) {
          g_general_loss_flags |= kLossUnknownCallArgs;
        }
        for (uint32_t c = 0u; c < jt->case_count; ++c) {
          tb->put_str("        case ");
          tb->put_u64_dec(c);
          if (jt->is_func_table) {
            if (ctx.returns_value && !ctx.returns_double && !ctx.returns_float) {
              tb->put_str(": return sub_");
              tb->put_u64_hex(jt->case_targets[c], true);
              tb->put_str("(/* arguments unknown */);\n");
            } else if (ctx.returns_float) {
              tb->put_str(": sub_");
              tb->put_u64_hex(jt->case_targets[c], true);
              tb->put_str("(/* arguments unknown */); return (float)d0;\n");
            } else if (ctx.returns_double) {
              tb->put_str(": sub_");
              tb->put_u64_hex(jt->case_targets[c], true);
              tb->put_str("(/* arguments unknown */); return d0;\n");
            } else {
              tb->put_str(": sub_");
              tb->put_u64_hex(jt->case_targets[c], true);
              tb->put_str("(/* arguments unknown */); return;\n");
            }
          } else {
            tb->put_str(": goto loc_");
            tb->put_u64_hex(jt->case_targets[c], true);
            tb->put_str(";\n");
          }
        }
        if (jt->has_default_target) {
          tb->put_str("        default: goto loc_");
          tb->put_u64_hex(jt->default_target, true);
          tb->put_str(";\n");
        } else if (ctx.returns_float) {
          tb->put_str("        default: return 0.0f;\n");
        } else if (ctx.returns_double) {
          tb->put_str("        default: return 0.0;\n");
        } else if (ctx.returns_value) {
          tb->put_str("        default: return 0;\n");
        } else {
          tb->put_str("        default: return;\n");
        }
        tb->put_str("    }\n");
      } else if (jt && jt->is_indirect_tail && rn != 30u) {
        if (!ctx.call_argc) g_general_loss_flags |= kLossIndirectCall;
        const uint32_t argc = ctx.call_argc ? static_cast<uint32_t>(ctx.call_argc[ctx.cur_insn_idx]) : 0u;
        if (ctx.returns_float) {
          tb->put_str("    return ");
          emit_indirect_call_expr(*tb, "float", rn, argc);
          tb->put_str(";\n");
        } else if (ctx.returns_double) {
          tb->put_str("    return ");
          emit_indirect_call_expr(*tb, "double", rn, argc);
          tb->put_str(";\n");
        } else if (ctx.returns_int32) {
          tb->put_str("    return ");
          emit_indirect_call_expr(*tb, "int32_t", rn, argc);
          tb->put_str(";\n");
        } else if (ctx.returns_value) {
          tb->put_str("    return ");
          emit_indirect_call_expr(*tb, "uint64", rn, argc);
          tb->put_str(";\n");
        } else {
          tb->put_str("    ");
          emit_indirect_call_expr(*tb, "void", rn, argc);
          tb->put_str(";\n    return;\n");
        }
      } else {
        g_general_loss_flags |= kLossUnresolvedIndirectBranch;
        tb->put_str("    __asm__ volatile(\"\" : : \"r\"(");
        tb->put_reg_x(rn);
        tb->put_str(")); /* unresolved indirect branch br ");
        tb->put_reg_x(rn);
        tb->put_str(" */\n");
        if (ctx.returns_float) tb->put_str("    return 0.0f;\n");
        else if (ctx.returns_double) tb->put_str("    return 0.0;\n");
        else if (ctx.returns_value) tb->put_str("    return 0;\n");
        else tb->put_str("    return;\n");
      }
    }
    return;
  }

  // CBZ / CBNZ
  if ((w & 0x7E000000u) == 0x34000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_nz = ((w >> 24u) & 1u) != 0u;
    const uint32_t rt = w & 31u;
    const int64_t delta = sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    if (!emit) {
      ctx.mark_gpr_read(rt, is64);
      if (!is64) ctx.uses_uint32 = true;
    } else if (tb) {
      uint32_t tidx = 0u;
      if (is_internal_target(target, base_addr, word_count, &tidx)) {
        rec();
        tb->put_str("    if (");
        if (!is64 && !ctx.is_gpr_narrow32(rt)) tb->put_str("(uint32_t)");
        tb->put_reg_x(rt);
        tb->put_str(is_nz ? " != 0) goto loc_" : " == 0) goto loc_");
        tb->put_u64_hex(target, true);
        tb->put_str(";\n");
      }
    }
    return;
  }

  // TBZ / TBNZ
  if ((w & 0x7E000000u) == 0x36000000u) {
    const bool is_nz = ((w >> 24u) & 1u) != 0u;
    const uint32_t bit = (((w >> 31u) & 1u) << 5u) | ((w >> 19u) & 31u);
    const uint32_t rt = w & 31u;
    const int64_t delta = sign_extend((w >> 5u) & 0x3FFFu, 14u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    if (!emit) {
      ctx.mark_gpr_read(rt, bit >= 32u);
      if (bit == 31u) { ctx.uses_int32 = true; ctx.mark_gpr_signed32(rt); }
      else if (bit == 63u) ctx.uses_int64_t = true;
    } else if (tb) {
      uint32_t tidx = 0u;
      if (is_internal_target(target, base_addr, word_count, &tidx)) {
        rec();
        if (bit == 31u) {
          tb->put_str("    if (");
          emit_reg_as(*tb, &ctx, rt, 32u, true);
          tb->put_str(is_nz ? " < 0) goto loc_" : " >= 0) goto loc_");
        } else if (bit == 63u) {
          tb->put_str("    if ((int64_t)");
          tb->put_reg_x(rt);
          tb->put_str(is_nz ? " < 0) goto loc_" : " >= 0) goto loc_");
        } else if (bit == 0u) {
          tb->put_str("    if ((");
          tb->put_reg_x(rt);
          tb->put_str(" & 1ULL) ");
          tb->put_str(is_nz ? "!= 0) goto loc_" : "== 0) goto loc_");
        } else {
          tb->put_str("    if (((");
          tb->put_reg_x(rt);
          tb->put_str(" >> ");
          tb->put_u64_dec(bit);
          tb->put_str(") & 1ULL) ");
          tb->put_str(is_nz ? "!= 0) goto loc_" : "== 0) goto loc_");
        }
        tb->put_u64_hex(target, true);
        tb->put_str(";\n");
      }
    }
    return;
  }

  // B.cond
  if ((w & 0xFF000010u) == 0x54000000u) {
    const uint32_t cond = w & 0xFu;
    const int64_t delta = sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    if (!emit) {
      if (cmp.valid && !cmp.is_fp) {
        const bool signed_cmp = (cond == 0xAu || cond == 0xBu || cond == 0xCu || cond == 0xDu);
        if (cmp.is32) {
          if (signed_cmp) ctx.uses_int32 = true;
          else ctx.uses_uint32 = true;
        } else {
          if (signed_cmp) ctx.uses_int64_t = true;
          else ctx.uses_uint64_t = true;
        }
      }
    } else if (tb) {
      uint32_t tidx = 0u;
      if (is_internal_target(target, base_addr, word_count, &tidx)) {
        rec();
        if (cond == 0xEu || cond == 0xFu) {
          tb->put_str("    goto loc_");
          tb->put_u64_hex(target, true);
          tb->put_str(";\n");
        } else {
          tb->put_str("    if ");
          emit_cond_expr(*tb, cond, cmp, &ctx);
          tb->put_str(" goto loc_");
          tb->put_u64_hex(target, true);
          tb->put_str(";\n");
        }
      }
    }
    return;
  }

  // ADRP / ADR
  if ((w & 0x1F000000u) == 0x10000000u) {
    const bool is_adrp = ((w >> 31u) & 1u) != 0u;
    const uint32_t rd = w & 31u;
    const uint32_t immlo = (w >> 29u) & 3u;
    const uint32_t immhi = (w >> 5u) & 0x7FFFFu;
    const int64_t imm21 = sign_extend((immhi << 2u) | immlo, 21u);
    const uint64_t val = is_adrp
        ? ((pc & ~0xFFFULL) + (static_cast<uint64_t>(imm21) << 12u))
        : (pc + static_cast<uint64_t>(imm21));
    if (rd < 31u) {
      if (!emit) {
        ctx.mark_gpr_write(rd);
        ctx.adrp_page[rd] = val;
        ctx.adrp_valid[rd] = is_adrp;
        if (is_adrp) {
          ctx.saved_adrp_page[rd] = val;
          ctx.saved_adrp_valid[rd] = true;
          ctx.adrp_consumed[rd] = false;
          ctx.adrp_def_idx[rd] = ctx.cur_insn_idx;
          ctx.adrp_consume_idx[rd] = 0u;
        }
      } else if (tb) {
        if (is_adrp) {
          ctx.adrp_page[rd] = val;
          ctx.adrp_valid[rd] = true;
          ctx.saved_adrp_page[rd] = val;
          ctx.saved_adrp_valid[rd] = true;
          ctx.adrp_consumed[rd] = false;
          ctx.adrp_def_idx[rd] = ctx.cur_insn_idx;
          ctx.adrp_consume_idx[rd] = 0u;
        } else {
          ctx.clear_adrp(rd);
        }
        if (!is_adrp) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x(rd);
          tb->put_str(" = 0x");
          tb->put_u64_hex(val, true);
          tb->put_str("ULL;\n");
        }
      }
    }
    return;
  }

  // MOVZ / MOVN / MOVK (opc=1 is unallocated)
  if ((w & 0x1F800000u) == 0x12800000u && ((w >> 29u) & 3u) != 1u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t opc = (w >> 29u) & 3u;  // 0=movn, 2=movz, 3=movk
    const uint32_t hw = (w >> 21u) & 3u;
    const uint64_t imm16 = static_cast<uint64_t>((w >> 5u) & 0xFFFFu);
    const uint32_t rd = w & 31u;
    if (rd < 31u && (is64 || hw < 2u)) {
      const uint32_t shift = hw * 16u;
      if (opc == 3u) {  // MOVK
        if (!emit) {
          ctx.mark_gpr_read(rd, is64);
          ctx.mark_gpr_write(rd, is64);
        } else if (tb) {
          const uint64_t clear_mask = ~(0xFFFFULL << shift);
          rec();
          tb->put_str("    ");
          tb->put_reg_x(rd);
          tb->put_str(" = (");
          tb->put_reg_x(rd);
          tb->put_str(" & 0x");
          tb->put_u64_hex(is64 ? clear_mask : (clear_mask & 0xFFFFFFFFULL), true);
          tb->put_str("ULL) | 0x");
          tb->put_u64_hex(imm16 << shift, true);
          tb->put_str("ULL;\n");
          ctx.clear_adrp(rd);
        }
      } else {
        uint64_t val = imm16 << shift;
        if (opc == 0u) val = ~val;
        if (!is64) val &= 0xFFFFFFFFULL;
        if (!emit) {
          ctx.mark_gpr_write(rd, is64);
        } else if (tb) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x(rd);
          tb->put_str(" = ");
          tb->put_imm(val);
          tb->put_str(";\n");
          ctx.clear_adrp(rd);
        }
      }
    }
    return;
  }

  // Logical Immediate: AND / ORR / EOR / ANDS (TST)
  if ((w & 0x1F800000u) == 0x12000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t opc = (w >> 29u) & 3u;  // 0=and, 1=orr, 2=eor, 3=ands
    const uint32_t N = (w >> 22u) & 1u;
    const uint32_t immr = (w >> 16u) & 0x3Fu;
    const uint32_t imms = (w >> 10u) & 0x3Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    uint64_t imm = 0ULL;
    if (decode_bitmask_imm(N, imms, immr, is64, &imm)) {
      const bool sets_flags = (opc == 3u);
      if (sets_flags) {
        cmp = make_nzcv_cmp(!is64);
      }
      if (!emit) {
        if (rn < 31u) ctx.mark_gpr_read(rn, is64);
        if (rd < 31u) ctx.mark_gpr_write(rd, is64);
        else if (!sets_flags) ctx.uses_sp = true;
        if (sets_flags) {
          ctx.uses_nzcv = true;
          ctx.uses_uint32 = true;
          if (is64) ctx.uses_uint64_t = true;
        }
        if (!is64 && !(sets_flags && rd == 31u)) ctx.uses_uint32 = true;
      } else if (tb) {
        if (sets_flags) {
          rec();
          tb->put_str(is64 ? "    { uint64_t __tr = (" : "    { uint32_t __tr = (");
          tb->put_reg_x(rn);
          tb->put_str(" & ");
          tb->put_imm(imm);
          tb->put_str(is64
              ? "); __hex_nzcv = ((uint32_t)((__tr >> 63) & 1u) << 3) | ((__tr == 0u) ? 4u : 0u);"
              : "); __hex_nzcv = (((__tr >> 31) & 1u) << 3) | ((__tr == 0u) ? 4u : 0u);");
          if (rd < 31u) {
            tb->put_char(' ');
            tb->put_reg_x(rd);
            tb->put_str(" = __tr;");
            ctx.clear_adrp(rd);
          }
          tb->put_str(" }\n");
        } else {
          rec();
          tb->put_str("    ");
          tb->put_reg_x_or_sp(rd);
          tb->put_str(" = ");
          if (opc == 1u && rn == 31u) {
            tb->put_imm(imm);
          } else {
            const bool elide_u32 = (!is64 && rd < 31u && ((ctx.is_gpr_u32(rd) && (rn == 31u || !ctx.is_gpr_i32(rn))) || (rn < 31u && ctx.is_gpr_u32(rn))));
            if (!is64 && !elide_u32) tb->put_str("(uint32_t)(");
            tb->put_reg_x(rn);
            tb->put_str(opc == 1u ? " | " : (opc == 2u ? " ^ " : " & "));
            tb->put_imm(imm);
            if (!is64 && !elide_u32) tb->put_char(')');
          }
          tb->put_str(";\n");
          if (rd < 31u) ctx.clear_adrp(rd);
        }
      }
    }
    return;
  }

  // ADD / ADDS / SUB / SUBS (immediate)
  if ((w & 0x1F800000u) == 0x11000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const bool sets_flags = ((w >> 29u) & 1u) != 0u;
    const uint32_t sh = (w >> 22u) & 1u;
    const uint64_t imm = static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;

    if (sets_flags) {
      cmp = make_nzcv_cmp(!is64);
    }

    // ADRP + ADD global address resolution
    if (!is_sub && !sets_flags && is64 && rn < 31u && rd < 31u && (ctx.adrp_valid[rn] || (imm != 0ULL && ctx.saved_adrp_valid[rn] && !ctx.adrp_consumed[rn])) && (((ctx.adrp_valid[rn] ? ctx.adrp_page[rn] : ctx.saved_adrp_page[rn]) + imm) >= 0x100ULL)) {
      const uint64_t gaddr = (ctx.adrp_valid[rn] ? ctx.adrp_page[rn] : ctx.saved_adrp_page[rn]) + imm;
      if (!emit) {
        const bool keep_saved = (rd == rn) && ctx.saved_adrp_valid[rd];
        const uint64_t keep_page = ctx.saved_adrp_page[rd];
        if (rn == 0u) ctx.x0_read_since_write = true;
        ctx.add_global(gaddr, true);
        ctx.uses_uintptr = true;
        ctx.mark_gpr_write(rd, is64);
        if (keep_saved) { ctx.saved_adrp_valid[rd] = true; ctx.saved_adrp_page[rd] = keep_page; ctx.adrp_consumed[rd] = true; ctx.adrp_consume_idx[rd] = ctx.cur_insn_idx; }
      } else if (tb) {
        const bool keep_saved = (rd == rn) && ctx.saved_adrp_valid[rd];
        const uint64_t keep_page = ctx.saved_adrp_page[rd];
        ctx.clear_adrp(rd);
        if (keep_saved) { ctx.saved_adrp_valid[rd] = true; ctx.saved_adrp_page[rd] = keep_page; ctx.adrp_consumed[rd] = true; ctx.adrp_consume_idx[rd] = ctx.cur_insn_idx; }
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rd);
        tb->put_str(" = (uintptr_t)(&global_");
        tb->put_u64_hex(gaddr, true);
        tb->put_str(");\n");
      }
      return;
    }

    if (!emit) {
      if (rn == 31u) ctx.uses_sp = true;
      else {
        ctx.mark_gpr_read(rn, is64);
        if (!is64 && imm != 0ULL) ctx.mark_gpr_wrap32(rn);
      }
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
      else if (!sets_flags) {
        ctx.uses_sp = true;
        if (!(ctx.sp_promo && ctx.sp_promo->insn_sp_off &&
              ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited)) {
          ctx.clear_adrp_slots();
        }
      }
      if (sets_flags) {
        ctx.uses_nzcv = true;
        ctx.uses_uint32 = true;
        if (is64) ctx.uses_uint64_t = true;
      }
      if (!is64 && !(sets_flags && rd == 31u)) ctx.uses_uint32 = true;
    } else if (tb) {
      rec();
      if (sets_flags) {
        tb->put_str(is64 ? "    { uint64_t __ca = " : "    { uint32_t __ca = ");
        if (!is64 && !(rn < 31u && ctx.is_gpr_narrow32(rn))) tb->put_str("(uint32_t)");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(", __cb = ");
        tb->put_imm(imm);
        emit_nzcv_addsub_tail(*tb, is64, is_sub, rd);
        if (rd < 31u) ctx.clear_adrp(rd);
        return;
      }
      if (ctx.sp_promo && rn == 31u && rd == 29u && !is_sub && ctx.sp_promo->omit_x29_sp_mov) return;
      if (ctx.sp_promo && ctx.sp_promo->all_sp_promoted) {
        if (rn == 31u && rd == 31u) return;
        if (rd == 31u && rn < 31u && !is_sub && imm == 0ULL) return;
      }
      if (ctx.sp_promo && !is_sub && imm == 0ULL &&
          ((rd == 31u && rn < 31u) || (rn == 31u && rd < 31u)) &&
          ctx.sp_promo->elide_sp_restore && ctx.sp_promo->elide_sp_restore[ctx.cur_insn_idx] != 0u) return;
      if (ctx.sp_promo && ctx.sp_promo->alloca_split_active && rn == 31u && rd == 31u) return;
      if (ctx.sp_promo && ctx.sp_promo->alloca_split_active && rn == 29u && rd == 31u && !is_sub && imm == 0ULL) return;
      if (ctx.sp_promo && ctx.sp_promo->escaped_const_frame && is64 && !is_sub && !sets_flags &&
          rn == 31u && rd < 31u && ctx.sp_promo->insn_sp_off &&
          ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited) {
        const int64_t rel = ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] + static_cast<int64_t>(imm) - ctx.sp_promo->min_sp_off;
        if (rel >= 0LL && rel < static_cast<int64_t>(ctx.sp_promo->escaped_frame_size)) {
          tb->put_str("    ");
          tb->put_reg_x(rd);
          tb->put_str(" = (uintptr_t)(");
          if (rel == 0LL) {
            tb->put_str("stack_buf");
          } else {
            tb->put_str("stack_buf + ");
            tb->put_u64_dec(static_cast<uint64_t>(rel));
          }
          tb->put_str(");\n");
          ctx.clear_adrp(rd);
          return;
        }
      }
      const bool elide_u32 = (!is64 && rd < 31u && rn < 31u &&
                              ((imm == 0ULL && (ctx.is_gpr_narrow32(rd) || ctx.is_gpr_u32(rn))) ||
                               ctx.is_gpr_u32(rd) ||
                               (ctx.is_gpr_u32(rn) && imm <= 0xFFFFFFFFULL)));
      tb->put_str("    ");
      tb->put_reg_x_or_sp(rd);
      tb->put_str(" = ");
      if (!is64 && !elide_u32) tb->put_str("(uint32_t)(");
      if (!is64 && imm != 0ULL && rn < 31u && ctx.is_gpr_i32(rn)) tb->put_str("(uint32_t)");
      tb->put_reg_x_or_sp(rn);
      if (imm != 0ULL) {
        tb->put_str(is_sub ? " - " : " + ");
        tb->put_imm(imm);
      }
      if (!is64 && !elide_u32) tb->put_char(')');
      tb->put_str(";\n");
      if (rd < 31u) ctx.clear_adrp(rd);
      else if (!sets_flags && !(ctx.sp_promo && ctx.sp_promo->insn_sp_off &&
                                ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited)) {
        ctx.clear_adrp_slots();
      }
    }
    return;
  }

  // ADD / ADDS / SUB / SUBS (shifted register)
  if ((w & 0x1F200000u) == 0x0B000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const bool sets_flags = ((w >> 29u) & 1u) != 0u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;

    if (sets_flags) {
      cmp = make_nzcv_cmp(!is64);
    }
    if (!emit) {
      ctx.mark_gpr_read(rn, is64);
      ctx.mark_gpr_read(rm, is64);
      if (!is64) { ctx.mark_gpr_wrap32(rn); ctx.mark_gpr_wrap32(rm); }
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
      if (!is64 && imm6 != 0u && shift_type == 2u) ctx.mark_gpr_signed32(rm);
      if (!is64 && imm6 != 0u && shift_type == 1u) ctx.mark_gpr_unsigned32(rm);
      if (sets_flags) {
        ctx.uses_nzcv = true;
        ctx.uses_uint32 = true;
        if (is64) ctx.uses_uint64_t = true;
      }
      if (!is64) ctx.uses_uint32 = true;
      if (imm6 != 0u) {
        if (is64) ctx.uses_uint64_t = true;
        if (shift_type == 2u) { if (is64) ctx.uses_int64_t = true; else ctx.uses_int32 = true; }
      }
    } else if (tb) {
      if (is64 && is_sub && rd < 31u && ctx.sp_promo &&
          ctx.sp_promo->alloca_split_active && ctx.sp_promo->reg_alloca_count > 0u) {
        for (uint32_t ri = 0u; ri < ctx.sp_promo->reg_alloca_count; ++ri) {
          if (ctx.sp_promo->reg_allocas[ri].emit_idx == ctx.cur_insn_idx) {
            rec();
            tb->put_str("    ");
            tb->put_reg_x(rd);
            tb->put_str(" = (uintptr_t)__builtin_alloca((size_t)(");
            emit_shifted_reg(*tb, rm, shift_type, imm6, true);
            tb->put_str("));\n");
            if (ctx.sp_promo->sp_used_after_alloca) {
              tb->put_str("    sp = ");
              tb->put_reg_x(rd);
              tb->put_str(";\n");
            }
            ctx.clear_adrp(rd);
            return;
          }
        }
      }
      if (sets_flags) {
        rec();
        tb->put_str(is64 ? "    { uint64_t __ca = " : "    { uint32_t __ca = ");
        if (!is64 && !(rn < 31u && ctx.is_gpr_narrow32(rn))) tb->put_str("(uint32_t)");
        tb->put_reg_x(rn);
        tb->put_str(", __cb = ");
        emit_shifted_reg(*tb, rm, shift_type, imm6, is64);
        emit_nzcv_addsub_tail(*tb, is64, is_sub, rd);
        if (rd < 31u) ctx.clear_adrp(rd);
        return;
      }
      if (rd < 31u) {
        const bool elide_u32 = (!is64 &&
                                (ctx.is_gpr_u32(rd) ||
                                 (imm6 == 0u && (rn == 31u || ctx.is_gpr_u32(rn)) &&
                                  (rm == 31u || ctx.is_gpr_u32(rm)) && (rn != 31u || rm != 31u))));
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rd);
        tb->put_str(" = ");
        if (!is64 && !elide_u32) tb->put_str("(uint32_t)(");
        if (rn == 31u && is_sub) {
          tb->put_str("-");
        } else {
          if (!is64 && rn < 31u && ctx.is_gpr_i32(rn)) tb->put_str("(uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str(is_sub ? " - " : " + ");
        }
        if (!is64 && imm6 == 0u && rm < 31u && ctx.is_gpr_i32(rm)) tb->put_str("(uint32_t)");
        emit_shifted_reg(*tb, rm, shift_type, imm6, is64);
        if (!is64 && !elide_u32) tb->put_char(')');
        tb->put_str(";\n");
        ctx.clear_adrp(rd);
      }
    }
    return;
  }

  // ADD / ADDS / SUB / SUBS (extended register)
  if ((w & 0x1FE00000u) == 0x0B200000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const bool sets_flags = ((w >> 29u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t option = (w >> 13u) & 7u;
    const uint32_t imm3 = (w >> 10u) & 7u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sets_flags) {
      cmp = make_nzcv_cmp(!is64);
    }
    if (!emit) {
      if (rn == 31u) ctx.uses_sp = true;
      else ctx.mark_gpr_read(rn, is64);
      const bool rm_is64 = (option == 3u || option == 7u) && is64;
      ctx.mark_gpr_read(rm, rm_is64);
      if (option == 6u) ctx.mark_gpr_signed32(rm);
      else if (option == 2u) ctx.mark_gpr_unsigned32(rm);
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
      else if (!sets_flags) ctx.uses_sp = true;
      ctx.uses_uint64_t = true;
      mark_ext_types(ctx, option, imm3);
      if (sets_flags) {
        ctx.uses_nzcv = true;
        ctx.uses_uint32 = true;
      }
      if (!is64) ctx.uses_uint32 = true;
    } else if (tb) {
      if (is64 && is_sub && rd < 31u && rn < 31u && ctx.sp_promo &&
          ctx.sp_promo->alloca_split_active && ctx.sp_promo->reg_alloca_count > 0u) {
        for (uint32_t ri = 0u; ri < ctx.sp_promo->reg_alloca_count; ++ri) {
          if (ctx.sp_promo->reg_allocas[ri].emit_idx == ctx.cur_insn_idx) {
            rec();
            tb->put_str("    ");
            tb->put_reg_x(rd);
            tb->put_str(" = (uintptr_t)__builtin_alloca((size_t)(");
            emit_ext_reg(*tb, rm, option, imm3);
            tb->put_str("));\n");
            if (ctx.sp_promo->sp_used_after_alloca) {
              tb->put_str("    sp = ");
              tb->put_reg_x(rd);
              tb->put_str(";\n");
            }
            ctx.clear_adrp(rd);
            return;
          }
        }
      }
      if (sets_flags) {
        rec();
        tb->put_str(is64 ? "    { uint64_t __ca = (uint64_t)" : "    { uint32_t __ca = (uint32_t)");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(is64 ? ", __cb = (uint64_t)" : ", __cb = (uint32_t)");
        emit_ext_reg(*tb, rm, option, imm3);
        emit_nzcv_addsub_tail(*tb, is64, is_sub, rd);
        if (rd < 31u) ctx.clear_adrp(rd);
        return;
      }
      if (is64 && rn == 31u && ctx.sp_promo && ctx.sp_promo->alloca_split_active && is_sub) {
        for (uint32_t pi = 0u; pi < ctx.sp_promo->probe_alloca_count; ++pi) {
          if (ctx.sp_promo->probe_allocas[pi].emit_idx == ctx.cur_insn_idx) {
            rec();
            tb->put_str("    sp = (uintptr_t)__builtin_alloca((size_t)(");
            tb->put_reg_x(ctx.sp_promo->probe_allocas[pi].hi_reg);
            if (ctx.sp_promo->probe_allocas[pi].has_rem && ctx.sp_promo->probe_allocas[pi].rem_reg < 31u) {
              tb->put_str(" + ");
              tb->put_reg_x(ctx.sp_promo->probe_allocas[pi].rem_reg);
            }
            tb->put_str(" + 32ULL));\n");
            return;
          }
        }
        if (rd == 31u) {
          rec();
          tb->put_str("    sp = (uintptr_t)__builtin_alloca((size_t)(");
          emit_ext_reg(*tb, rm, option, imm3);
          tb->put_str("));\n");
          return;
        }
        if (rd < 31u) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x(rd);
          tb->put_str(" = (uintptr_t)__builtin_alloca((size_t)(");
          emit_ext_reg(*tb, rm, option, imm3);
          tb->put_str("));\n");
          if (ctx.sp_promo->sp_used_after_alloca) {
            tb->put_str("    sp = ");
            tb->put_reg_x(rd);
            tb->put_str(";\n");
          }
          ctx.clear_adrp(rd);
          return;
        }
      }
      if (is64 && rn == 31u && rd == 31u && (option == 2u || option == 3u) && imm3 == 0u) {
        if (ctx.sp_promo && ctx.sp_promo->all_sp_promoted) return;
        uint64_t cval = 0ULL;
        if (resolve_const_reg_before(ctx.words, ctx.cur_insn_idx, rm, &cval, ctx.is_label) && cval <= 0x100000ULL) {
          rec();
          tb->put_str("    sp = sp");
          tb->put_str(is_sub ? " - " : " + ");
          tb->put_imm(cval);
          tb->put_str(";\n");
          return;
        }
      }
      rec();
      tb->put_str("    ");
      tb->put_reg_x_or_sp(rd);
      tb->put_str(" = ");
      const bool elide_ext_u32 = (!is64 && rd < 31u && ctx.is_gpr_u32(rd));
      if (!is64 && !elide_ext_u32) tb->put_str("(uint32_t)(");
      if (!is64 && rn < 31u && ctx.is_gpr_i32(rn)) tb->put_str("(uint32_t)");
      tb->put_reg_x_or_sp(rn);
      tb->put_str(is_sub ? " - " : " + ");
      emit_ext_reg(*tb, rm, option, imm3);
      if (!is64 && !elide_ext_u32) tb->put_char(')');
      tb->put_str(";\n");
      if (rd < 31u) ctx.clear_adrp(rd);
    }
    return;
  }

  // Logical (shifted register): AND / BIC / ORR (MOV) / ORN (MVN) / EOR / EON / ANDS
  if ((w & 0x1F000000u) == 0x0A000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t opc = (w >> 29u) & 3u;
    const uint32_t shift_type = (w >> 22u) & 3u;
    const bool invert = ((w >> 21u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;

    // `mov x29, x29` (ObjC autorelease marker) -> no-op.
    if (opc == 1u && !invert && shift_type == 0u && imm6 == 0u && rn == 31u && rd == 29u && rm == 29u) {
      return;
    }
    if (opc == 3u) {
      cmp = make_nzcv_cmp(!is64);
    }
    if (!emit) {
      if (rn < 31u) ctx.mark_gpr_read(rn, is64);
      if (rm < 31u) ctx.mark_gpr_read(rm, is64);
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
      if (opc == 3u) {
        ctx.uses_nzcv = true;
        ctx.uses_uint32 = true;
        if (is64) ctx.uses_uint64_t = true;
      }
      if (!is64) ctx.uses_uint32 = true;
      if (imm6 != 0u) {
        if (is64) ctx.uses_uint64_t = true;
        if (shift_type == 2u) { if (is64) ctx.uses_int64_t = true; else ctx.uses_int32 = true; }
      }
    } else if (tb && opc == 3u) {
      rec();
      tb->put_str(is64 ? "    { uint64_t __tr = (" : "    { uint32_t __tr = (");
      tb->put_reg_x(rn);
      tb->put_str(invert ? " & ~(" : " & (");
      emit_shifted_reg(*tb, rm, shift_type, imm6, is64);
      tb->put_str(is64
          ? ")); __hex_nzcv = ((uint32_t)((__tr >> 63) & 1u) << 3) | ((__tr == 0u) ? 4u : 0u);"
          : ")); __hex_nzcv = (((__tr >> 31) & 1u) << 3) | ((__tr == 0u) ? 4u : 0u);");
      if (rd < 31u) {
        tb->put_char(' ');
        tb->put_reg_x(rd);
        tb->put_str(" = __tr;");
        ctx.clear_adrp(rd);
      }
      tb->put_str(" }\n");
      return;
    } else if (tb && rd < 31u) {
      rec();
      const bool is_mov = (opc == 1u && !invert && rn == 31u && imm6 == 0u);
      const bool elide_u32 = (!is64 &&
                              ((is_mov && (ctx.is_gpr_narrow32(rd) || (rm < 31u && ctx.is_gpr_u32(rm)))) ||
                               (!is_mov &&
                                (ctx.is_gpr_u32(rd) ||
                                 (imm6 == 0u && (rn == 31u || ctx.is_gpr_u32(rn)) &&
                                  (rm == 31u || ctx.is_gpr_u32(rm)) && (rn != 31u || rm != 31u))))));
      tb->put_str("    ");
      tb->put_reg_x(rd);
      tb->put_str(" = ");
      if (!is64 && !elide_u32) tb->put_str("(uint32_t)(");
      if (is_mov) {
        tb->put_reg_x(rm);
      } else if (opc == 1u && invert && rn == 31u && imm6 == 0u) {
        tb->put_str("~");
        tb->put_reg_x(rm);
      } else {
        tb->put_reg_x(rn);
        tb->put_str(opc == 1u ? " | " : (opc == 2u ? " ^ " : " & "));
        if (invert) tb->put_str("~(");
        emit_shifted_reg(*tb, rm, shift_type, imm6, is64);
        if (invert) tb->put_char(')');
      }
      if (!is64 && !elide_u32) tb->put_char(')');
      tb->put_str(";\n");
      ctx.clear_adrp(rd);
    }
    return;
  }

  // UBFM / SBFM (LSL / LSR / ASR / SXTW / SXTH / SXTB / UXTB / UXTH)
  if ((w & 0x1F800000u) == 0x13000000u &&
      (((w >> 29u) & 3u) == 0u || ((w >> 29u) & 3u) == 2u) &&
      (((w >> 22u) & 1u) == ((w >> 31u) & 1u))) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t opc = (w >> 29u) & 3u;  // 0=sbfm, 2=ubfm
    const uint32_t immr = (w >> 16u) & 0x3Fu;
    const uint32_t imms = (w >> 10u) & 0x3Fu;
    if (!is64 && (immr >= 32u || imms >= 32u)) return;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t width = is64 ? 64u : 32u;
    if (!emit) {
      const bool is_sxtw = (opc == 0u && is64 && immr == 0u && imms == 31u);
      ctx.mark_gpr_read(rn, is64 && !is_sxtw);
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
      if (is_sxtw) {
        ctx.mark_gpr_signed32(rn);
      } else if (!is64 && opc == 0u && imms == 31u) {
        ctx.mark_gpr_signed32(rn);
        if (rd < 31u) ctx.mark_gpr_signed32(rd);
      } else if (!is64 && opc == 2u && imms == 31u) {
        ctx.mark_gpr_unsigned32(rn);
      }
      ctx.uses_uint32 = true;
      if (opc == 0u) {
        ctx.uses_uint64_t = true;
        ctx.uses_int64_t = true;
        ctx.uses_int32 = true;
        ctx.uses_int16 = true;
        ctx.uses_int8 = true;
      }
    } else if (tb && rd < 31u) {
      rec();
      tb->put_str("    ");
      tb->put_reg_x(rd);
      tb->put_str(" = ");
      if (opc == 0u && is64 && immr == 0u && imms == 31u) {
        // SXTW
        tb->put_str("(int64_t)");
        emit_reg_as(*tb, &ctx, rn, 32u, true);
      } else if (opc == 0u && immr == 0u && imms == 7u) {
        tb->put_str(is64 ? "(int64_t)(int8_t)" : "(uint32_t)(int8_t)");
        tb->put_reg_x(rn);
      } else if (opc == 0u && immr == 0u && imms == 15u) {
        tb->put_str(is64 ? "(int64_t)(int16_t)" : "(uint32_t)(int16_t)");
        tb->put_reg_x(rn);
      } else if (opc == 2u && imms == width - 1u) {
        // LSR (MUST keep (uint32_t) if rn is int32_t!)
        if (!is64) {
          if (ctx.is_gpr_u32(rn)) {
            tb->put_reg_x(rn);
          } else {
            tb->put_str("((uint32_t)");
            tb->put_reg_x(rn);
            tb->put_char(')');
          }
        } else {
          tb->put_reg_x(rn);
        }
        tb->put_str(" >> ");
        tb->put_u64_dec(immr);
      } else if (opc == 0u && imms == width - 1u) {
        // ASR
        if (is64) {
          tb->put_str("((int64_t)");
          tb->put_reg_x(rn);
          tb->put_str(" >> ");
          tb->put_u64_dec(immr);
          tb->put_char(')');
        } else if (ctx.is_gpr_narrow32(rd)) {
          emit_reg_as(*tb, &ctx, rn, 32u, true);
          tb->put_str(" >> ");
          tb->put_u64_dec(immr);
        } else {
          tb->put_str("(uint32_t)(");
          emit_reg_as(*tb, &ctx, rn, 32u, true);
          tb->put_str(" >> ");
          tb->put_u64_dec(immr);
          tb->put_char(')');
        }
      } else if (opc == 2u && imms + 1u == immr) {
        // LSL
        const uint32_t sh = (width - immr) & (width - 1u);
        const bool rn_i32 = (!is64 && rn < 31u && ctx.is_gpr_i32(rn));
        const bool elide_lsl_u32 = (!is64 && (ctx.is_gpr_u32(rd) || (rn < 31u && ctx.is_gpr_u32(rn))));
        if (!is64 && !elide_lsl_u32) tb->put_str("(uint32_t)(");
        if (sh == 1u) {
          tb->put_str(rn_i32 ? "2u * (uint32_t)" : "2 * ");
          tb->put_reg_x(rn);
        } else {
          if (rn_i32) tb->put_str("(uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str(" << ");
          tb->put_u64_dec(sh);
        }
        if (!is64 && !elide_lsl_u32) tb->put_char(')');
      } else if (imms >= immr) {
        // Generic bitfield extract (UBFX / SBFX)
        const uint32_t bits = imms - immr + 1u;
        if (opc == 0u) {
          if (bits >= width) {
            if (!is64) tb->put_str("(uint32_t)");
            tb->put_reg_x(rn);
          } else {
            const uint32_t sh = width - bits;
            tb->put_str(is64 ? "(((int64_t)(((uint64_t)" : "(uint32_t)(((int32_t)(((uint32_t)");
            tb->put_reg_x(rn);
            tb->put_str(" >> ");
            tb->put_u64_dec(immr);
            tb->put_str(") << ");
            tb->put_u64_dec(sh);
            tb->put_str(")) >> ");
            tb->put_u64_dec(sh);
            tb->put_char(')');
          }
        } else {
          const uint64_t mask = (bits >= 64u) ? ~0ULL : ((1ULL << bits) - 1ULL);
          if (!is64) tb->put_str("((uint32_t)");
          else tb->put_char('(');
          tb->put_reg_x(rn);
          tb->put_str(" >> ");
          tb->put_u64_dec(immr);
          tb->put_str(") & ");
          tb->put_imm(mask);
        }
      } else {
        // Bitfield insert-at-zero (UBFIZ / SBFIZ)
        const uint32_t bits = imms + 1u;
        if (opc == 0u) {
          const uint32_t sh_l = width - bits;
          const uint32_t sh_r = immr - bits;
          tb->put_str(is64 ? "(((int64_t)((uint64_t)" : "(uint32_t)(((int32_t)((uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str(" << ");
          tb->put_u64_dec(sh_l);
          tb->put_str(")) >> ");
          tb->put_u64_dec(sh_r);
          tb->put_char(')');
        } else {
          const uint32_t lshift = (width - immr) & (width - 1u);
          const uint64_t mask = (bits >= 64u) ? ~0ULL : ((1ULL << bits) - 1ULL);
          if (!is64) tb->put_str("(uint32_t)(");
          tb->put_str("((");
          tb->put_reg_x(rn);
          tb->put_str(" & ");
          tb->put_imm(mask);
          tb->put_str(") << ");
          tb->put_u64_dec(lshift);
          tb->put_char(')');
          if (!is64) tb->put_char(')');
        }
      }
      tb->put_str(";\n");
      ctx.clear_adrp(rd);
    }
    return;
  }

  // Conditional Select: CSEL / CSINC (CSET) / CSINV / CSNEG
  if ((w & 0x3FE00800u) == 0x1A800000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool op_neg = ((w >> 30u) & 1u) != 0u;
    const uint32_t op2 = (w >> 10u) & 1u;  // 0=csel/csinv, 1=csinc/csneg
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t cond = (w >> 12u) & 0xFu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_gpr_read(rn, is64);
      ctx.mark_gpr_read(rm, is64);
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
      if (!is64) ctx.uses_uint32 = true;
      if (cmp.valid && !cmp.is_fp) {
        const bool signed_cmp = (cond == 0xAu || cond == 0xBu || cond == 0xCu || cond == 0xDu);
        const bool unsigned_cmp = (cond == 0x2u || cond == 0x3u || cond == 0x8u || cond == 0x9u);
        if (cmp.is32) {
          if (signed_cmp) {
            ctx.uses_int32 = true;
            if (!cmp.lhs_is_sp) ctx.mark_gpr_signed32(cmp.lhs_reg);
            if (!cmp.is_imm && cmp.rhs_kind == 0u) ctx.mark_gpr_signed32(cmp.rhs_reg);
          } else {
            ctx.uses_uint32 = true;
            if (unsigned_cmp) {
              if (!cmp.lhs_is_sp) ctx.mark_gpr_unsigned32(cmp.lhs_reg);
              if (!cmp.is_imm && cmp.rhs_kind == 0u) ctx.mark_gpr_unsigned32(cmp.rhs_reg);
            }
          }
        } else {
          if (signed_cmp) ctx.uses_int64_t = true;
          else ctx.uses_uint64_t = true;
        }
      }
    } else if (tb && rd < 31u) {
      rec();
      tb->put_str("    ");
      tb->put_reg_x(rd);
      tb->put_str(" = ");
      if (!op_neg && op2 == 1u && rn == 31u && rm == 31u && cond < 0xEu && cmp.valid) {
        // CSET rd, invert(cond) -> (inv_cond) or (!(cond))
        const uint32_t inv_cond = cond ^ 1u;
        if (cmp.is_nzcv_var || cmp.is_snap || (!cmp.is_ccmp && cond_fusable_for_cmp(cmp, inv_cond))) {
          emit_cond_expr(*tb, inv_cond, cmp, &ctx);
        } else {
          tb->put_str("(!");
          emit_cond_expr(*tb, cond, cmp, &ctx);
          tb->put_char(')');
        }
        tb->put_str(";\n");
        ctx.clear_adrp(rd);
        return;
      }
      const bool pure_csel = (!op_neg && op2 == 0u);
      const bool elide_csel_u32 =
          (!is64 &&
           ((ctx.is_gpr_u32(rd) && !(op_neg && op2 == 1u && rm < 31u && ctx.is_gpr_i32(rm))) ||
            (pure_csel && ((rn == 31u || ctx.is_gpr_u32(rn)) && (rm == 31u || ctx.is_gpr_u32(rm)) && (rn != 31u || rm != 31u)))));
      if (!is64 && !elide_csel_u32) tb->put_str("(uint32_t)(");
      emit_cond_expr(*tb, cond, cmp, &ctx);
      tb->put_str(" ? ");
      tb->put_reg_x(rn);
      tb->put_str(" : ");
      if (pure_csel) {
        tb->put_reg_x(rm);
      } else if (!op_neg && op2 == 1u) {
        if (rm == 31u) {
          tb->put_str(is64 ? "1ULL" : "1u");
        } else {
          tb->put_char('(');
          if (!is64 && rm < 31u && ctx.is_gpr_i32(rm)) tb->put_str("(uint32_t)");
          tb->put_reg_x(rm);
          tb->put_str(is64 ? " + 1ULL)" : " + 1u)");
        }
      } else if (op_neg && op2 == 0u) {
        tb->put_str("~");
        tb->put_reg_x(rm);
      } else {
        tb->put_str("-");
        if (!is64 && rm < 31u && ctx.is_gpr_i32(rm)) tb->put_str("(uint32_t)");
        tb->put_reg_x(rm);
      }
      if (!is64 && !elide_csel_u32) tb->put_char(')');
      tb->put_str(";\n");
      ctx.clear_adrp(rd);
    }
    return;
  }

  // MADD / MSUB / MUL / MNEG
  if ((w & 0x7FE00000u) == 0x1B000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 15u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t ra = (w >> 10u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_gpr_read(rn, is64);
      ctx.mark_gpr_read(rm, is64);
      if (ra < 31u) ctx.mark_gpr_read(ra, is64);
      if (!is64) { ctx.mark_gpr_wrap32(rn); ctx.mark_gpr_wrap32(rm); if (ra < 31u) ctx.mark_gpr_wrap32(ra); }
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
      if (!is64) ctx.uses_uint32 = true;
    } else if (tb && rd < 31u) {
      const bool elide_u32 = (!is64 &&
                              (ctx.is_gpr_u32(rd) ||
                               ((rn == 31u || ctx.is_gpr_u32(rn)) && (rm == 31u || ctx.is_gpr_u32(rm)) &&
                                (ra == 31u || ctx.is_gpr_u32(ra)) && (rn != 31u || rm != 31u))));
      rec();
      tb->put_str("    ");
      tb->put_reg_x(rd);
      tb->put_str(" = ");
      if (!is64 && !elide_u32) tb->put_str("(uint32_t)(");
      if (ra < 31u) {
        if (!is64 && ctx.is_gpr_i32(ra)) tb->put_str("(uint32_t)");
        tb->put_reg_x(ra);
        tb->put_str(is_sub ? " - (" : " + (");
      } else if (is_sub) {
        tb->put_str("-(");
      }
      if (!is64 && rn < 31u && ctx.is_gpr_i32(rn)) tb->put_str("(uint32_t)");
      tb->put_reg_x(rn);
      tb->put_str(" * ");
      if (!is64 && rm < 31u && ctx.is_gpr_i32(rm)) tb->put_str("(uint32_t)");
      tb->put_reg_x(rm);
      if (ra < 31u || is_sub) tb->put_char(')');
      if (!is64 && !elide_u32) tb->put_char(')');
      tb->put_str(";\n");
      ctx.clear_adrp(rd);
    }
    return;
  }

  // UDIV / SDIV / LSLV / LSRV / ASRV / RORV
  if ((w & 0x7FE0C000u) == 0x1AC00000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t op2 = (w >> 10u) & 0x3Fu;
    if (op2 == 2u || op2 == 3u || op2 == 8u || op2 == 9u || op2 == 10u || op2 == 11u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (!emit) {
        ctx.mark_gpr_read(rn, is64);
        ctx.mark_gpr_read(rm, is64);
        if (rd < 31u) ctx.mark_gpr_write(rd, is64);
        if (!is64) {
          if (op2 == 3u) {
            ctx.mark_gpr_signed32(rn);
            ctx.mark_gpr_signed32(rm);
            if (rd < 31u) ctx.mark_gpr_signed32(rd);
          } else if (op2 == 10u) {
            ctx.mark_gpr_signed32(rn);
            if (rd < 31u) ctx.mark_gpr_signed32(rd);
          } else if (op2 == 2u || op2 == 9u) {
            ctx.mark_gpr_unsigned32(rn);
          }
        }
        ctx.uses_uint32 = true;
        ctx.uses_int32 = true;
        ctx.uses_int64_t = true;
      } else if (tb && rd < 31u) {
        rec();
        if (op2 == 11u) {
          const uint32_t smask = is64 ? 63u : 31u;
          tb->put_str("    { uint32_t __rs = (uint32_t)(");
          tb->put_reg_x(rm);
          tb->put_str(" & ");
          tb->put_u64_dec(smask);
          tb->put_str(is64 ? "); uint64 __v = " : "); uint32_t __v = (uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str("; ");
          tb->put_reg_x(rd);
          tb->put_str(is64 ? " = ((__v >> __rs) | (__v << ((64u - __rs) & 63u))); }\n"
                           : " = (uint32_t)((__v >> __rs) | (__v << ((32u - __rs) & 31u))); }\n");
          ctx.clear_adrp(rd);
          return;
        }
        tb->put_str("    ");
        tb->put_reg_x(rd);
        tb->put_str(" = ");
        if (op2 == 2u) {
          // UDIV (guard division by zero at exact operand width; direct when divisor is non-zero const)
          uint64_t div_c = 0ULL;
          const bool has_const_div = resolve_const_reg_before(ctx.words, ctx.cur_insn_idx, rm, &div_c, ctx.is_label);
          if (!is64 && has_const_div && static_cast<uint32_t>(div_c) != 0u) {
            const uint32_t d32 = static_cast<uint32_t>(div_c);
            const bool elide_outer = ctx.is_gpr_u32(rd) || ctx.is_gpr_u32(rn);
            if (!elide_outer) tb->put_str("(uint32_t)(");
            emit_reg_as(*tb, &ctx, rn, 32u, false);
            tb->put_str(" / ");
            tb->put_u64_dec(d32);
            tb->put_char('u');
            if (!elide_outer) tb->put_char(')');
          } else if (is64 && has_const_div && div_c != 0ULL) {
            tb->put_reg_x(rn);
            tb->put_str(" / ");
            tb->put_imm(div_c);
          } else {
            tb->put_char('(');
            if (!is64) emit_reg_as(*tb, &ctx, rm, 32u, false);
            else tb->put_reg_x(rm);
            tb->put_str(" != 0 ? ");
            if (!is64) {
              const bool elide_outer = ctx.is_gpr_u32(rd) || ctx.is_gpr_u32(rn);
              tb->put_str(elide_outer ? "(" : "(uint32_t)(");
              emit_reg_as(*tb, &ctx, rn, 32u, false);
              tb->put_str(" / ");
              emit_reg_as(*tb, &ctx, rm, 32u, false);
              tb->put_str(") : 0u)");
            } else {
              tb->put_char('(');
              tb->put_reg_x(rn);
              tb->put_str(" / ");
              tb->put_reg_x(rm);
              tb->put_str(") : 0)");
            }
          }
        } else if (op2 == 3u) {
          // SDIV (direct when divisor is const != 0 and != -1; otherwise guard /0 and INT_MIN/-1 UB)
          uint64_t div_c = 0ULL;
          const bool has_const_div = resolve_const_reg_before(ctx.words, ctx.cur_insn_idx, rm, &div_c, ctx.is_label);
          if (!is64) {
            const int32_t d32 = static_cast<int32_t>(static_cast<uint32_t>(div_c));
            if (has_const_div && d32 != 0 && d32 != -1) {
              const bool elide_outer = ctx.is_gpr_narrow32(rd);
              if (!elide_outer) tb->put_str("(uint32_t)(");
              emit_reg_as(*tb, &ctx, rn, 32u, true);
              tb->put_str(" / ");
              if (d32 == (-2147483647 - 1)) {
                tb->put_str("(-2147483647 - 1)");
              } else if (d32 < 0) {
                tb->put_str("(-");
                tb->put_u64_dec(static_cast<uint64_t>(-static_cast<int64_t>(d32)));
                tb->put_char(')');
              } else {
                tb->put_u64_dec(static_cast<uint64_t>(d32));
              }
              if (!elide_outer) tb->put_char(')');
            } else {
              tb->put_char('(');
              emit_reg_as(*tb, &ctx, rm, 32u, false);
              tb->put_str(" != 0 ? ((");
              emit_reg_as(*tb, &ctx, rn, 32u, false);
              tb->put_str(" == 0x80000000u && ");
              emit_reg_as(*tb, &ctx, rm, 32u, false);
              tb->put_str(" == 0xFFFFFFFFu) ? 0x80000000u : ");
              tb->put_str(ctx.is_gpr_narrow32(rd) ? "(" : "(uint32_t)(");
              emit_reg_as(*tb, &ctx, rn, 32u, true);
              tb->put_str(" / ");
              emit_reg_as(*tb, &ctx, rm, 32u, true);
              tb->put_str(")) : 0u)");
            }
          } else {
            const int64_t d64 = static_cast<int64_t>(div_c);
            if (has_const_div && d64 != 0LL && d64 != -1LL) {
              tb->put_str("(uint64)((int64_t)");
              tb->put_reg_x(rn);
              tb->put_str(" / ");
              if (d64 == (-9223372036854775807LL - 1LL)) {
                tb->put_str("(-9223372036854775807LL - 1LL)");
              } else if (d64 < 0LL) {
                tb->put_str("(-");
                tb->put_u64_dec(static_cast<uint64_t>(-d64));
                tb->put_str("LL)");
              } else {
                tb->put_u64_dec(static_cast<uint64_t>(d64));
                tb->put_str("LL");
              }
              tb->put_char(')');
            } else {
              tb->put_char('(');
              tb->put_reg_x(rm);
              tb->put_str(" != 0 ? ((");
              tb->put_reg_x(rn);
              tb->put_str(" == 0x8000000000000000ULL && ");
              tb->put_reg_x(rm);
              tb->put_str(" == 0xFFFFFFFFFFFFFFFFULL) ? 0x8000000000000000ULL : (uint64)((int64_t)");
              tb->put_reg_x(rn);
              tb->put_str(" / (int64_t)");
              tb->put_reg_x(rm);
              tb->put_str(")) : 0ULL)");
            }
          }
        } else if (op2 == 11u) {
          // RORV (UB-safe: shift counts strictly < width via mask & negation)
          const uint32_t smask = is64 ? 63u : 31u;
          if (!is64) tb->put_str("(uint32_t)(");
          tb->put_str("((");
          if (!is64) tb->put_str("(uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str(" >> (");
          tb->put_reg_x(rm);
          tb->put_str(" & ");
          tb->put_u64_dec(smask);
          tb->put_str(")) | (");
          if (!is64) tb->put_str("(uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str(" << ((0u - (uint32_t)");
          tb->put_reg_x(rm);
          tb->put_str(") & ");
          tb->put_u64_dec(smask);
          tb->put_str(")))");
          if (!is64) tb->put_char(')');
        } else {
          const char* sop = (op2 == 8u) ? " << " : " >> ";
          const uint32_t smask = is64 ? 63u : 31u;
          if (!is64) {
            const bool elide_outer = (op2 == 10u) ? ctx.is_gpr_narrow32(rd) : (ctx.is_gpr_u32(rd) || ctx.is_gpr_u32(rn));
            if (!elide_outer) tb->put_str("(uint32_t)(");
            if (op2 == 10u) {
              emit_reg_as(*tb, &ctx, rn, 32u, true);
            } else {
              emit_reg_as(*tb, &ctx, rn, 32u, false);
            }
            tb->put_str(sop);
            tb->put_char('(');
            tb->put_reg_x(rm);
            tb->put_str(" & ");
            tb->put_u64_dec(smask);
            tb->put_char(')');
            if (!elide_outer) tb->put_char(')');
          } else {
            if (op2 == 10u) tb->put_str("(uint64)((int64_t)");
            tb->put_reg_x(rn);
            tb->put_str(sop);
            tb->put_char('(');
            tb->put_reg_x(rm);
            tb->put_str(" & ");
            tb->put_u64_dec(smask);
            tb->put_char(')');
            if (op2 == 10u) tb->put_char(')');
          }
        }
        tb->put_str(";\n");
        ctx.clear_adrp(rd);
      }
      return;
    }
  }

  // LDP / STP (GPR 32/64 and FP/SIMD 32/64/128: signed offset, pre-index, post-index)
  if ((w & 0x3A000000u) == 0x28000000u) {
    const uint32_t opc = (w >> 30u) & 3u;
    const bool is_fp = ((w >> 26u) & 1u) != 0u;
    const uint32_t mode = (w >> 23u) & 3u;  // 1=post, 2=signed-off, 3=pre
    const bool is_load = ((w >> 22u) & 1u) != 0u;
    const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
    const uint32_t rt2 = (w >> 10u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;

    uint32_t scale = 4u;
    uint32_t bits = 32u;
    bool is_ldpsw = false;
    bool valid_pair = true;
    if (is_fp) {
      if (opc == 0u) { scale = 4u; bits = 32u; }
      else if (opc == 1u) { scale = 8u; bits = 64u; }
      else if (opc == 2u) { scale = 16u; bits = 128u; }
      else valid_pair = false;
    } else {
      if (opc == 2u) { scale = 8u; bits = 64u; }
      else if (opc == 0u) { scale = 4u; bits = 32u; }
      else if (opc == 1u && is_load && mode != 0u) { scale = 4u; bits = 32u; is_ldpsw = true; }
      else valid_pair = false;
    }

    if (valid_pair) {
    const int64_t disp = imm7 * static_cast<int64_t>(scale);
    if (!emit) {
      mark_mem_types(ctx, bits, is_ldpsw, is_fp);
      if (is_ldpsw) ctx.uses_int64_t = true;
      if (rn == 31u) ctx.uses_sp = true;
      else {
        ctx.mark_gpr_read(rn);
        if (mode == 1u || mode == 3u) ctx.mark_gpr_write(rn);
      }
      if (is_fp) {
        if (bits == 128u) {
          if (is_load) { ctx.mark_q_write(rt); ctx.mark_q_write(rt2); }
          else { ctx.mark_q(rt); ctx.mark_q(rt2); }
        } else if (is_load) {
          const int fw = (bits == 32u) ? 1 : (bits == 64u ? 2 : 0);
          ctx.mark_fp_write(rt, fw); ctx.mark_fp_write(rt2, fw);
          if (bits == 32u) ctx.fp_single_mask |= (1u << rt) | (1u << rt2);
          else if (bits == 64u) ctx.fp_double_mask |= (1u << rt) | (1u << rt2);
        } else {
          const int fw = (bits == 32u) ? 1 : (bits == 64u ? 2 : 0);
          ctx.mark_fp_read(rt, fw); ctx.mark_fp_read(rt2, fw);
          if (rt == 0u || rt2 == 0u) ctx.d0_stored_since_write = true;
          if (bits == 32u) ctx.fp_single_mask |= (1u << rt) | (1u << rt2);
          else if (bits == 64u) ctx.fp_double_mask |= (1u << rt) | (1u << rt2);
        }
      } else {
        if (is_load) { const bool ldp64 = (opc >= 2u || is_ldpsw); ctx.mark_gpr_write(rt, ldp64); ctx.mark_gpr_write(rt2, ldp64); }
        else { const bool stp64 = (opc >= 2u); ctx.mark_gpr_read(rt, stp64); ctx.mark_gpr_read(rt2, stp64); }
      }
      if (rn == 31u) {
        const bool has_canon = (ctx.sp_promo && ctx.sp_promo->insn_sp_off &&
                                ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited);
        if ((mode == 1u || mode == 3u) && !has_canon) {
          ctx.clear_adrp_slots();
        } else {
          const int64_t sp_base = has_canon
              ? (ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] + ((mode == 3u) ? disp : 0LL))
              : 0LL;
          const int64_t eff0 = (mode == 0u || mode == 2u) ? disp : 0LL;
          const int64_t eff1 = eff0 + static_cast<int64_t>(scale);
          const int64_t off0 = sp_base + eff0;
          const int64_t off1 = sp_base + eff1;
          if (!is_load) {
            if (!is_fp && bits == 64u && rt < 31u && ctx.adrp_valid[rt]) ctx.set_adrp_slot(off0, ctx.adrp_page[rt]);
            else ctx.invalidate_adrp_slot_range(off0, static_cast<int64_t>(bits >> 3u));
            if (!is_fp && bits == 64u && rt2 < 31u && ctx.adrp_valid[rt2]) ctx.set_adrp_slot(off1, ctx.adrp_page[rt2]);
            else ctx.invalidate_adrp_slot_range(off1, static_cast<int64_t>(bits >> 3u));
          } else if (!is_fp && bits == 64u) {
            uint64_t pg = 0ULL;
            if (rt < 31u && ctx.lookup_adrp_slot(off0, &pg)) { ctx.adrp_valid[rt] = true; ctx.adrp_page[rt] = pg; }
            if (rt2 < 31u && ctx.lookup_adrp_slot(off1, &pg)) { ctx.adrp_valid[rt2] = true; ctx.adrp_page[rt2] = pg; }
          }
        }
      }
    } else if (tb) {
      const bool omit_sp_wb = (rn == 31u && ctx.sp_promo && ctx.sp_promo->all_sp_promoted);
      if (mode == 3u && disp != 0 && !omit_sp_wb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(" = ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(disp > 0 ? " + " : " - ");
        tb->put_imm(disp > 0 ? static_cast<uint64_t>(disp) : static_cast<uint64_t>(-disp));
        tb->put_str(";\n");
      }
      const int64_t eff0 = (mode == 0u || mode == 2u) ? disp : 0;
      const int64_t eff1 = eff0 + static_cast<int64_t>(scale);
      if (ctx.sp_promo && ctx.sp_promo->alloca_split_active && rn == 31u && !is_fp && bits == 64u &&
          ((rt == 29u && rt2 == 30u) || (rt == 30u && rt2 == 29u))) {
        return;
      }
      const bool is_x29_alloca = (rn == 29u && mode == 2u && ctx.sp_promo && ctx.sp_promo->active &&
                                  (ctx.sp_promo->alloca_split_active || ctx.sp_promo->x29_fixed_valid));
      const bool has_sp_off = is_x29_alloca || (rn == 31u && ctx.sp_promo && ctx.sp_promo->active &&
                               ctx.sp_promo->insn_sp_off &&
                               ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited);
      const int64_t sp_base = is_x29_alloca
          ? ctx.sp_promo->x29_canon_off
          : (has_sp_off ? (ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] + ((mode == 3u) ? disp : 0LL)) : 0LL);
      auto emit_one = [&](uint32_t reg, int64_t off) {
        if (!is_fp && is_load && reg == 31u) return;
        const bool raw_q_sub = is_fp && (bits == 32u || bits == 64u) && ((ctx.q_used & (1u << reg)) != 0u);
        const SpSlot* slot = (has_sp_off && !raw_q_sub && (bits <= 64u || (is_fp && bits == 128u)))
            ? ctx.sp_promo->find_promoted(sp_base + off, static_cast<uint8_t>(bits >> 3u), is_fp)
            : nullptr;
        if (slot && slot->is_callee_save_spill) return;
        rec();
        tb->put_str("    ");
        if (is_load) {
          if (is_fp) {
            if (bits == 128u || raw_q_sub) tb->put_reg_q(reg);
            else tb->put_reg_d(reg);
          } else {
            tb->put_reg_x(reg);
          }
          if (slot) {
            if (is_ldpsw) tb->put_str(" = (int64_t)(int32_t)");
            else if (is_fp && bits == 32u) tb->put_str(" = (double)");
            else tb->put_str(" = ");
            emit_local_sp_name(*tb, slot->slot_id);
            tb->put_str(";\n");
          } else {
            tb->put_str(raw_q_sub ? " = (uint128)(" : (is_ldpsw ? " = (int64_t)" : " = "));
            emit_mem_deref(*tb, bits, raw_q_sub ? false : is_ldpsw, raw_q_sub ? false : is_fp, rn, off);
            tb->put_str(raw_q_sub ? ");\n" : ";\n");
          }
          if (is_fp) {
            if (bits == 128u || raw_q_sub) emit_sync_q_to_d(tb, ctx, reg, bits == 64u);
            else emit_sync_d_to_q(tb, ctx, reg, bits == 64u);
          }
        } else {
          if (slot) {
            emit_local_sp_name(*tb, slot->slot_id);
          } else {
            emit_mem_deref(*tb, bits, false, raw_q_sub ? false : is_fp, rn, off);
          }
          tb->put_str(" = ");
          if (is_fp) {
            if (bits == 128u) tb->put_reg_q(reg);
            else if (raw_q_sub) {
              tb->put_str(bits == 32u ? "(uint32_t)" : "(uint64_t)");
              tb->put_reg_q(reg);
            } else if (bits == 32u) { tb->put_str("(float)"); tb->put_reg_d(reg); }
            else tb->put_reg_d(reg);
          } else {
            if (bits == 32u) tb->put_str("(uint32_t)");
            tb->put_reg_x(reg);
          }
          tb->put_str(";\n");
        }
      };
      if (is_load && !is_fp && rt == rn && rt2 != rn) {
        emit_one(rt2, eff1);
        emit_one(rt, eff0);
      } else {
        emit_one(rt, eff0);
        emit_one(rt2, eff1);
      }
      if (!is_fp && is_load) {
        if (rt < 31u) ctx.clear_adrp(rt);
        if (rt2 < 31u) ctx.clear_adrp(rt2);
      }
      if (rn == 31u) {
        const bool has_canon = (ctx.sp_promo && ctx.sp_promo->insn_sp_off &&
                                ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited);
        if ((mode == 1u || mode == 3u) && !has_canon) {
          ctx.clear_adrp_slots();
        } else {
          const int64_t off0 = (has_canon ? sp_base : 0LL) + eff0;
          const int64_t off1 = (has_canon ? sp_base : 0LL) + eff1;
          if (!is_load) {
            if (!is_fp && bits == 64u && rt < 31u && ctx.adrp_valid[rt]) ctx.set_adrp_slot(off0, ctx.adrp_page[rt]);
            else ctx.invalidate_adrp_slot_range(off0, static_cast<int64_t>(bits >> 3u));
            if (!is_fp && bits == 64u && rt2 < 31u && ctx.adrp_valid[rt2]) ctx.set_adrp_slot(off1, ctx.adrp_page[rt2]);
            else ctx.invalidate_adrp_slot_range(off1, static_cast<int64_t>(bits >> 3u));
          } else if (!is_fp && bits == 64u) {
            uint64_t pg = 0ULL;
            if (rt < 31u && ctx.lookup_adrp_slot(off0, &pg)) { ctx.adrp_valid[rt] = true; ctx.adrp_page[rt] = pg; }
            if (rt2 < 31u && ctx.lookup_adrp_slot(off1, &pg)) { ctx.adrp_valid[rt2] = true; ctx.adrp_page[rt2] = pg; }
          }
        }
      }
      if ((mode == 1u || mode == 3u) && rn < 31u) ctx.clear_adrp(rn);
      if (mode == 1u && disp != 0 && !omit_sp_wb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(" = ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(disp > 0 ? " + " : " - ");
        tb->put_imm(disp > 0 ? static_cast<uint64_t>(disp) : static_cast<uint64_t>(-disp));
        tb->put_str(";\n");
      }
    }
    return;
    }
  }

  // LDR / STR (unsigned offset, unscaled LDUR/STUR, pre/post-index, register offset)
  if ((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u || (w & 0x3B200C00u) == 0x38200800u) {
    const uint32_t size_f = (w >> 30u) & 3u;
    const bool is_fp = ((w >> 26u) & 1u) != 0u;
    const uint32_t opc = (w >> 22u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;

    const bool is_uoff = ((w & 0x3B000000u) == 0x39000000u);
    const bool is_regoff = (!is_uoff && (w & 0x3B200C00u) == 0x38200800u);
    const uint32_t idx_mode = (!is_uoff && !is_regoff) ? ((w >> 10u) & 3u) : 0u;  // 0=unscaled, 1=post, 2=unpriv, 3=pre

    bool is_load = false;
    bool is_signed = false;
    uint32_t bits = 64u;
    uint32_t scale = 8u;
    bool valid_ldst = !(is_regoff && ((w >> 14u) & 1u) == 0u);
    if (valid_ldst) {
      if (is_fp) {
        if (!is_uoff && !is_regoff && idx_mode == 2u) valid_ldst = false;  // no SIMD/FP unprivileged LDTR/STTR
        else if (size_f == 0u && (opc & 2u) != 0u) { bits = 128u; scale = 16u; is_load = (opc & 1u) != 0u; }
        else if (size_f == 0u && (opc & 2u) == 0u) { bits = 8u; scale = 1u; is_load = (opc & 1u) != 0u; }
        else if (size_f == 1u && (opc & 2u) == 0u) { bits = 16u; scale = 2u; is_load = (opc & 1u) != 0u; }
        else if (size_f == 2u && (opc & 2u) == 0u) { bits = 32u; scale = 4u; is_load = (opc & 1u) != 0u; }
        else if (size_f == 3u && (opc & 2u) == 0u) { bits = 64u; scale = 8u; is_load = (opc & 1u) != 0u; }
        else valid_ldst = false;
      } else {
        if (size_f >= 2u && opc == 3u) {
          valid_ldst = false;  // ARMv8-A unallocated GPR Load/Store (size=2/3, V=0, opc=3)
        } else if (size_f == 3u && opc == 2u) {
          // PRFM (unsigned offset, unscaled PRFUM idx_mode==0, or register offset with bit14==1).
          // Pre-index (idx_mode==3), post-index (idx_mode==1), and unprivileged (idx_mode==2) are unallocated.
          if (is_uoff || is_regoff || idx_mode == 0u) return;
          valid_ldst = false;
        } else {
          is_load = (opc != 0u);
          is_signed = (opc >= 2u);
          bits = 8u << size_f;
          scale = 1u << size_f;
        }
      }
    }
    if (valid_ldst) {
    const int64_t disp = is_uoff
        ? static_cast<int64_t>(((w >> 10u) & 0xFFFu) * scale)
        : (is_regoff ? 0LL : sign_extend((w >> 12u) & 0x1FFu, 9u));
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rm_opt = is_regoff ? ((w >> 13u) & 7u) : 3u;
    const bool rm_scaled = is_regoff && (((w >> 12u) & 1u) != 0u);

    // ADRP + LDR/STR global access
    if (is_uoff && rn < 31u && ctx.adrp_valid[rn]) {
      const uint64_t gaddr = ctx.adrp_page[rn] + static_cast<uint64_t>(disp);
      if (!emit) {
        if (rn == 0u) ctx.x0_read_since_write = true;
        ctx.add_global(gaddr, is_fp && bits == 128u);
        if (is_fp) {
          if (bits == 128u) { if (is_load) ctx.mark_q_write(rt); else ctx.mark_q(rt); ctx.uses_uintptr = true; }
          else if (bits == 8u || bits == 16u) {
            if (is_load) ctx.mark_q_write(rt); else ctx.mark_q(rt);
            if (bits == 8u) ctx.uses_uint8 = true;
            else ctx.uses_uint16 = true;
          } else if (is_load) {
            ctx.mark_fp_write(rt, (bits == 32u) ? 1 : (bits == 64u ? 2 : 0));
            ctx.uses_fp_bitcast = true;
            ctx.uses_uint32 = true;
            ctx.uses_uint64_t = true;
            if (bits == 32u) ctx.fp_single_mask |= (1u << rt);
            else if (bits == 64u) ctx.fp_double_mask |= (1u << rt);
          } else {
            const int fw = (bits == 32u) ? 1 : (bits == 64u ? 2 : 0);
            ctx.mark_fp_read(rt, fw);
            if (bits == 32u) ctx.fp_single_mask |= (1u << rt);
            else if (bits == 64u) ctx.fp_double_mask |= (1u << rt);
            ctx.uses_fp_bitcast = true;
            ctx.uses_uint32 = true;
            ctx.uses_uint64_t = true;
          }
        } else {
          if (is_load) {
            ctx.mark_gpr_write(rt, (size_f == 3u) || (opc == 2u));
            if (bits < 64u) {
              mark_mem_types(ctx, bits, is_signed, false);
              if (is_signed) {
                if (opc == 2u) ctx.uses_int64_t = true;
                else { ctx.uses_int32 = true; ctx.uses_uint32 = true; }
              }
            }
          } else ctx.mark_gpr_read(rt, size_f == 3u);
        }
      } else if (tb) {
        rec();
        tb->put_str("    ");
        if (is_load) {
          if (!is_fp && rt == 31u) {
            tb->put_str("(void)global_");
            tb->put_u64_hex(gaddr, true);
            tb->put_str(";\n");
          } else {
            if (is_fp && (bits == 8u || bits == 16u)) {
              tb->put_reg_q(rt);
              tb->put_str(bits == 8u ? " = (uint128)(uint8_t)global_" : " = (uint128)(uint16_t)global_");
              tb->put_u64_hex(gaddr, true);
              tb->put_str(";\n");
              emit_sync_q_to_d(tb, ctx, rt, false);
            } else if (is_fp && bits != 128u) {
              tb->put_reg_d(rt);
              if (bits == 32u) {
                tb->put_str(" = (double)__hex_u32_to_f32((uint32_t)global_");
                tb->put_u64_hex(gaddr, true);
                tb->put_str(");\n");
              } else {
                tb->put_str(" = __hex_u64_to_f64(global_");
                tb->put_u64_hex(gaddr, true);
                tb->put_str(");\n");
              }
              emit_sync_d_to_q(tb, ctx, rt, bits == 64u);
            } else if (is_fp) {
              tb->put_reg_q(rt);
              tb->put_str(" = *(uint128 *)((&global_");
              tb->put_u64_hex(gaddr, true);
              tb->put_str("));\n");
              emit_sync_q_to_d(tb, ctx, rt);
            } else {
              tb->put_reg_x(rt);
              tb->put_str(" = ");
              if (bits == 8u) {
                tb->put_str(is_signed ? ((opc == 2u) ? "(uint64)(int64_t)(int8_t)" : "(uint32_t)(int32_t)(int8_t)") : "(uint8_t)");
              } else if (bits == 16u) {
                tb->put_str(is_signed ? ((opc == 2u) ? "(uint64)(int64_t)(int16_t)" : "(uint32_t)(int32_t)(int16_t)") : "(uint16_t)");
              } else if (bits == 32u) {
                tb->put_str(is_signed ? "(uint64)(int64_t)(int32_t)" : "(uint32_t)");
              }
              tb->put_str("global_");
              tb->put_u64_hex(gaddr, true);
              tb->put_str(";\n");
            }
            if (!is_fp && rt < 31u) ctx.clear_adrp(rt);
          }
        } else {
          if (is_fp && bits == 128u) {
            tb->put_str("*(uint128 *)((&global_");
            tb->put_u64_hex(gaddr, true);
            tb->put_str(")) = ");
            tb->put_reg_q(rt);
            tb->put_str(";\n");
          } else if (is_fp && (bits == 8u || bits == 16u)) {
            tb->put_str("global_");
            tb->put_u64_hex(gaddr, true);
            tb->put_str(bits == 8u ? " = (uint8_t)" : " = (uint16_t)");
            tb->put_reg_q(rt);
            tb->put_str(";\n");
          } else if (is_fp) {
            tb->put_str("global_");
            tb->put_u64_hex(gaddr, true);
            if (bits == 32u) {
              const bool rt_is_f32 = (ctx.fp_reg_is_f32 & (1u << rt)) != 0u;
              tb->put_str(rt_is_f32 ? " = (uint64)__hex_f32_to_u32((float)" : " = (uint64)(uint32_t)__hex_f64_to_u64(");
              tb->put_reg_d(rt);
              tb->put_str(");\n");
            } else {
              tb->put_str(" = __hex_f64_to_u64(");
              tb->put_reg_d(rt);
              tb->put_str(");\n");
            }
          } else {
            tb->put_str("global_");
            tb->put_u64_hex(gaddr, true);
            tb->put_str(" = ");
            tb->put_reg_x(rt);
            tb->put_str(";\n");
          }
        }
      }
      return;
    }

    const bool is_fp_bh = is_fp && (bits == 8u || bits == 16u);
    if (!emit) {
      mark_mem_types(ctx, bits, is_signed, is_fp_bh ? false : is_fp);
      if (is_signed && !is_fp) {
        if (opc == 2u) ctx.uses_int64_t = true;
        else { ctx.uses_int32 = true; ctx.uses_uint32 = true; }
      }
      if (rn == 31u) ctx.uses_sp = true;
      else {
        ctx.mark_gpr_read(rn);
        if (idx_mode == 1u || idx_mode == 3u) ctx.mark_gpr_write(rn);
      }
      if (is_regoff) {
        ctx.mark_gpr_read(rm, rm_opt != 2u && rm_opt != 6u);
        if (rm_opt == 2u) {
          ctx.mark_gpr_unsigned32(rm);
          ctx.uses_uint32 = true;
          ctx.uses_uint64_t = true;
        } else if (rm_opt == 6u) {
          ctx.mark_gpr_signed32(rm);
          ctx.uses_int32 = true;
          ctx.uses_int64_t = true;
          ctx.uses_uint64_t = true;
        }
      }
      if (is_fp) {
        if (bits == 128u || is_fp_bh) { if (is_load) ctx.mark_q_write(rt); else ctx.mark_q(rt); }
        else if (is_load) {
          ctx.mark_fp_write(rt, (bits == 32u) ? 1 : (bits == 64u ? 2 : 0));
          if (bits == 32u) ctx.fp_single_mask |= (1u << rt);
          else if (bits == 64u) ctx.fp_double_mask |= (1u << rt);
        } else {
          const int fw = (bits == 32u) ? 1 : (bits == 64u ? 2 : 0);
          ctx.mark_fp_read(rt, fw);
          if (rt == 0u) ctx.d0_stored_since_write = true;
          if (bits == 32u) ctx.fp_single_mask |= (1u << rt);
          else if (bits == 64u) ctx.fp_double_mask |= (1u << rt);
        }
      } else {
        if (is_load) ctx.mark_gpr_write(rt, (((w >> 30u) & 3u) == 3u) || (((w >> 22u) & 3u) == 2u));
        else ctx.mark_gpr_read(rt, ((w >> 30u) & 3u) == 3u);
      }
      if (rn == 31u && !is_regoff) {
        const bool has_canon = (ctx.sp_promo && ctx.sp_promo->insn_sp_off &&
                                ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited);
        if ((idx_mode == 1u || idx_mode == 3u) && !has_canon) {
          ctx.clear_adrp_slots();
        } else {
          const int64_t sp_base = has_canon
              ? (ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] + ((idx_mode == 3u) ? disp : 0LL))
              : 0LL;
          const int64_t eff = (idx_mode == 1u || idx_mode == 3u) ? 0LL : disp;
          const int64_t slot_off = sp_base + eff;
          if (!is_load) {
            if (!is_fp && bits == 64u && rt < 31u && ctx.adrp_valid[rt]) ctx.set_adrp_slot(slot_off, ctx.adrp_page[rt]);
            else ctx.invalidate_adrp_slot_range(slot_off, static_cast<int64_t>(bits >> 3u));
          } else if (!is_fp && bits == 64u && rt < 31u) {
            uint64_t pg = 0ULL;
            if (ctx.lookup_adrp_slot(slot_off, &pg)) { ctx.adrp_valid[rt] = true; ctx.adrp_page[rt] = pg; }
          }
        }
      }
    } else if (tb) {
      const bool omit_sp_wb = (rn == 31u && ctx.sp_promo && ctx.sp_promo->all_sp_promoted);
      if (idx_mode == 3u && disp != 0 && !omit_sp_wb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(" = ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(disp > 0 ? " + " : " - ");
        tb->put_imm(disp > 0 ? static_cast<uint64_t>(disp) : static_cast<uint64_t>(-disp));
        tb->put_str(";\n");
      }
      const bool raw_q_sub = is_fp_bh || (is_fp && (bits == 32u || bits == 64u) && ((ctx.q_used & (1u << rt)) != 0u));
      const SpSlot* sp_slot = nullptr;
      if (!is_regoff && !raw_q_sub && (bits <= 64u || (is_fp && bits == 128u)) && ctx.sp_promo && ctx.sp_promo->active &&
          ((rn == 31u && ctx.sp_promo->insn_sp_off && ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited) ||
           (rn == 29u && (ctx.sp_promo->alloca_split_active || ctx.sp_promo->x29_fixed_valid) && (is_uoff || idx_mode == 0u)))) {
        const int64_t sp_base = (rn == 29u)
            ? ctx.sp_promo->x29_canon_off
            : (ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] + ((idx_mode == 3u) ? disp : 0LL));
        const int64_t eff_disp = (rn == 29u) ? disp : ((idx_mode == 1u || idx_mode == 3u) ? 0LL : disp);
        sp_slot = ctx.sp_promo->find_promoted(sp_base + eff_disp, static_cast<uint8_t>(bits >> 3u), is_fp);
      }
      if (sp_slot && sp_slot->is_callee_save_spill) {
        // Pure callee-saved prologue save / epilogue restore: omit dead spill.
      } else if (!is_fp && is_load && rt == 31u) {
        // Discard load to XZR.
      } else {
        rec();
        tb->put_str("    ");
        if (is_load) {
          if (is_fp) {
            if (bits == 128u || raw_q_sub) tb->put_reg_q(rt);
            else tb->put_reg_d(rt);
          } else {
            tb->put_reg_x(rt);
          }
          if (sp_slot) {
            tb->put_str(" = ");
            if (is_fp) {
              if (bits == 32u) tb->put_str("(double)");
            } else if (is_signed) {
              if (bits == 8u) tb->put_str((opc == 2u) ? "(uint64)(int64_t)(int8_t)" : "(uint32_t)(int32_t)(int8_t)");
              else if (bits == 16u) tb->put_str((opc == 2u) ? "(uint64)(int64_t)(int16_t)" : "(uint32_t)(int32_t)(int16_t)");
              else if (bits == 32u) tb->put_str("(uint64)(int64_t)(int32_t)");
            }
            emit_local_sp_name(*tb, sp_slot->slot_id);
            tb->put_str(";\n");
          } else {
            const bool narrow_s32 = (!is_fp && is_signed && opc == 3u);
            tb->put_str(raw_q_sub ? " = (uint128)(" : (narrow_s32 ? " = (uint32_t)(int32_t)" : " = "));
            if (is_regoff) {
              emit_mem_load_type(*tb, bits, raw_q_sub ? false : is_signed, raw_q_sub ? false : is_fp);
              if (rn == 31u || rn == 29u) {
                tb->put_str("(uintptr_t)(");
                tb->put_reg_x_or_sp(rn);
                tb->put_str(") + ");
              } else {
                tb->put_reg_x_or_sp(rn);
                tb->put_str(" + ");
              }
              auto emit_rm_idx = [&]() {
                if (rm_opt == 2u) { tb->put_str("(uint64_t)(uint32_t)"); tb->put_reg_x(rm); }
                else if (rm_opt == 6u) { tb->put_str("(uint64_t)(int64_t)(int32_t)"); tb->put_reg_x(rm); }
                else { tb->put_reg_x(rm); }
              };
              if (rm_scaled && scale > 1u) {
                tb->put_char('(');
                emit_rm_idx();
                tb->put_str(" * ");
                tb->put_u64_dec(scale);
                tb->put_char(')');
              } else {
                emit_rm_idx();
              }
              tb->put_str(raw_q_sub ? "));\n" : ");\n");
            } else {
              emit_mem_deref(*tb, bits, raw_q_sub ? false : is_signed, raw_q_sub ? false : is_fp, rn,
                             (idx_mode == 1u || idx_mode == 3u) ? 0LL : disp);
              tb->put_str(raw_q_sub ? ");\n" : ";\n");
            }
          }
          if (is_fp) {
            if (bits == 128u || raw_q_sub) emit_sync_q_to_d(tb, ctx, rt, bits == 64u);
            else emit_sync_d_to_q(tb, ctx, rt, bits == 64u);
          } else if (rt < 31u) {
            ctx.clear_adrp(rt);
            if (rn == 31u && !is_regoff && bits == 64u) {
              const bool has_canon = (ctx.sp_promo && ctx.sp_promo->insn_sp_off &&
                                      ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited);
              if (!((idx_mode == 1u || idx_mode == 3u) && !has_canon)) {
                const int64_t sp_base = has_canon
                    ? (ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] + ((idx_mode == 3u) ? disp : 0LL))
                    : 0LL;
                const int64_t eff = (idx_mode == 1u || idx_mode == 3u) ? 0LL : disp;
                uint64_t pg = 0ULL;
                if (ctx.lookup_adrp_slot(sp_base + eff, &pg)) {
                  ctx.adrp_valid[rt] = true;
                  ctx.adrp_page[rt] = pg;
                }
              }
            }
          }
        } else {
          if (sp_slot) {
            emit_local_sp_name(*tb, sp_slot->slot_id);
            tb->put_str(" = ");
          } else if (is_regoff) {
            emit_mem_load_type(*tb, bits, false, raw_q_sub ? false : is_fp);
            if (rn == 31u || rn == 29u) {
              tb->put_str("(uintptr_t)(");
              tb->put_reg_x_or_sp(rn);
              tb->put_str(") + ");
            } else {
              tb->put_reg_x_or_sp(rn);
              tb->put_str(" + ");
            }
            auto emit_rm_idx = [&]() {
              if (rm_opt == 2u) { tb->put_str("(uint64_t)(uint32_t)"); tb->put_reg_x(rm); }
              else if (rm_opt == 6u) { tb->put_str("(uint64_t)(int64_t)(int32_t)"); tb->put_reg_x(rm); }
              else { tb->put_reg_x(rm); }
            };
            if (rm_scaled && scale > 1u) {
              tb->put_char('(');
              emit_rm_idx();
              tb->put_str(" * ");
              tb->put_u64_dec(scale);
              tb->put_char(')');
            } else {
              emit_rm_idx();
            }
            tb->put_str(") = ");
          } else {
            emit_mem_deref(*tb, bits, false, raw_q_sub ? false : is_fp, rn,
                           (idx_mode == 1u || idx_mode == 3u) ? 0LL : disp);
            tb->put_str(" = ");
          }
          if (is_fp) {
            if (bits == 128u) tb->put_reg_q(rt);
            else if (raw_q_sub) {
              if (bits == 8u) tb->put_str("(uint8_t)");
              else if (bits == 16u) tb->put_str("(uint16_t)");
              else if (bits == 32u) tb->put_str("(uint32_t)");
              else tb->put_str("(uint64_t)");
              tb->put_reg_q(rt);
            } else {
              if (bits == 32u) tb->put_str("(float)");
              tb->put_reg_d(rt);
            }
          } else {
            if (bits == 8u) tb->put_str("(uint8_t)");
            else if (bits == 16u) tb->put_str("(uint16_t)");
            else if (bits == 32u) tb->put_str("(uint32_t)");
            tb->put_reg_x(rt);
          }
          tb->put_str(";\n");
          if (rn == 31u && !is_regoff) {
            const bool has_canon = (ctx.sp_promo && ctx.sp_promo->insn_sp_off &&
                                    ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] != SpPromoState::kUnvisited);
            if ((idx_mode == 1u || idx_mode == 3u) && !has_canon) {
              ctx.clear_adrp_slots();
            } else {
              const int64_t sp_base = has_canon
                  ? (ctx.sp_promo->insn_sp_off[ctx.cur_insn_idx] + ((idx_mode == 3u) ? disp : 0LL))
                  : 0LL;
              const int64_t eff = (idx_mode == 1u || idx_mode == 3u) ? 0LL : disp;
              const int64_t slot_off = sp_base + eff;
              if (!is_fp && bits == 64u && rt < 31u && ctx.adrp_valid[rt]) {
                ctx.set_adrp_slot(slot_off, ctx.adrp_page[rt]);
              } else {
                ctx.invalidate_adrp_slot_range(slot_off, static_cast<int64_t>(bits >> 3u));
              }
            }
          }
        }
      }
      if ((idx_mode == 1u || idx_mode == 3u) && rn < 31u) ctx.clear_adrp(rn);
      if (idx_mode == 1u && disp != 0 && !omit_sp_wb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(" = ");
        tb->put_reg_x_or_sp(rn);
        tb->put_str(disp > 0 ? " + " : " - ");
        tb->put_imm(disp > 0 ? static_cast<uint64_t>(disp) : static_cast<uint64_t>(-disp));
        tb->put_str(";\n");
      }
    }
    return;
    }
  }

  // LDAPR* (no offset): size | 111000 | 10 | 1 | 00000 | 110000 | Rn | Rt
  if ((w & 0x3FFFFC00u) == 0x38A0C000u) {
    const uint32_t size_f = (w >> 30u) & 3u;
    const uint32_t bits = 8u << size_f;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;
    if (!emit) {
      mark_mem_types(ctx, bits, false, false);
      if (rn == 31u) ctx.uses_sp = true;
      else ctx.mark_gpr_read(rn);
      if (rt < 31u) ctx.mark_gpr_write(rt, size_f == 3u);
    } else if (tb && rt < 31u) {
      rec();
      tb->put_str("    ");
      tb->put_reg_x(rt);
      tb->put_str(" = ");
      emit_mem_deref(*tb, bits, false, false, rn, 0LL);
      tb->put_str(";\n");
      ctx.clear_adrp(rt);
    }
    return;
  }

  // LDAPUR* / STLUR* (unscaled imm9): size | 011001 | opc | 0 | imm9 | 00 | Rn | Rt
  if ((w & 0x3F200C00u) == 0x19000000u) {
    const uint32_t size_f = (w >> 30u) & 3u;
    const uint32_t opc = (w >> 22u) & 3u;
    if (!(size_f == 3u && opc >= 2u)) {
      const uint32_t bits = 8u << size_f;
      const bool is_load = (opc != 0u);
      const bool is_signed = (opc >= 2u);
      const bool dst64 = (size_f == 3u) || (opc == 2u);
      const int64_t disp = sign_extend((w >> 12u) & 0x1FFu, 9u);
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rt = w & 31u;
      if (!emit) {
        mark_mem_types(ctx, bits, is_signed, false);
        if (rn == 31u) ctx.uses_sp = true;
        else ctx.mark_gpr_read(rn);
        if (is_load) {
          if (rt < 31u) ctx.mark_gpr_write(rt, dst64);
        } else {
          ctx.mark_gpr_read(rt);
        }
      } else if (tb) {
        if (is_load) {
          if (rt < 31u) {
            rec();
            tb->put_str("    ");
            tb->put_reg_x(rt);
            tb->put_str(" = ");
            emit_mem_deref(*tb, bits, is_signed, false, rn, disp);
            tb->put_str(";\n");
            ctx.clear_adrp(rt);
          }
        } else {
          rec();
          tb->put_str("    ");
          emit_mem_deref(*tb, bits, false, false, rn, disp);
          tb->put_str(" = ");
          if (bits == 8u) tb->put_str("(uint8_t)");
          else if (bits == 16u) tb->put_str("(uint16_t)");
          else if (bits == 32u) tb->put_str("(uint32_t)");
          tb->put_reg_x(rt);
          tb->put_str(";\n");
        }
      }
      return;
    }
  }

  // Load/Store Exclusive & Acquire/Release: LDXR / STXR / LDAXR / STLXR / LDAR / STLR
  // Exclude ARMv8.1 CAS/CASA/CASL/CASAL (bit 23 == 1 && bit 21 == 1).
  if ((w & 0x3F000000u) == 0x08000000u && !(((w >> 23u) & 1u) != 0u && ((w >> 21u) & 1u) != 0u)) {
    const uint32_t size_f = (w >> 30u) & 3u;
    const bool is_load = ((w >> 22u) & 1u) != 0u;
    const bool is_ordered_only = ((w >> 23u) & 1u) != 0u;  // ldar/stlr
    const uint32_t rs = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;
    const uint32_t bits = 8u << size_f;

    // ADRP + STLR / LDAR global
    if (is_ordered_only && rn < 31u && ctx.adrp_valid[rn]) {
      const uint64_t gaddr = ctx.adrp_page[rn];
      if (!emit) {
        if (rn == 0u) ctx.x0_read_since_write = true;
        ctx.add_global(gaddr, false);
        if (is_load) ctx.mark_gpr_write(rt, (((w >> 30u) & 3u) == 3u) || (((w >> 22u) & 3u) == 2u));
        else ctx.mark_gpr_read(rt, ((w >> 30u) & 3u) == 3u);
      } else if (tb) {
        rec();
        tb->put_str("    ");
        if (is_load) {
          if (rt == 31u) {
            tb->put_str("(void)global_");
            tb->put_u64_hex(gaddr, true);
            tb->put_str(";\n");
          } else {
            tb->put_reg_x(rt);
            tb->put_str(" = global_");
            tb->put_u64_hex(gaddr, true);
            tb->put_str(";\n");
            ctx.clear_adrp(rt);
          }
        } else {
          tb->put_str("global_");
          tb->put_u64_hex(gaddr, true);
          tb->put_str(" = ");
          tb->put_reg_x(rt);
          tb->put_str(";\n");
        }
      }
      return;
    }

    if (!emit) {
      mark_mem_types(ctx, bits, false, false);
      if (rn == 31u) ctx.uses_sp = true;
      else ctx.mark_gpr_read(rn);
      if (is_load) {
        ctx.mark_gpr_write(rt, bits == 64u);
      } else {
        ctx.mark_gpr_read(rt, bits == 64u);
        if (!is_ordered_only && rs < 31u) ctx.mark_gpr_write(rs, false);
      }
    } else if (tb) {
      if (is_load) {
        if (rt < 31u) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x(rt);
          tb->put_str(" = ");
          emit_mem_deref(*tb, bits, false, false, rn, 0LL);
          tb->put_str(";\n");
          ctx.clear_adrp(rt);
        }
      } else {
        rec();
        tb->put_str("    ");
        emit_mem_deref(*tb, bits, false, false, rn, 0LL);
        tb->put_str(" = ");
        if (bits == 8u) tb->put_str("(uint8_t)");
        else if (bits == 16u) tb->put_str("(uint16_t)");
        else if (bits == 32u) tb->put_str("(uint32_t)");
        tb->put_reg_x(rt);
        tb->put_str(";\n");
        if (!is_ordered_only && rs < 31u) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x(rs);
          tb->put_str(" = 0;\n");
          ctx.clear_adrp(rs);
        }
      }
    }
    return;
  }

  // FMOV (immediate): sf=0, 00 11110 ftype(2) 1 imm8(8) 100 00000 Rd(5)
  if ((w & 0xFF201FE0u) == 0x1E201000u) {
    const uint32_t ftype = (w >> 22u) & 3u;
    if (ftype != 2u) {
      const uint32_t imm8 = (w >> 13u) & 0xFFu;
      const uint32_t rd = w & 31u;
      if (!emit) {
        ctx.mark_fp_write(rd, (ftype == 0u || ftype == 3u) ? 1 : (ftype == 1u ? 2 : 0));
        if (ftype == 0u || ftype == 3u) ctx.fp_single_mask |= (1u << rd);
        else if (ftype == 1u) ctx.fp_double_mask |= (1u << rd);
      } else if (tb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_d(rd);
        tb->put_str(" = ");
        tb->put_fmov_imm8(imm8);
        tb->put_str(";\n");
        emit_sync_d_to_q(tb, ctx, rd, ftype == 1u);
      }
      return;
    }
  }

  // FP Data-Processing (1-source): FMOV / FABS / FNEG / FSQRT / FCVT / FRINT*
  if ((w & 0x5F207C00u) == 0x1E204000u) {
    const uint32_t ftype = (w >> 22u) & 3u;
    const uint32_t opcode = (w >> 15u) & 0x3Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      const int fw = ftype == 0u ? 1 : (ftype == 1u ? 2 : 0);
      const int dst_fw = (opcode == 4u) ? 1 : ((opcode == 5u) ? 2 : fw);
      ctx.mark_fp_read(rn, fw);
      ctx.mark_fp_write(rd, dst_fw);
      if (opcode == 3u || (opcode >= 8u && opcode <= 15u)) {
        ctx.uses_math = true;
      }
      if (opcode == 4u) {
        ctx.fp_single_mask |= (1u << rd);
      } else if (opcode == 5u) {
        ctx.fp_double_mask |= (1u << rd);
      } else {
        if (ftype == 0u) ctx.fp_single_mask |= (1u << rd);
        else if (ftype == 1u) ctx.fp_double_mask |= (1u << rd);
      }
    } else if (tb) {
      const bool is_plain_copy =
          (opcode != 1u && opcode != 2u && opcode != 3u && opcode != 4u &&
           opcode != 8u && opcode != 9u && opcode != 10u && opcode != 11u &&
           opcode != 12u && opcode != 14u && opcode != 15u);
      const bool dst_is_double_early = (opcode == 5u) || (opcode != 4u && ftype == 1u);
      if (is_plain_copy && rd == rn) {
        if ((ctx.q_used & (1u << rd)) != 0u) {
          rec();
          emit_sync_d_to_q(tb, ctx, rd, dst_is_double_early);
        }
        return;
      }
      rec();
      tb->put_str("    ");
      tb->put_reg_d(rd);
      tb->put_str(" = ");
      if (opcode == 2u) {
        tb->put_str("-");
        tb->put_reg_d(rn);
      } else if (opcode == 1u) {
        tb->put_str("(");
        tb->put_reg_d(rn);
        tb->put_str(" < 0.0 ? -");
        tb->put_reg_d(rn);
        tb->put_str(" : ");
        tb->put_reg_d(rn);
        tb->put_str(")");
      } else if (opcode == 3u) {
        tb->put_str("sqrt(");
        tb->put_reg_d(rn);
        tb->put_str(")");
      } else if (opcode == 9u) {
        tb->put_str("ceil(");
        tb->put_reg_d(rn);
        tb->put_str(")");
      } else if (opcode == 10u) {
        tb->put_str("floor(");
        tb->put_reg_d(rn);
        tb->put_str(")");
      } else if (opcode == 11u) {
        tb->put_str("trunc(");
        tb->put_reg_d(rn);
        tb->put_str(")");
      } else if (opcode == 8u || opcode == 14u || opcode == 15u) {
        tb->put_str("rint(");
        tb->put_reg_d(rn);
        tb->put_str(")");
      } else if (opcode == 12u) {
        tb->put_str("round(");
        tb->put_reg_d(rn);
        tb->put_str(")");
      } else if (opcode == 4u) {
        tb->put_str("(double)(float)");
        tb->put_reg_d(rn);
      } else {
        tb->put_reg_d(rn);
      }
      tb->put_str(";\n");
      const bool dst_is_double = (opcode == 5u) || (opcode != 4u && ftype == 1u);
      emit_sync_d_to_q(tb, ctx, rd, dst_is_double);
    }
    return;
  }

  // FP Data-Processing (2-source): FMUL / FDIV / FADD / FSUB / FMAX / FMIN / FMAXNM / FMINNM / FNMUL
  if ((w & 0x5F200C00u) == 0x1E200800u) {
    const uint32_t opcode = (w >> 12u) & 0xFu;
    if (opcode <= 8u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (!emit) {
        const uint32_t ftype = (w >> 22u) & 3u;
        const int fw = ftype == 0u ? 1 : (ftype == 1u ? 2 : 0);
        ctx.mark_fp_read(rn, fw);
        ctx.mark_fp_read(rm, fw);
        ctx.mark_fp_write(rd, fw);
        const uint32_t mask = (1u << rn) | (1u << rm) | (1u << rd);
        if (ftype == 0u) ctx.fp_single_mask |= mask;
        else if (ftype == 1u) ctx.fp_double_mask |= mask;
      } else if (tb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_d(rd);
        tb->put_str(" = ");
        if (opcode <= 3u) {
          const char* fop = (opcode == 0u) ? " * " : ((opcode == 1u) ? " / " : ((opcode == 2u) ? " + " : " - "));
          tb->put_reg_d(rn);
          tb->put_str(fop);
          tb->put_reg_d(rm);
        } else if (opcode == 4u || opcode == 6u) {
          tb->put_char('(');
          tb->put_reg_d(rn);
          tb->put_str(" > ");
          tb->put_reg_d(rm);
          tb->put_str(" ? ");
          tb->put_reg_d(rn);
          tb->put_str(" : ");
          tb->put_reg_d(rm);
          tb->put_char(')');
        } else if (opcode == 5u || opcode == 7u) {
          tb->put_char('(');
          tb->put_reg_d(rn);
          tb->put_str(" < ");
          tb->put_reg_d(rm);
          tb->put_str(" ? ");
          tb->put_reg_d(rn);
          tb->put_str(" : ");
          tb->put_reg_d(rm);
          tb->put_char(')');
        } else {
          tb->put_str("-(");
          tb->put_reg_d(rn);
          tb->put_str(" * ");
          tb->put_reg_d(rm);
          tb->put_char(')');
        }
        tb->put_str(";\n");
        emit_sync_d_to_q(tb, ctx, rd, ((w >> 22u) & 3u) == 1u);
      }
      return;
    }
  }

  // FCMP (reg or #0.0)
  if ((w & 0x5F203C00u) == 0x1E202000u) {
    const uint32_t ftype = (w >> 22u) & 3u;
    const bool is_zero = ((w >> 3u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    cmp = make_nzcv_cmp(false);
    if (!emit) {
      ctx.uses_nzcv = true;
      ctx.uses_uint32 = true;
      const int fw = ftype == 0u ? 1 : (ftype == 1u ? 2 : 0);
      ctx.mark_fp_read(rn, fw);
      if (rn == 0u || (!is_zero && rm == 0u)) ctx.d0_compared = true;
      if (ftype == 0u) ctx.fp_single_mask |= (1u << rn);
      else if (ftype == 1u) ctx.fp_double_mask |= (1u << rn);
      if (!is_zero) {
        ctx.mark_fp_read(rm, fw);
        if (ftype == 0u) ctx.fp_single_mask |= (1u << rm);
        else if (ftype == 1u) ctx.fp_double_mask |= (1u << rm);
      }
    } else if (tb) {
      rec();
      tb->put_str("    { double __fa = ");
      tb->put_reg_d(rn);
      tb->put_str(", __fb = ");
      if (is_zero) tb->put_str("0.0");
      else tb->put_reg_d(rm);
      tb->put_str("; __hex_nzcv = (__fa == __fb) ? 6u : ((__fa < __fb) ? 8u : ((__fa > __fb) ? 2u : 3u)); }\n");
    }
    return;
  }

  // Conversion between FP and Integer: FCVT* / SCVTF / UCVTF / FMOV (gpr<->fp)
  if ((w & 0x5F20FC00u) == 0x1E200000u) {
    const bool is64_int = ((w >> 31u) & 1u) != 0u;
    const uint32_t rmode = (w >> 19u) & 3u;
    const uint32_t opcode = (w >> 16u) & 7u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t ftype = (w >> 22u) & 3u;
    const bool to_int = (opcode == 0u || opcode == 1u || opcode == 4u || opcode == 5u);
    if (opcode == 6u) {
      // FMOV Wd/Xd, Sn/Dn or FMOV Xd, Vn.D[1] (ftype==2)
      if (!emit) {
        if (ftype == 2u) {
          ctx.mark_q(rn);
          if (rd < 31u) ctx.mark_gpr_write(rd, true);
          ctx.uses_uint64_t = true;
        } else {
          ctx.mark_fp_read(rn, ftype == 0u ? 1 : (ftype == 1u ? 2 : 0));
          if (rd < 31u) ctx.mark_gpr_write(rd, ftype == 1u);
          ctx.uses_fp_bitcast = true;
          ctx.uses_uint32 = true;
          ctx.uses_uint64_t = true;
          if (ftype == 0u) ctx.fp_single_mask |= (1u << rn);
          else if (ftype == 1u) ctx.fp_double_mask |= (1u << rn);
        }
      } else if (tb && rd < 31u) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rd);
        if (ftype == 2u) {
          tb->put_str(" = (uint64_t)(");
          tb->put_reg_q(rn);
          tb->put_str(" >> 64);\n");
        } else if ((ctx.q_used & (1u << rn)) != 0u) {
          tb->put_str(ftype == 0u ? " = (uint64)(uint32_t)" : " = (uint64_t)");
          tb->put_reg_q(rn);
          tb->put_str(";\n");
        } else if (ftype == 0u) {
          const bool rn_is_f32 = (ctx.fp_reg_is_f32 & (1u << rn)) != 0u;
          tb->put_str(rn_is_f32 ? " = (uint64)__hex_f32_to_u32((float)" : " = (uint64)(uint32_t)__hex_f64_to_u64(");
          tb->put_reg_d(rn);
          tb->put_str(");\n");
        } else {
          tb->put_str(" = __hex_f64_to_u64(");
          tb->put_reg_d(rn);
          tb->put_str(");\n");
        }
        ctx.clear_adrp(rd);
      }
    } else if (opcode == 7u) {
      // FMOV Sd/Dd, Wn/Xn or FMOV Vd.D[1], Xn (ftype==2)
      if (!emit) {
        ctx.mark_gpr_read(rn);
        if (ftype == 2u) {
          ctx.mark_q_write(rd);
          ctx.uses_uint64_t = true;
        } else {
          ctx.mark_fp_write(rd, ftype == 0u ? 1 : (ftype == 1u ? 2 : 0));
          ctx.uses_fp_bitcast = true;
          ctx.uses_uint32 = true;
          ctx.uses_uint64_t = true;
          if (ftype == 0u) ctx.fp_single_mask |= (1u << rd);
          else if (ftype == 1u) ctx.fp_double_mask |= (1u << rd);
        }
      } else if (tb) {
        rec();
        tb->put_str("    ");
        if (ftype == 2u) {
          tb->put_reg_q(rd);
          tb->put_str(" = (");
          tb->put_reg_q(rd);
          tb->put_str(" & (uint128)0xFFFFFFFFFFFFFFFFULL) | ((uint128)(uint64_t)");
          tb->put_reg_x(rn);
          tb->put_str(" << 64);\n");
        } else {
          tb->put_reg_d(rd);
          tb->put_str(ftype == 0u ? " = (double)__hex_u32_to_f32((uint32_t)" : " = __hex_u64_to_f64((uint64_t)");
          tb->put_reg_x(rn);
          tb->put_str(");\n");
          ctx.set_fp_is_f32(rd, ftype == 0u);
          if ((ctx.q_used & (1u << rd)) != 0u) {
            tb->put_str("    ");
            tb->put_reg_q(rd);
            tb->put_str(ftype == 0u ? " = (uint128)(uint32_t)" : " = (uint128)(uint64_t)");
            tb->put_reg_x(rn);
            tb->put_str(";\n");
          }
        }
      }
    } else if (to_int) {
      if (!emit) {
        const int fw = (ftype == 0u) ? 1 : (ftype == 1u ? 2 : 0);
        ctx.mark_fp_read(rn, fw);
        if (ftype == 0u) ctx.fp_single_mask |= (1u << rn);
        else if (ftype == 1u) ctx.fp_double_mask |= (1u << rn);
        if (rd < 31u) ctx.mark_gpr_write(rd, is64_int);
        ctx.uses_int64_t = true;
        ctx.uses_uint32 = true;
        if (rmode != 3u || opcode == 4u || opcode == 5u) ctx.uses_math = true;
      } else if (tb && rd < 31u) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rd);
        const bool is_unsigned_cvt = (opcode == 1u || opcode == 5u);
        if (is64_int) {
          tb->put_str(is_unsigned_cvt ? " = (uint64)" : " = (uint64)(int64_t)");
        } else {
          tb->put_str(is_unsigned_cvt ? " = (uint32_t)" : " = (uint32_t)(int64_t)");
        }
        if (rmode == 1u && opcode < 4u) {
          tb->put_str("ceil(");
          tb->put_reg_d(rn);
          tb->put_str(")");
        } else if (rmode == 2u && opcode < 4u) {
          tb->put_str("floor(");
          tb->put_reg_d(rn);
          tb->put_str(")");
        } else if (rmode == 0u && opcode < 4u) {
          tb->put_str("rint(");
          tb->put_reg_d(rn);
          tb->put_str(")");
        } else if (opcode == 4u || opcode == 5u) {
          tb->put_str("round(");
          tb->put_reg_d(rn);
          tb->put_str(")");
        } else {
          tb->put_reg_d(rn);
        }
        tb->put_str(";\n");
        ctx.clear_adrp(rd);
      }
    } else if (opcode == 2u || opcode == 3u) {
      if (!emit) {
        ctx.mark_gpr_read(rn);
        ctx.mark_fp_write(rd, ftype == 0u ? 1 : (ftype == 1u ? 2 : 0));
        if (opcode == 2u) { ctx.uses_int64_t = true; ctx.uses_int32 = true; }
        if (opcode == 3u) { ctx.uses_uint64_t = true; ctx.uses_uint32 = true; }
        if (ftype == 0u) ctx.fp_single_mask |= (1u << rd);
        else if (ftype == 1u) ctx.fp_double_mask |= (1u << rd);
      } else if (tb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_d(rd);
        if (opcode == 2u) {
          tb->put_str(is64_int ? " = (double)(int64_t)" : " = (double)(int32_t)");
        } else {
          tb->put_str(is64_int ? " = (double)(uint64_t)" : " = (double)(uint32_t)");
        }
        tb->put_reg_x(rn);
        tb->put_str(";\n");
        emit_sync_d_to_q(tb, ctx, rd, ftype == 1u);
      }
    } else {
      (void)rmode;
    }
    return;
  }

  // SMULL / UMULL / SMADDL / UMADDL / SMSUBL / UMSUBL (32x32->64)
  if ((w & 0xFFE00000u) == 0x9B200000u || (w & 0xFFE00000u) == 0x9BA00000u) {
    const bool is_unsigned = ((w >> 23u) & 1u) != 0u;
    const bool is_sub = ((w >> 15u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t ra = (w >> 10u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_gpr_read(rn);
      ctx.mark_gpr_read(rm);
      if (ra < 31u) ctx.mark_gpr_read(ra);
      if (rd < 31u) ctx.mark_gpr_write(rd);
      if (is_unsigned) { ctx.uses_uint64_t = true; ctx.uses_uint32 = true; }
      else { ctx.uses_int64_t = true; ctx.uses_int32 = true; }
    } else if (tb && rd < 31u) {
      rec();
      tb->put_str("    ");
      tb->put_reg_x(rd);
      tb->put_str(" = ");
      if (ra < 31u) {
        tb->put_reg_x(ra);
        tb->put_str(is_sub ? " - " : " + ");
      } else if (is_sub) {
        tb->put_str("-");
      }
      if (is_unsigned) {
        tb->put_str("((uint64_t)(uint32_t)");
        tb->put_reg_x(rn);
        tb->put_str(" * (uint64_t)(uint32_t)");
        tb->put_reg_x(rm);
        tb->put_str(")");
      } else {
        tb->put_str("(uint64)((int64_t)(int32_t)");
        tb->put_reg_x(rn);
        tb->put_str(" * (int64_t)(int32_t)");
        tb->put_reg_x(rm);
        tb->put_str(")");
      }
      tb->put_str(";\n");
      ctx.clear_adrp(rd);
    }
    return;
  }

  // CCMP / CCMN (register & immediate)
  if ((w & 0x3FE00410u) == 0x3A400000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;  // 1=CCMP, 0=CCMN
    const bool is_imm = ((w >> 11u) & 1u) != 0u;
    const uint32_t rm_or_imm = (w >> 16u) & 31u;
    const uint32_t cond = (w >> 12u) & 15u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t nzcv_imm = w & 15u;
    if (!emit) {
      ctx.uses_nzcv = true;
      ctx.uses_uint32 = true;
      ctx.uses_int32 = true;
      ctx.uses_uint64_t = true;
      ctx.uses_int64_t = true;
      ctx.mark_gpr_read(rn);
      if (!is_imm) ctx.mark_gpr_read(rm_or_imm);
    } else if (tb) {
      rec();
      tb->put_str("    if (");
      emit_cond_expr(*tb, cond, cmp, &ctx);
      tb->put_str(") { ");
      if (is64) {
        tb->put_str("uint64_t __ca = (uint64_t)");
        tb->put_reg_x(rn);
        tb->put_str(", __cb = (uint64_t)");
        if (is_imm) tb->put_u64_dec(rm_or_imm);
        else tb->put_reg_x(rm_or_imm);
        if (is_sub) {
          tb->put_str("; uint64_t __cr = __ca - __cb; __hex_nzcv = ((uint32_t)((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((uint32_t)((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u));");
        } else {
          tb->put_str("; uint64_t __cr = __ca + __cb; __hex_nzcv = ((uint32_t)((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__cr < __ca) ? 2u : 0u) | ((uint32_t)(((~(__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u));");
        }
      } else {
        tb->put_str("uint32_t __ca = (uint32_t)");
        tb->put_reg_x(rn);
        tb->put_str(", __cb = (uint32_t)");
        if (is_imm) tb->put_u64_dec(rm_or_imm);
        else tb->put_reg_x(rm_or_imm);
        if (is_sub) {
          tb->put_str("; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u);");
        } else {
          tb->put_str("; uint32_t __cr = __ca + __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__cr < __ca) ? 2u : 0u) | (((~(__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u);");
        }
      }
      tb->put_str(" } else { __hex_nzcv = ");
      tb->put_u64_dec(nzcv_imm);
      tb->put_str("u; }\n");
    }
    cmp = make_nzcv_cmp(!is64);
    return;
  }

  // AdvSIMD Modified Immediate: MOVI / MVNI / ORR(imm) / BIC(imm) / vector FMOV #imm
  if ((w & 0x9FF80C00u) == 0x0F000400u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t op = (w >> 29u) & 1u;
    const uint32_t cmode = (w >> 12u) & 15u;
    const uint32_t imm8 = (((w >> 16u) & 7u) << 5u) | ((w >> 5u) & 31u);
    const uint32_t rd = w & 31u;
    // Reject unallocated Q=0, op=1, cmode=0xF
    if (!(!is_128 && op == 1u && cmode == 0xFu)) {
      const bool is_orr_bic = ((cmode & 0x9u) == 0x1u) || ((cmode & 0xDu) == 0x9u);
      const bool is_scalar_d = (!is_128 && op == 1u && cmode == 0xEu);
      const uint64_t val64 = decode_advsimd_imm64(op, cmode, imm8);
      if (!emit) {
        if (is_scalar_d) {
          ctx.mark_fp_write(rd, 2);
          ctx.fp_double_mask |= (1u << rd);
          if (val64 != 0ULL) { ctx.uses_fp_bitcast = true; ctx.uses_uint64_t = true; }
        } else {
          ctx.mark_q(rd);
          ctx.mark_fp_written_raw(rd);
        }
      } else if (tb) {
        rec();
        tb->put_str("    ");
        if (is_scalar_d) {
          tb->put_reg_d(rd);
          if (val64 == 0ULL) {
            tb->put_str(" = 0.0;\n");
          } else {
            tb->put_str(" = __hex_u64_to_f64(0x");
            tb->put_u64_hex(val64, true);
            tb->put_str("ULL);\n");
          }
          emit_sync_d_to_q(tb, ctx, rd, true);
        } else if (is_orr_bic) {
          tb->put_reg_q(rd);
          tb->put_str(" = ");
          if (!is_128) tb->put_str("(");
          tb->put_reg_q(rd);
          tb->put_str(op == 0u ? " | " : " & ~");
          if (is_128) {
            tb->put_str("(((uint128)0x");
            tb->put_u64_hex(val64, true);
            tb->put_str("ULL << 64) | (uint128)0x");
            tb->put_u64_hex(val64, true);
            tb->put_str("ULL)");
          } else {
            tb->put_str("(uint128)0x");
            tb->put_u64_hex(val64, true);
            tb->put_str("ULL");
          }
          if (!is_128) tb->put_str(") & (uint128)0xFFFFFFFFFFFFFFFFULL");
          tb->put_str(";\n");
          emit_sync_q_to_d(tb, ctx, rd);
        } else {
          tb->put_reg_q(rd);
          if (val64 == 0ULL) {
            tb->put_str(" = 0;\n");
          } else if (is_128) {
            tb->put_str(" = ((uint128)0x");
            tb->put_u64_hex(val64, true);
            tb->put_str("ULL << 64) | (uint128)0x");
            tb->put_u64_hex(val64, true);
            tb->put_str("ULL;\n");
          } else {
            tb->put_str(" = (uint128)0x");
            tb->put_u64_hex(val64, true);
            tb->put_str("ULL;\n");
          }
          emit_sync_q_to_d(tb, ctx, rd);
        }
      }
      return;
    }
  }

  // Scalar FABD s/d (AdvSIMD scalar floating-point absolute difference)
  if ((w & 0xFFA0FC00u) == 0x7EA0D400u) {
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      const int fw = is_double ? 2 : 1;
      ctx.mark_fp_read(rn, fw);
      ctx.mark_fp_read(rm, fw);
      ctx.mark_fp_write(rd, fw);
      const uint32_t mask = (1u << rn) | (1u << rm) | (1u << rd);
      if (is_double) ctx.fp_double_mask |= mask;
      else ctx.fp_single_mask |= mask;
    } else if (tb) {
      rec();
      tb->put_str("    ");
      tb->put_reg_d(rd);
      tb->put_str(" = (");
      tb->put_reg_d(rn);
      tb->put_str(" >= ");
      tb->put_reg_d(rm);
      tb->put_str(") ? (");
      tb->put_reg_d(rn);
      tb->put_str(" - ");
      tb->put_reg_d(rm);
      tb->put_str(") : (");
      tb->put_reg_d(rm);
      tb->put_str(" - ");
      tb->put_reg_d(rn);
      tb->put_str(");\n");
      emit_sync_d_to_q(tb, ctx, rd, is_double);
    }
    return;
  }

  // FMADD / FMSUB / FNMADD / FNMSUB (scalar s/d)
  if ((w & 0xFF000000u) == 0x1F000000u) {
    const uint32_t ftype = (w >> 22u) & 3u;
    const bool o1 = ((w >> 21u) & 1u) != 0u;
    const bool o0 = ((w >> 15u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t ra = (w >> 10u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      const int fw = (ftype == 0u) ? 1 : (ftype == 1u ? 2 : 0);
      ctx.mark_fp_read(rn, fw);
      ctx.mark_fp_read(rm, fw);
      ctx.mark_fp_read(ra, fw);
      ctx.mark_fp_write(rd, fw);
      const uint32_t mask = (1u << rn) | (1u << rm) | (1u << ra) | (1u << rd);
      if (ftype == 0u) ctx.fp_single_mask |= mask;
      else if (ftype == 1u) ctx.fp_double_mask |= mask;
    } else if (tb) {
      rec();
      tb->put_str("    ");
      tb->put_reg_d(rd);
      tb->put_str(" = ");
      if (o1) tb->put_str("-(");
      tb->put_reg_d(ra);
      tb->put_str(o0 ? " - (" : " + (");
      tb->put_reg_d(rn);
      tb->put_str(" * ");
      tb->put_reg_d(rm);
      tb->put_str(o1 ? "))" : ")");
      tb->put_str(";\n");
      emit_sync_d_to_q(tb, ctx, rd, ftype == 1u);
    }
    return;
  }

  // Scalar AdvSIMD FCVTZS/FCVTZU s/d (0x5EA1B800/0x7EA1B800) and SCVTF/UCVTF s/d (0x5E21D800/0x7E21D800)
  if ((w & 0xDFBFFC00u) == 0x5EA1B800u || (w & 0xDFBFFC00u) == 0x5E21D800u) {
    const bool is_u = ((w >> 29u) & 1u) != 0u;
    const bool is_to_int = ((w >> 23u) & 1u) != 0u;
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      const int fw = is_double ? 2 : 1;
      ctx.mark_fp_read(rn, fw);
      ctx.mark_fp_write(rd, fw);
      ctx.uses_fp_bitcast = true;
      ctx.uses_int32 = true;
      ctx.uses_uint32 = true;
      ctx.uses_int64_t = true;
      ctx.uses_uint64_t = true;
      const uint32_t mask = (1u << rn) | (1u << rd);
      if (is_double) ctx.fp_double_mask |= mask;
      else ctx.fp_single_mask |= mask;
    } else if (tb) {
      rec();
      tb->put_str("    ");
      tb->put_reg_d(rd);
      if (is_to_int) {
        if (is_double) {
          tb->put_str(is_u ? " = __hex_u64_to_f64((uint64_t)" : " = __hex_u64_to_f64((uint64_t)(int64_t)");
          tb->put_reg_d(rn);
          tb->put_str(");\n");
        } else {
          tb->put_str(is_u ? " = (double)__hex_u32_to_f32((uint32_t)" : " = (double)__hex_u32_to_f32((uint32_t)(int32_t)");
          tb->put_reg_d(rn);
          tb->put_str(");\n");
        }
      } else {
        if (is_double) {
          tb->put_str(is_u ? " = (double)(uint64_t)__hex_f64_to_u64(" : " = (double)(int64_t)__hex_f64_to_u64(");
          tb->put_reg_d(rn);
          tb->put_str(");\n");
        } else {
          tb->put_str(is_u ? " = (double)(uint32_t)__hex_f32_to_u32((float)" : " = (double)(int32_t)__hex_f32_to_u32((float)");
          tb->put_reg_d(rn);
          tb->put_str(");\n");
        }
      }
      emit_sync_d_to_q(tb, ctx, rd, is_double);
    }
    return;
  }

  // ADC / ADCS / SBC / SBCS (Add/Subtract with Carry)
  if ((w & 0x1FE0FC00u) == 0x1A000000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const bool is_sub = ((w >> 30u) & 1u) != 0u;
    const bool sets_flags = ((w >> 29u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sets_flags) {
      cmp = make_nzcv_cmp(!is64);
    }
    if (!emit) {
      ctx.uses_nzcv = true;
      ctx.uses_uint32 = true;
      if (is64) ctx.uses_uint64_t = true;
      if (rn < 31u) ctx.mark_gpr_read(rn);
      if (rm < 31u) ctx.mark_gpr_read(rm);
      if (rd < 31u) ctx.mark_gpr_write(rd, is64);
    } else if (tb) {
      rec();
      const bool fused_cin = !sets_flags && cmp.valid && !cmp.is_nzcv_var;
      if (is64) {
        tb->put_str("    { uint64_t __ca = (uint64_t)");
        tb->put_reg_x(rn);
        tb->put_str(", __cb = (uint64_t)");
        tb->put_reg_x(rm);
        if (fused_cin) {
          tb->put_str(", __cin = (uint64_t)(");
          emit_cond_expr(*tb, 0x2u, cmp);
          tb->put_str("); uint64_t __cr = ");
        } else {
          tb->put_str(", __cin = (uint64_t)((__hex_nzcv >> 1u) & 1u); uint64_t __cr = ");
        }
        tb->put_str(is_sub ? "__ca - __cb - (1ULL - __cin);" : "__ca + __cb + __cin;");
        if (sets_flags) {
          if (is_sub) {
            tb->put_str(" __hex_nzcv = ((uint32_t)((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | (((__ca > __cb) || (__cin && __ca == __cb)) ? 2u : 0u) | ((uint32_t)((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u));");
          } else {
            tb->put_str(" __hex_nzcv = ((uint32_t)((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | (((__cr < __ca) || (__cin && __cr == __ca)) ? 2u : 0u) | ((uint32_t)(((~(__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u));");
          }
        }
      } else {
        tb->put_str("    { uint32_t __ca = (uint32_t)");
        tb->put_reg_x(rn);
        tb->put_str(", __cb = (uint32_t)");
        tb->put_reg_x(rm);
        if (fused_cin) {
          tb->put_str(", __cin = (uint32_t)(");
          emit_cond_expr(*tb, 0x2u, cmp);
          tb->put_str("); uint32_t __cr = ");
        } else {
          tb->put_str(", __cin = ((__hex_nzcv >> 1u) & 1u); uint32_t __cr = ");
        }
        tb->put_str(is_sub ? "__ca - __cb - (1u - __cin);" : "__ca + __cb + __cin;");
        if (sets_flags) {
          if (is_sub) {
            tb->put_str(" __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | (((__ca > __cb) || (__cin && __ca == __cb)) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u);");
          } else {
            tb->put_str(" __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | (((__cr < __ca) || (__cin && __cr == __ca)) ? 2u : 0u) | (((~(__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u);");
          }
        }
      }
      if (rd < 31u) {
        tb->put_char(' ');
        tb->put_reg_x(rd);
        tb->put_str(" = __cr;");
        ctx.clear_adrp(rd);
      }
      tb->put_str(" }\n");
    }
    return;
  }

  // REV64 / REV32 / REV16 (AdvSIMD reverse elements in 64/32/16-bit containers)
  if ((w & 0xBF3FFC00u) == 0x0E200800u ||
      (w & 0xBF3FFC00u) == 0x2E200800u ||
      (w & 0xBF3FFC00u) == 0x0E201800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_rev32 = ((w >> 29u) & 1u) != 0u;
    const bool is_rev16 = ((w >> 12u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t cbits = is_rev16 ? 16u : (is_rev32 ? 32u : 64u);
    const bool valid_sz = is_rev16 ? (sz == 0u) : (is_rev32 ? (sz <= 1u) : (sz <= 2u));
    if (valid_sz) {
      const uint32_t esize = 8u << sz;
      const uint32_t per_c = cbits / esize;
      const uint32_t containers = (is_128 ? 128u : 64u) / cbits;
      if (!emit) {
        if (!is_128 && !is_rev32 && !is_rev16 && sz == 2u) {
          ctx.mark_fp_read(rn);
          ctx.mark_fp_write(rd);
          ctx.uses_fp_bitcast = true;
          ctx.uses_uint64_t = true;
          ctx.uses_uint32 = true;
        } else {
          ctx.mark_q(rn);
          ctx.mark_q(rd);
          ctx.mark_fp_written_raw(rd);
          mark_neon_types(ctx, esize, false);
        }
      } else if (tb) {
        rec();
        if (!is_128 && !is_rev32 && !is_rev16 && sz == 2u) {
          tb->put_str("    { uint64_t __rv = __hex_f64_to_u64(");
          tb->put_reg_d(rn);
          tb->put_str("); ");
          tb->put_reg_d(rd);
          tb->put_str(" = __hex_u64_to_f64((__rv >> 32) | (__rv << 32)); }\n");
          emit_sync_d_to_q(tb, ctx, rd, true);
        } else {
          tb->put_str("    { uint128 __vr = 0; for (int __h = 0; __h < ");
          tb->put_u64_dec(containers);
          tb->put_str("; ++__h) for (int __k = 0; __k < ");
          tb->put_u64_dec(per_c);
          tb->put_str("; ++__k) { ");
          tb->put_str(neon_utype(esize));
          tb->put_str(" __a = (");
          tb->put_str(neon_utype(esize));
          tb->put_str(")(");
          tb->put_reg_q(rn);
          tb->put_str(" >> (__h * ");
          tb->put_u64_dec(cbits);
          tb->put_str(" + __k * ");
          tb->put_u64_dec(esize);
          tb->put_str(")); __vr |= (uint128)__a << (__h * ");
          tb->put_u64_dec(cbits);
          tb->put_str(" + (");
          tb->put_u64_dec(per_c - 1u);
          tb->put_str(" - __k) * ");
          tb->put_u64_dec(esize);
          tb->put_str("); } ");
          tb->put_reg_q(rd);
          tb->put_str(" = __vr; }\n");
          emit_sync_q_to_d(tb, ctx, rd);
        }
      }
      return;
    }
  }

  // Vector Bitwise Logical (64-bit Q=0 & 128-bit Q=1): AND, BIC, ORR/MOV, ORN, EOR, BSL, BIT, BIF
  if ((w & 0x9F20FC00u) == 0x0E201C00u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t u = (w >> 29u) & 1u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_q(rn);
      ctx.mark_q(rm);
      ctx.mark_q(rd);
      ctx.mark_fp_written_raw(rd);
    } else if (tb) {
      rec();
      tb->put_str("    ");
      tb->put_reg_q(rd);
      tb->put_str(" = ");
      if (!is_128) tb->put_str("(");
      if (u == 0u && sz == 2u && rn == rm) {
        tb->put_reg_q(rn);
      } else if (u == 0u && sz == 0u) {
        tb->put_reg_q(rn); tb->put_str(" & "); tb->put_reg_q(rm);
      } else if (u == 0u && sz == 1u) {
        tb->put_reg_q(rn); tb->put_str(" & ~"); tb->put_reg_q(rm);
      } else if (u == 0u && sz == 2u) {
        tb->put_reg_q(rn); tb->put_str(" | "); tb->put_reg_q(rm);
      } else if (u == 0u && sz == 3u) {
        tb->put_reg_q(rn); tb->put_str(" | ~"); tb->put_reg_q(rm);
      } else if (u == 1u && sz == 0u) {
        tb->put_reg_q(rn); tb->put_str(" ^ "); tb->put_reg_q(rm);
      } else if (u == 1u && sz == 1u) {
        tb->put_str("("); tb->put_reg_q(rn); tb->put_str(" & "); tb->put_reg_q(rd);
        tb->put_str(") | ("); tb->put_reg_q(rm); tb->put_str(" & ~"); tb->put_reg_q(rd); tb->put_str(")");
      } else if (u == 1u && sz == 2u) {
        tb->put_str("("); tb->put_reg_q(rn); tb->put_str(" & "); tb->put_reg_q(rm);
        tb->put_str(") | ("); tb->put_reg_q(rd); tb->put_str(" & ~"); tb->put_reg_q(rm); tb->put_str(")");
      } else {
        tb->put_str("("); tb->put_reg_q(rn); tb->put_str(" & ~"); tb->put_reg_q(rm);
        tb->put_str(") | ("); tb->put_reg_q(rd); tb->put_str(" & "); tb->put_reg_q(rm); tb->put_str(")");
      }
      if (!is_128) tb->put_str(") & (uint128)0xFFFFFFFFFFFFFFFFULL");
      tb->put_str(";\n");
      emit_sync_q_to_d(tb, ctx, rd);
    }
    return;
  }

  // Vector NOT / MVN (0x2E205800 / 0x6E205800)
  if ((w & 0xBFFFFC00u) == 0x2E205800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_q(rn);
      ctx.mark_q(rd);
      ctx.mark_fp_written_raw(rd);
    } else if (tb) {
      rec();
      tb->put_str("    ");
      tb->put_reg_q(rd);
      tb->put_str(is_128 ? " = ~" : " = (~");
      tb->put_reg_q(rn);
      tb->put_str(is_128 ? ";\n" : ") & (uint128)0xFFFFFFFFFFFFFFFFULL;\n");
      emit_sync_q_to_d(tb, ctx, rd);
    }
    return;
  }

  // Vector Integer ADD / SUB / MUL / MLA / MLS across all lane widths
  if ((w & 0x9F20FC00u) == 0x0E208400u || (w & 0xBF20FC00u) == 0x0E209C00u || (w & 0x9F20FC00u) == 0x0E209400u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t u = (w >> 29u) & 1u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t opc = (w >> 11u) & 31u;
    const uint32_t esize = 8u << sz;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    if (lanes > 0u && !(opc != 0x10u && sz == 3u)) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        if (opc == 0x12u) ctx.neon_helper_mask |= (u ? (1u << 4) : (1u << 3));
        else if (opc == 0x13u) ctx.neon_helper_mask |= (1u << 2);
        else ctx.neon_helper_mask |= (u ? (1u << 1) : (1u << 0));
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_q(rd);
        if (opc == 0x12u) {
          tb->put_str(u ? " = __hex_vmls(" : " = __hex_vmla(");
          tb->put_reg_q(rd); tb->put_str(", ");
          tb->put_reg_q(rn); tb->put_str(", ");
          tb->put_reg_q(rm); tb->put_str(", ");
        } else {
          tb->put_str(opc == 0x13u ? " = __hex_vmul(" : (u ? " = __hex_vsub(" : " = __hex_vadd("));
          tb->put_reg_q(rn); tb->put_str(", ");
          tb->put_reg_q(rm); tb->put_str(", ");
        }
        tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize); tb->put_str(");\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector Integer ABS (U=0) / NEG (U=1)
  if ((w & 0x9F3FFC00u) == 0x0E20B800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_neg = ((w >> 29u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t esize = 8u << sz;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    if (lanes > 0u) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (1u << 12);
        mark_neon_types(ctx, esize, true);
      } else if (tb) {
        rec();
        tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = __hex_vabsneg(");
        tb->put_reg_q(rn); tb->put_str(", "); tb->put_u64_dec(lanes); tb->put_str(", ");
        tb->put_u64_dec(esize); tb->put_str(is_neg ? ", 1);\n" : ", 0);\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector Integer Comparisons (reg): CMEQ, CMGT, CMGE, CMHI, CMHS
  if ((w & 0xBF20FC00u) == 0x2E208C00u || (w & 0x9F20F400u) == 0x0E203400u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t u = (w >> 29u) & 1u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const bool is_eq = ((w & 0xBF20FC00u) == 0x2E208C00u);
    const bool is_ge = ((w >> 11u) & 1u) != 0u;
    const bool is_signed = (!is_eq && u == 0u);
    const uint32_t esize = 8u << sz;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    if (lanes > 0u) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (1u << 13);
        mark_neon_types(ctx, esize, is_signed);
      } else if (tb) {
        rec();
        // mode: 0=eq, 1=sgt, 2=sge, 3=ugt, 4=uge, 5=tst, 6=slt0, 7=sle0
        const uint32_t cmode = is_eq ? 0u : (is_signed ? (is_ge ? 2u : 1u) : (is_ge ? 4u : 3u));
        tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = __hex_vcmp(");
        tb->put_reg_q(rn); tb->put_str(", "); tb->put_reg_q(rm); tb->put_str(", ");
        tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize);
        tb->put_str(", "); tb->put_u64_dec(cmode); tb->put_str(");\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector Integer SMAX / SMIN / UMAX / UMIN (.8b/.16b/.4h/.8h/.2s/.4s)
  if ((w & 0x9F20F400u) == 0x0E206400u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const bool is_min = ((w >> 11u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sz < 3u) {
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (1u << 14);
        mark_neon_types(ctx, esize, !is_unsigned);
      } else if (tb) {
        rec();
        tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = __hex_vminmax(");
        tb->put_reg_q(rn); tb->put_str(", "); tb->put_reg_q(rm); tb->put_str(", ");
        tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize);
        tb->put_str(is_unsigned ? ", 1, " : ", 0, ");
        tb->put_str(is_min ? "1);\n" : "0);\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector Integer CMTST (.8b/.16b/.4h/.8h/.2s/.4s/.2d): all-1s if (a & b) != 0 else 0
  if ((w & 0xBF20FC00u) == 0x0E208C00u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (is_128 || sz < 3u) {
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (1u << 13);
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = __hex_vcmp(");
        tb->put_reg_q(rn); tb->put_str(", "); tb->put_reg_q(rm); tb->put_str(", ");
        tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize);
        tb->put_str(", 5);\n");
        emit_sync_q_to_d(tb, ctx, rd, sz == 3u);
      }
      return;
    }
  }

  // Vector Integer Comparisons vs #0: CMGT, CMEQ, CMLT, CMGE, CMLE
  if ((w & 0x9F3FFC00u) == 0x0E208800u || (w & 0x9F3FFC00u) == 0x0E209800u || (w & 0xBF3FFC00u) == 0x0E20A800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t u = (w >> 29u) & 1u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t op5 = (w >> 12u) & 0x1Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t esize = 8u << sz;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    if (lanes > 0u) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (1u << 13);
        mark_neon_types(ctx, esize, true);
      } else if (tb) {
        rec();
        const uint32_t cmode = (op5 == 10u) ? 6u : ((op5 == 9u) ? (u ? 7u : 0u) : (u ? 2u : 1u));
        tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = __hex_vcmp(");
        tb->put_reg_q(rn); tb->put_str(", 0, ");
        tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize);
        tb->put_str(", "); tb->put_u64_dec(cmode); tb->put_str(");\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector Shift Immediate: SSHR, USHR, SHL
  if ((((w & 0x9F80FC00u) == 0x0F000400u) || ((w & 0xBF80FC00u) == 0x0F005400u)) && (((w >> 19u) & 0xFu) != 0u)) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_shl = ((w & 0xBF80FC00u) == 0x0F005400u);
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const uint32_t imm7 = (w >> 16u) & 0x7Fu;
    const uint32_t immh = imm7 >> 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    uint32_t esize = 8u;
    if ((immh & 8u) != 0u) esize = 64u;
    else if ((immh & 4u) != 0u) esize = 32u;
    else if ((immh & 2u) != 0u) esize = 16u;
    const uint32_t sh = is_shl ? (imm7 - esize) : (2u * esize - imm7);
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    if (lanes > 0u && (is_128 || esize < 64u)) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        if (is_shl) ctx.neon_helper_mask |= (1u << 5);
        else ctx.neon_helper_mask |= (is_unsigned ? (1u << 6) : (1u << 7));
        mark_neon_types(ctx, esize, !is_shl && !is_unsigned);
      } else if (tb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_q(rd);
        tb->put_str(is_shl ? " = __hex_vshl(" : (is_unsigned ? " = __hex_vshr_u(" : " = __hex_vshr_s("));
        tb->put_reg_q(rn); tb->put_str(", ");
        tb->put_u64_dec(sh); tb->put_str(", ");
        tb->put_u64_dec(lanes); tb->put_str(", ");
        tb->put_u64_dec(esize); tb->put_str(");\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector SRI (0x2F004400), SLI (0x2F005400), SSRA (0x0F001400)
  if ((((w & 0xBF80FC00u) == 0x2F004400u) ||
       ((w & 0xBF80FC00u) == 0x2F005400u) ||
       ((w & 0xBF80FC00u) == 0x0F001400u)) && (((w >> 19u) & 0xFu) != 0u)) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_sli = ((w & 0xBF80FC00u) == 0x2F005400u);
    const bool is_ssra = ((w & 0xBF80FC00u) == 0x0F001400u);
    const uint32_t imm7 = (w >> 16u) & 0x7Fu;
    const uint32_t immh = imm7 >> 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (is_128 || (immh & 8u) == 0u) {
      uint32_t esize = 8u;
      if ((immh & 8u) != 0u) esize = 64u;
      else if ((immh & 4u) != 0u) esize = 32u;
      else if ((immh & 2u) != 0u) esize = 16u;
      const uint32_t sh = is_sli ? (imm7 - esize) : (2u * esize - imm7);
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn);
        ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, is_ssra);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        const char* st = neon_stype(esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { ");
        tb->put_str(ut);
        tb->put_str(" __s = (");
        tb->put_str(ut);
        tb->put_str(")(");
        tb->put_reg_q(rn);
        tb->put_str(" >> (__k * ");
        tb->put_u64_dec(esize);
        tb->put_str(")), __d = (");
        tb->put_str(ut);
        tb->put_str(")(");
        tb->put_reg_q(rd);
        tb->put_str(" >> (__k * ");
        tb->put_u64_dec(esize);
        tb->put_str(")); ");
        if (is_ssra) {
          tb->put_str(st);
          tb->put_str(" __sa = (");
          tb->put_str(st);
          tb->put_str(")__s; ");
          tb->put_str(ut);
          tb->put_str(" __r = (");
          tb->put_str(ut);
          tb->put_str(")(__d + (");
          tb->put_str(ut);
          if (sh >= esize) {
            tb->put_str(")(__sa < 0 ? ~(");
            tb->put_str(ut);
            tb->put_str(")0 : 0u)); ");
          } else {
            tb->put_str(")(__sa >> ");
            tb->put_u64_dec(sh);
            tb->put_str(")); ");
          }
        } else if (is_sli) {
          tb->put_str(ut);
          if (sh == 0u) {
            tb->put_str(" __r = __s; ");
          } else {
            tb->put_str(" __m = (");
            tb->put_str(ut);
            tb->put_str(")(((");
            tb->put_str(ut);
            tb->put_str(")1 << ");
            tb->put_u64_dec(sh);
            tb->put_str(") - 1u); ");
            tb->put_str(ut);
            tb->put_str(" __r = (");
            tb->put_str(ut);
            tb->put_str(")((__d & __m) | (");
            tb->put_str(ut);
            tb->put_str(")(__s << ");
            tb->put_u64_dec(sh);
            tb->put_str(")); ");
          }
        } else {
          tb->put_str(ut);
          if (sh >= esize) {
            tb->put_str(" __r = __d; ");
          } else {
            tb->put_str(" __m = (");
            tb->put_str(ut);
            tb->put_str(")((~0ULL) << ");
            tb->put_u64_dec(esize - sh);
            tb->put_str("); ");
            tb->put_str(ut);
            tb->put_str(" __r = (");
            tb->put_str(ut);
            tb->put_str(")((__d & __m) | (");
            tb->put_str(ut);
            tb->put_str(")(__s >> ");
            tb->put_u64_dec(sh);
            tb->put_str(")); ");
          }
        }
        tb->put_str("__vr |= (uint128)__r << (__k * ");
        tb->put_u64_dec(esize);
        tb->put_str("); } ");
        tb->put_reg_q(rd);
        tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, esize == 64u);
      }
      return;
    }
  }

  // Vector CLZ (0x2E204800 / 0x6E204800, size <= 2)
  if ((w & 0xBF3FFC00u) == 0x2E204800u) {
    const uint32_t sz = (w >> 22u) & 3u;
    if (sz <= 2u) {
      const bool is_128 = ((w >> 30u) & 1u) != 0u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn);
        ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, false);
        ctx.uses_uint32 = true;
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { ");
        tb->put_str(ut);
        tb->put_str(" __a = (");
        tb->put_str(ut);
        tb->put_str(")(");
        tb->put_reg_q(rn);
        tb->put_str(" >> (__k * ");
        tb->put_u64_dec(esize);
        tb->put_str(")); uint32_t __c = (__a == 0u) ? ");
        tb->put_u64_dec(esize);
        tb->put_str("u : (uint32_t)(__builtin_clz((uint32_t)__a) - ");
        tb->put_u64_dec(32u - esize);
        tb->put_str("u); __vr |= (uint128)(");
        tb->put_str(ut);
        tb->put_str(")__c << (__k * ");
        tb->put_u64_dec(esize);
        tb->put_str("); } ");
        tb->put_reg_q(rd);
        tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector ADDP (0x0E20BC00 / 0x4E20BC00; reject Q==0 && size==3)
  if ((w & 0xBF20FC00u) == 0x0E20BC00u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    if (is_128 || sz < 3u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      const uint32_t half = lanes >> 1u;
      if (!emit) {
        ctx.mark_q(rn);
        ctx.mark_q(rm);
        ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(half);
        tb->put_str("; ++__k) { ");
        tb->put_str(ut);
        tb->put_str(" __a0 = ("); tb->put_str(ut); tb->put_str(")("); tb->put_reg_q(rn);
        tb->put_str(" >> ((__k * 2) * "); tb->put_u64_dec(esize);
        tb->put_str(")), __a1 = ("); tb->put_str(ut); tb->put_str(")("); tb->put_reg_q(rn);
        tb->put_str(" >> ((__k * 2 + 1) * "); tb->put_u64_dec(esize);
        tb->put_str(")), __b0 = ("); tb->put_str(ut); tb->put_str(")("); tb->put_reg_q(rm);
        tb->put_str(" >> ((__k * 2) * "); tb->put_u64_dec(esize);
        tb->put_str(")), __b1 = ("); tb->put_str(ut); tb->put_str(")("); tb->put_reg_q(rm);
        tb->put_str(" >> ((__k * 2 + 1) * "); tb->put_u64_dec(esize);
        tb->put_str(")); __vr |= (uint128)("); tb->put_str(ut); tb->put_str(")(__a0 + __a1) << (__k * ");
        tb->put_u64_dec(esize);
        tb->put_str("); __vr |= (uint128)("); tb->put_str(ut); tb->put_str(")(__b0 + __b1) << ((__k + ");
        tb->put_u64_dec(half);
        tb->put_str(") * "); tb->put_u64_dec(esize);
        tb->put_str("); } ");
        tb->put_reg_q(rd);
        tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, esize == 64u);
      }
      return;
    }
  }

  // Vector MUL (by indexed element): 0x0F008000 / 0x4F008000 (size == 1 or 2 only)
  if ((w & 0xBF00F400u) == 0x0F008000u) {
    const uint32_t sz = (w >> 22u) & 3u;
    if (sz == 1u || sz == 2u) {
      const bool is_128 = ((w >> 30u) & 1u) != 0u;
      const uint32_t l_bit = (w >> 21u) & 1u;
      const uint32_t m_bit = (w >> 20u) & 1u;
      const uint32_t h_bit = (w >> 11u) & 1u;
      const uint32_t rm = (sz == 1u) ? ((w >> 16u) & 15u) : ((w >> 16u) & 31u);
      const uint32_t idx = (sz == 1u) ? ((h_bit << 2u) | (l_bit << 1u) | m_bit) : ((h_bit << 1u) | l_bit);
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn);
        ctx.mark_q(rm);
        ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, false);
        ctx.uses_uint32 = true;
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        tb->put_str("    { uint128 __vr = 0; ");
        tb->put_str(ut);
        tb->put_str(" __b = ("); tb->put_str(ut); tb->put_str(")("); tb->put_reg_q(rm);
        tb->put_str(" >> "); tb->put_u64_dec(idx * esize);
        tb->put_str("); for (int __k = 0; __k < "); tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(ut); tb->put_str(" __a = ("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize);
        tb->put_str(")); __vr |= (uint128)("); tb->put_str(ut);
        tb->put_str(")((uint32_t)__a * (uint32_t)__b) << (__k * "); tb->put_u64_dec(esize);
        tb->put_str("); } ");
        tb->put_reg_q(rd);
        tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector SSHLL/SXTL & USHLL/UXTL (immh in 1..7)
  if ((w & 0x9F80FC00u) == 0x0F00A400u && (((w >> 19u) & 0xFu) != 0u) && (((w >> 19u) & 0xFu) < 8u)) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const uint32_t imm7 = (w >> 16u) & 0x7Fu;
    const uint32_t immh = imm7 >> 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    uint32_t esize = 8u;
    if ((immh & 4u) != 0u) esize = 32u;
    else if ((immh & 2u) != 0u) esize = 16u;
    const uint32_t dst_esize = esize * 2u;
    const uint32_t sh = imm7 - esize;
    const uint32_t lanes = 64u / esize;
    const uint32_t base_bit = is_hi ? 64u : 0u;
    if (!emit) {
      ctx.mark_q(rn); ctx.mark_q(rd);
      ctx.mark_fp_written_raw(rd);
      mark_neon_types(ctx, esize, !is_unsigned);
      mark_neon_types(ctx, dst_esize, !is_unsigned);
    } else if (tb) {
      rec();
      const char* sut = neon_utype(esize);
      const char* sct = is_unsigned ? sut : neon_stype(esize);
      const char* dut = neon_utype(dst_esize);
      const char* dct = is_unsigned ? dut : neon_stype(dst_esize);
      const uint32_t src_lsh = (esize == 8u) ? 3u : (esize == 16u ? 4u : 5u);
      const uint32_t dst_lsh = (dst_esize == 16u) ? 4u : (dst_esize == 32u ? 5u : 6u);
      tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
      tb->put_u64_dec(lanes);
      tb->put_str("; ++__k) { "); tb->put_str(sct); tb->put_str(" __a = ");
      if (!is_unsigned) {
        tb->put_str("("); tb->put_str(sct); tb->put_str(")("); tb->put_str(sut); tb->put_str(")");
      }
      tb->put_str("(");
      tb->put_reg_q(rn); tb->put_str(" >> (");
      if (base_bit != 0u) { tb->put_u64_dec(base_bit); tb->put_str(" + "); }
      tb->put_str("(__k << "); tb->put_u64_dec(src_lsh);
      if (is_unsigned && sh == 0u) {
        tb->put_str("))); __vr |= (uint128)__a << (__k << "); tb->put_u64_dec(dst_lsh); tb->put_str("); } ");
      } else {
        tb->put_str("))); __vr |= (uint128)("); tb->put_str(dut); tb->put_str(")((("); tb->put_str(dut); tb->put_str(")("); tb->put_str(dct); tb->put_str(")__a) << ");
        tb->put_u64_dec(sh); tb->put_str(") << (__k << "); tb->put_u64_dec(dst_lsh); tb->put_str("); } ");
      }
      tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
      emit_sync_q_to_d(tb, ctx, rd);
    }
    return;
  }

  // Vector SHRN / SHRN2 (immh in 1..7): narrow right shift immediate
  if ((w & 0xBF80FC00u) == 0x0F008400u && (((w >> 19u) & 0xFu) != 0u) && (((w >> 19u) & 0xFu) < 8u)) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const uint32_t imm7 = (w >> 16u) & 0x7Fu;
    const uint32_t immh = imm7 >> 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    uint32_t dst_esize = 8u;
    if ((immh & 4u) != 0u) dst_esize = 32u;
    else if ((immh & 2u) != 0u) dst_esize = 16u;
    const uint32_t src_esize = dst_esize * 2u;
    const uint32_t sh = src_esize - imm7;
    const uint32_t lanes = 64u / dst_esize;
    if (!emit) {
      ctx.mark_q(rn);
      ctx.mark_q_write(rd);
      ctx.mark_fp_written_raw(rd);
      mark_neon_types(ctx, src_esize, false);
      mark_neon_types(ctx, dst_esize, false);
    } else if (tb) {
      rec();
      const char* sut = neon_utype(src_esize);
      const char* dut = neon_utype(dst_esize);
      tb->put_str("    { uint128 __vr = ");
      if (is_hi) { tb->put_str("("); tb->put_reg_q(rd); tb->put_str(" & (uint128)0xFFFFFFFFFFFFFFFFULL)"); }
      else tb->put_str("0");
      tb->put_str("; for (int __k = 0; __k < ");
      tb->put_u64_dec(lanes);
      tb->put_str("; ++__k) { "); tb->put_str(dut); tb->put_str(" __a = ("); tb->put_str(dut);
      tb->put_str(")((("); tb->put_str(sut); tb->put_str(")(");
      tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(src_esize);
      tb->put_str("))) >> "); tb->put_u64_dec(sh);
      tb->put_str("); __vr |= (uint128)__a << ("); tb->put_u64_dec(is_hi ? 64u : 0u);
      tb->put_str(" + __k * "); tb->put_u64_dec(dst_esize); tb->put_str("); } ");
      tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
      emit_sync_q_to_d(tb, ctx, rd);
    }
    return;
  }

  // Vector SSHL / USHL (register shift: signed 8-bit shift amount per lane)
  if ((w & 0x9F20FC00u) == 0x0E204400u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    if (is_128 || sz < 3u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_int8 = true;
        ctx.uses_uint8 = true;
        mark_neon_types(ctx, esize, !is_unsigned);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        const char* ct = is_unsigned ? ut : neon_stype(esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(ct); tb->put_str(" __a = ("); tb->put_str(ct); tb->put_str(")(");
        tb->put_str(ut); tb->put_str(")("); tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize);
        tb->put_str(")); int8_t __sh = (int8_t)(uint8_t)("); tb->put_reg_q(rm);
        tb->put_str(" >> (__k * "); tb->put_u64_dec(esize); tb->put_str(")); ");
        tb->put_str(ut); tb->put_str(" __r = 0; if (__sh >= 0) { if ((int)__sh < ");
        tb->put_u64_dec(esize); tb->put_str(") __r = ("); tb->put_str(ut); tb->put_str(")((");
        tb->put_str(ut); tb->put_str(")__a << (int)__sh); } else { int __rs = -(int)__sh; if (__rs < ");
        tb->put_u64_dec(esize); tb->put_str(") __r = ("); tb->put_str(ut);
        tb->put_str(")(__a >> __rs);");
        if (!is_unsigned) {
          tb->put_str(" else __r = __a < 0 ? ~("); tb->put_str(ut); tb->put_str(")0 : 0u;");
        }
        tb->put_str(" } __vr |= (uint128)__r << (__k * "); tb->put_u64_dec(esize);
        tb->put_str("); } "); tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, sz == 3u);
      }
      return;
    }
  }

  // Vector DUP element / DUP general / scalar DUP(MOV b/h/s/d, vN.Ts[idx])
  if ((w & 0xBFE0FC00u) == 0x0E000400u || (w & 0xBFE0FC00u) == 0x0E000C00u || (w & 0xFFE0FC00u) == 0x5E000400u) {
    const bool is_scalar = ((w & 0xFFE0FC00u) == 0x5E000400u);
    const bool is_gpr = (!is_scalar && ((w & 0xBFE0FC00u) == 0x0E000C00u));
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t imm5 = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if ((imm5 & 0xFu) != 0u) {
      uint32_t tz = 0u;
      while (tz < 4u && (((imm5 >> tz) & 1u) == 0u)) ++tz;
      if (is_scalar || is_128 || tz < 3u) {
      const uint32_t esize = 8u << tz;
      const uint32_t idx = imm5 >> (tz + 1u);
      const uint32_t lanes = is_scalar ? 1u : ((is_128 ? 128u : 64u) / esize);
      if (!emit) {
        if (is_gpr) { if (rn < 31u) ctx.mark_gpr_read(rn); }
        else {
          if (idx == 0u && (esize == 32u || esize == 64u) &&
              (((ctx.fp_written | ctx.q_written) & (1u << rn)) == 0u)) {
            ctx.mark_fp_read(rn, esize == 32u ? 1 : 2);
            if (esize == 32u) ctx.fp_single_mask |= (1u << rn);
            else ctx.fp_double_mask |= (1u << rn);
          }
          ctx.mark_q(rn);
        }
        ctx.mark_q_write(rd);
        if (is_scalar) {
          ctx.mark_fp_write(rd, (esize == 32u) ? 1 : (esize == 64u ? 2 : 0));
          if (esize == 32u) ctx.fp_single_mask |= (1u << rd);
          else if (esize == 64u) ctx.fp_double_mask |= (1u << rd);
          ctx.uses_fp_bitcast = true;
        } else {
          ctx.mark_fp_written_raw(rd);
        }
        if (is_scalar) mark_neon_types(ctx, esize, false);
        else { ctx.uses_uint64_t = true; ctx.neon_helper_mask |= (1u << 15); }
      } else if (tb) {
        rec();
        if (is_scalar) {
          const char* ut = neon_utype(esize);
          tb->put_str("    { "); tb->put_str(ut); tb->put_str(" __el = ("); tb->put_str(ut); tb->put_str(")");
          if (is_gpr) {
            if (rn == 31u) tb->put_str("0");
            else tb->put_reg_x(rn);
          } else {
            tb->put_str("("); tb->put_reg_q(rn); tb->put_str(" >> "); tb->put_u64_dec(idx * esize); tb->put_str(")");
          }
          tb->put_str("; "); tb->put_reg_q(rd); tb->put_str(" = (uint128)__el; ");
          if (esize == 32u) {
            tb->put_reg_d(rd); tb->put_str(" = (double)__hex_u32_to_f32(__el); }\n");
            ctx.set_fp_is_f32(rd, true);
          } else if (esize == 64u) {
            tb->put_reg_d(rd); tb->put_str(" = __hex_u64_to_f64(__el); }\n");
            ctx.set_fp_is_f32(rd, false);
          } else {
            tb->put_str("}\n");
            emit_sync_q_to_d(tb, ctx, rd);
          }
        } else {
          tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = __hex_vdup(");
          if (is_gpr) {
            if (rn == 31u) tb->put_str("0");
            else tb->put_reg_x(rn);
          } else {
            tb->put_str("(uint64_t)("); tb->put_reg_q(rn); tb->put_str(" >> "); tb->put_u64_dec(idx * esize); tb->put_str(")");
          }
          tb->put_str(", "); tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize); tb->put_str(");\n");
          emit_sync_q_to_d(tb, ctx, rd);
        }
      }
      return;
      }
    }
  }

  // Vector EXT vD, vN, vM, #imm4
  if ((w & 0xBFE08400u) == 0x2E000000u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t imm4 = (w >> 11u) & 15u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t nbytes = is_128 ? 16u : 8u;
    const uint32_t pos = imm4 & (nbytes - 1u);
    if (!emit) {
      ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
      ctx.mark_fp_written_raw(rd);
    } else if (tb) {
      rec();
      tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = ");
      if (pos == 0u) {
        if (!is_128) tb->put_str("(");
        tb->put_reg_q(rn);
        if (!is_128) tb->put_str(") & (uint128)0xFFFFFFFFFFFFFFFFULL");
      } else {
        tb->put_str("((");
        if (!is_128) tb->put_str("(");
        tb->put_reg_q(rn);
        if (!is_128) tb->put_str(" & (uint128)0xFFFFFFFFFFFFFFFFULL)");
        tb->put_str(" >> "); tb->put_u64_dec(pos * 8u);
        tb->put_str(") | ("); tb->put_reg_q(rm);
        tb->put_str(" << "); tb->put_u64_dec((nbytes - pos) * 8u);
        tb->put_str("))");
        if (!is_128) tb->put_str(" & (uint128)0xFFFFFFFFFFFFFFFFULL");
      }
      tb->put_str(";\n");
      emit_sync_q_to_d(tb, ctx, rd);
    }
    return;
  }

  // Vector TBL / TBX vD, {vN..}, vM
  if ((w & 0xBFE08C00u) == 0x0E000000u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_tbx = ((w >> 12u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t len = ((w >> 13u) & 3u) + 1u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t nbytes = is_128 ? 16u : 8u;
    if (!emit) {
      for (uint32_t t = 0u; t < len; ++t) ctx.mark_q((rn + t) & 31u);
      ctx.mark_q(rm); ctx.mark_q(rd);
      ctx.mark_fp_written_raw(rd);
      ctx.uses_uint8 = true;
    } else if (tb) {
      rec();
      tb->put_str("    { uint128 __tb["); tb->put_u64_dec(len); tb->put_str("] = {");
      for (uint32_t t = 0u; t < len; ++t) {
        if (t > 0u) tb->put_str(", ");
        tb->put_reg_q((rn + t) & 31u);
      }
      tb->put_str("}; uint128 __vr = ");
      if (is_tbx) tb->put_reg_q(rd);
      else tb->put_str("0");
      tb->put_str("; for (int __k = 0; __k < ");
      tb->put_u64_dec(nbytes);
      tb->put_str("; ++__k) { uint8_t __ix = (uint8_t)(");
      tb->put_reg_q(rm);
      tb->put_str(" >> (__k * 8)); if (__ix < ");
      tb->put_u64_dec(len * 16u);
      tb->put_str("u) { ");
      if (is_tbx) tb->put_str("__vr = (__vr & ~((uint128)0xFFu << (__k * 8))) | ");
      else tb->put_str("__vr |= ");
      tb->put_str("(uint128)(uint8_t)(__tb[__ix >> 4] >> ((__ix & 15u) * 8u)) << (__k * 8); } } ");
      tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
      emit_sync_q_to_d(tb, ctx, rd);
    }
    return;
  }

  // Vector UZP1 / UZP2
  if ((w & 0xBF20BC00u) == 0x0E001800u && ((((w >> 12u) & 7u) == 1u) || (((w >> 12u) & 7u) == 5u))) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const bool is_uzp2 = (((w >> 12u) & 7u) == 5u);
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t esize = 8u << sz;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    const uint32_t half = lanes / 2u;
    if (half > 0u) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        const uint32_t part = is_uzp2 ? 1u : 0u;
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(half);
        tb->put_str("; ++__k) { "); tb->put_str(ut); tb->put_str(" __a = ("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> ((2 * __k + "); tb->put_u64_dec(part); tb->put_str(") * "); tb->put_u64_dec(esize);
        tb->put_str(")), __b = ("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rm); tb->put_str(" >> ((2 * __k + "); tb->put_u64_dec(part); tb->put_str(") * "); tb->put_u64_dec(esize);
        tb->put_str(")); __vr |= (uint128)__a << (__k * "); tb->put_u64_dec(esize);
        tb->put_str("); __vr |= (uint128)__b << ((__k + "); tb->put_u64_dec(half); tb->put_str(") * "); tb->put_u64_dec(esize);
        tb->put_str("); } "); tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector TRN1 / TRN2 (.8b/.16b/.4h/.8h/.2s/.4s/.2d)
  if ((w & 0xBF20BC00u) == 0x0E002800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    if (is_128 || sz < 3u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t op = (w >> 14u) & 1u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      const uint32_t pairs = lanes / 2u;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(pairs);
        tb->put_str("; ++__k) { "); tb->put_str(ut); tb->put_str(" __a = ("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> ((2 * __k + "); tb->put_u64_dec(op); tb->put_str(") * ");
        tb->put_u64_dec(esize); tb->put_str(")), __b = ("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rm); tb->put_str(" >> ((2 * __k + "); tb->put_u64_dec(op); tb->put_str(") * ");
        tb->put_u64_dec(esize); tb->put_str(")); __vr |= (uint128)__a << ((2 * __k) * ");
        tb->put_u64_dec(esize); tb->put_str("); __vr |= (uint128)__b << ((2 * __k + 1) * ");
        tb->put_u64_dec(esize); tb->put_str("); } ");
        tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, sz == 3u);
      }
      return;
    }
  }

  // Vector XTN / XTN2
  if ((w & 0xBF3FFC00u) == 0x0E212800u) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sz <= 2u) {
      const uint32_t dst_esize = 8u << sz;
      const uint32_t lanes = 64u / dst_esize;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (1u << 16);
        mark_neon_types(ctx, dst_esize, false);
      } else if (tb) {
        rec();
        tb->put_str("    "); tb->put_reg_q(rd); tb->put_str(" = __hex_vxtn(");
        if (is_hi) tb->put_reg_q(rd); else tb->put_str("0");
        tb->put_str(", "); tb->put_reg_q(rn); tb->put_str(", ");
        tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(dst_esize);
        tb->put_str(is_hi ? ", 1);\n" : ", 0);\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Widening Vector SMULL/SMULL2 & UMULL/UMULL2
  if ((w & 0x9F20FC00u) == 0x0E20C000u) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sz <= 2u) {
      const uint32_t esize = 8u << sz;
      const uint32_t dst_esize = esize * 2u;
      const uint32_t lanes = 64u / esize;
      const uint32_t base_bit = is_hi ? 64u : 0u;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, !is_unsigned);
        mark_neon_types(ctx, dst_esize, !is_unsigned);
      } else if (tb) {
        rec();
        const char* sut = neon_utype(esize);
        const char* sct = is_unsigned ? sut : neon_stype(esize);
        const char* dut = neon_utype(dst_esize);
        const char* dct = is_unsigned ? dut : neon_stype(dst_esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(dct); tb->put_str(" __a = ("); tb->put_str(dct); tb->put_str(")(");
        tb->put_str(sct); tb->put_str(")("); tb->put_str(sut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> ("); tb->put_u64_dec(base_bit); tb->put_str(" + __k * "); tb->put_u64_dec(esize);
        tb->put_str(")), __b = ("); tb->put_str(dct); tb->put_str(")(");
        tb->put_str(sct); tb->put_str(")("); tb->put_str(sut); tb->put_str(")(");
        tb->put_reg_q(rm); tb->put_str(" >> ("); tb->put_u64_dec(base_bit); tb->put_str(" + __k * "); tb->put_u64_dec(esize);
        tb->put_str(")); __vr |= (uint128)("); tb->put_str(dut); tb->put_str(")(__a * __b) << (__k * ");
        tb->put_u64_dec(dst_esize); tb->put_str("); } "); tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Widening Vector SADDW/UADDW/SSUBW/USUBW (+2 variants)
  if ((w & 0x9F20DC00u) == 0x0E201000u) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const bool is_sub = ((w >> 13u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sz <= 2u) {
      const uint32_t esize = 8u << sz;
      const uint32_t dst_esize = esize * 2u;
      const uint32_t lanes = 64u / esize;
      const uint32_t base_bit = is_hi ? 64u : 0u;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, !is_unsigned);
        mark_neon_types(ctx, dst_esize, !is_unsigned);
      } else if (tb) {
        rec();
        const char* sut = neon_utype(esize);
        const char* sct = is_unsigned ? sut : neon_stype(esize);
        const char* dut = neon_utype(dst_esize);
        const char* dct = is_unsigned ? dut : neon_stype(dst_esize);
        const uint32_t src_lsh = (esize == 8u) ? 3u : (esize == 16u ? 4u : 5u);
        const uint32_t dst_lsh = (dst_esize == 16u) ? 4u : (dst_esize == 32u ? 5u : 6u);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(dct); tb->put_str(" __a = ");
        if (!is_unsigned) {
          tb->put_str("("); tb->put_str(dct); tb->put_str(")("); tb->put_str(dut); tb->put_str(")");
        }
        tb->put_str("(");
        tb->put_reg_q(rn); tb->put_str(" >> (__k << "); tb->put_u64_dec(dst_lsh);
        tb->put_str(")), __b = ");
        if (is_unsigned) {
          tb->put_str("("); tb->put_str(sut); tb->put_str(")(");
        } else {
          tb->put_str("("); tb->put_str(dct); tb->put_str(")("); tb->put_str(sct); tb->put_str(")("); tb->put_str(sut); tb->put_str(")(");
        }
        tb->put_reg_q(rm); tb->put_str(" >> (");
        if (base_bit != 0u) { tb->put_u64_dec(base_bit); tb->put_str(" + "); }
        tb->put_str("(__k << "); tb->put_u64_dec(src_lsh);
        if (is_unsigned && dst_esize >= 32u) {
          tb->put_str("))); __vr |= (uint128)(__a ");
        } else {
          tb->put_str("))); __vr |= (uint128)("); tb->put_str(dut); tb->put_str(")(__a ");
        }
        tb->put_str(is_sub ? "- " : "+ "); tb->put_str("__b) << (__k << "); tb->put_u64_dec(dst_lsh); tb->put_str("); } ");
        tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Widening Vector SADDL/UADDL/SSUBL/USUBL (+2 variants)
  if ((w & 0x9F20DC00u) == 0x0E200000u) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const bool is_sub = ((w >> 13u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sz <= 2u) {
      const uint32_t esize = 8u << sz;
      const uint32_t dst_esize = esize * 2u;
      const uint32_t lanes = 64u / esize;
      const uint32_t base_bit = is_hi ? 64u : 0u;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, !is_unsigned);
        mark_neon_types(ctx, dst_esize, !is_unsigned);
      } else if (tb) {
        rec();
        const char* sut = neon_utype(esize);
        const char* sct = is_unsigned ? sut : neon_stype(esize);
        const char* dut = neon_utype(dst_esize);
        const char* dct = is_unsigned ? dut : neon_stype(dst_esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(dct); tb->put_str(" __a = ("); tb->put_str(dct); tb->put_str(")(");
        tb->put_str(sct); tb->put_str(")("); tb->put_str(sut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> ("); tb->put_u64_dec(base_bit); tb->put_str(" + __k * "); tb->put_u64_dec(esize);
        tb->put_str(")), __b = ("); tb->put_str(dct); tb->put_str(")(");
        tb->put_str(sct); tb->put_str(")("); tb->put_str(sut); tb->put_str(")(");
        tb->put_reg_q(rm); tb->put_str(" >> ("); tb->put_u64_dec(base_bit); tb->put_str(" + __k * "); tb->put_u64_dec(esize);
        tb->put_str(")); __vr |= (uint128)("); tb->put_str(dut); tb->put_str(")(__a ");
        tb->put_str(is_sub ? "- " : "+ "); tb->put_str("__b) << (__k * "); tb->put_u64_dec(dst_esize); tb->put_str("); } ");
        tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, dst_esize == 64u);
      }
      return;
    }
  }

  // Vector Cross-Lane Reductions: ADDV, SMAXV/UMAXV, SMINV/UMINV
  if ((w & 0xBF3FFC00u) == 0x0E31B800u || (w & 0x9F3EFC00u) == 0x0E30A800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_addv = ((w & 0xBF3FFC00u) == 0x0E31B800u);
    const bool is_unsigned = ((w >> 29u) & 1u) != 0u;
    const bool is_min = (!is_addv && (((w >> 16u) & 1u) != 0u));
    const uint32_t sz = (w >> 22u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (sz <= 2u) {
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q_write(rd);
        ctx.fp_used |= (1u << rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_fp_bitcast = true;
        ctx.uses_uint32 = true;
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (is_addv ? (1u << 8) : (1u << 11));
        mark_neon_types(ctx, esize, !is_addv && !is_unsigned);
      } else if (tb) {
        rec();
        if (is_addv) {
          tb->put_str("    { uint32_t __acc = __hex_vaddv(");
          tb->put_reg_q(rn); tb->put_str(", "); tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize);
          tb->put_str("); ");
        } else {
          tb->put_str("    { uint32_t __acc = __hex_vminmaxv(");
          tb->put_reg_q(rn); tb->put_str(", "); tb->put_u64_dec(lanes); tb->put_str(", "); tb->put_u64_dec(esize);
          tb->put_str(", "); tb->put_u64_dec(is_unsigned ? 1u : 0u); tb->put_str(", "); tb->put_u64_dec(is_min ? 1u : 0u);
          tb->put_str("); ");
        }
        tb->put_reg_q(rd); tb->put_str(" = __acc; ");
        tb->put_reg_d(rd); tb->put_str(" = __hex_u32_to_f32(__acc); }\n");
      }
      return;
    }
  }

  // Scalar ADDP dD, vN.2d
  if ((w & 0xFFFFFC00u) == 0x5EF1B800u) {
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_q(rn); ctx.mark_q(rd);
      ctx.mark_fp_write(rd, 2);
      ctx.fp_double_mask |= (1u << rd);
      ctx.uses_fp_bitcast = true;
      ctx.uses_uint64_t = true;
    } else if (tb) {
      rec();
      tb->put_str("    { uint64_t __vs = (uint64_t)");
      tb->put_reg_q(rn);
      tb->put_str(" + (uint64_t)(");
      tb->put_reg_q(rn);
      tb->put_str(" >> 64); ");
      tb->put_reg_q(rd);
      tb->put_str(" = (uint128)__vs; ");
      tb->put_reg_d(rd);
      tb->put_str(" = __hex_u64_to_f64(__vs); }\n");
      ctx.set_fp_is_f32(rd, false);
    }
    return;
  }

  // Scalar SIMD ADD dD, dN, dM (0x5EE08400)
  if ((w & 0xFFE0FC00u) == 0x5EE08400u) {
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_q(rn);
      ctx.mark_q(rm);
      ctx.mark_q_write(rd);
      ctx.mark_fp_written_raw(rd);
      ctx.uses_uint64_t = true;
    } else if (tb) {
      rec();
      tb->put_str("    { uint64_t __vs = (uint64_t)");
      tb->put_reg_q(rn);
      tb->put_str(" + (uint64_t)");
      tb->put_reg_q(rm);
      tb->put_str("; ");
      tb->put_reg_q(rd);
      tb->put_str(" = (uint128)__vs; }\n");
      emit_sync_q_to_d(tb, ctx, rd, true);
    }
    return;
  }

  // Scalar SIMD SHL dD, dN, #imm (0x5F405400, shift = (w >> 16) & 63)
  if ((w & 0xFFC0FC00u) == 0x5F405400u) {
    const uint32_t sh = (w >> 16u) & 63u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_q(rn);
      ctx.mark_q_write(rd);
      ctx.mark_fp_written_raw(rd);
      ctx.uses_uint64_t = true;
    } else if (tb) {
      rec();
      tb->put_str("    { uint64_t __vs = (uint64_t)");
      tb->put_reg_q(rn);
      tb->put_str(" << ");
      tb->put_u64_dec(sh);
      tb->put_str("; ");
      tb->put_reg_q(rd);
      tb->put_str(" = (uint128)__vs; }\n");
      emit_sync_q_to_d(tb, ctx, rd, true);
    }
    return;
  }

  // Vector LD2 {vT.T, v(T+1).T}, [xN] / [xN], #imm/xM
  if ((w & 0xBFFFF000u) == 0x0C408000u || (w & 0xBFE0F000u) == 0x0CC08000u) {
    const bool is_post = ((w >> 23u) & 1u) != 0u;
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 10u) & 3u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;
    const uint32_t rt2 = (rt + 1u) & 31u;
    const uint32_t esize = 8u << sz;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    const uint32_t ebytes = esize / 8u;
    if (lanes > 0u) {
      if (!emit) {
        if (rn == 31u) ctx.uses_sp = true;
        else { ctx.mark_gpr_read(rn); if (is_post) ctx.mark_gpr_write(rn); }
        if (is_post && rm < 31u) ctx.mark_gpr_read(rm);
        ctx.mark_q(rt); ctx.mark_q(rt2);
        ctx.mark_fp_written_raw(rt); ctx.mark_fp_written_raw(rt2);
        ctx.uses_uintptr = true;
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        tb->put_str("    { uint128 __v0 = 0, __v1 = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { __v0 |= (uint128)(*("); tb->put_str(ut); tb->put_str(" *)((");
        tb->put_reg_x_or_sp(rn); tb->put_str(") + __k * "); tb->put_u64_dec(ebytes * 2u);
        tb->put_str(")) << (__k * "); tb->put_u64_dec(esize);
        tb->put_str("); __v1 |= (uint128)(*("); tb->put_str(ut); tb->put_str(" *)((");
        tb->put_reg_x_or_sp(rn); tb->put_str(") + __k * "); tb->put_u64_dec(ebytes * 2u);
        tb->put_str(" + "); tb->put_u64_dec(ebytes); tb->put_str(")) << (__k * "); tb->put_u64_dec(esize);
        tb->put_str("); } "); tb->put_reg_q(rt); tb->put_str(" = __v0; ");
        tb->put_reg_q(rt2); tb->put_str(" = __v1; ");
        if (is_post) {
          tb->put_reg_x_or_sp(rn); tb->put_str(" = "); tb->put_reg_x_or_sp(rn); tb->put_str(" + ");
          if (rm == 31u) tb->put_u64_dec(is_128 ? 32u : 16u);
          else tb->put_reg_x(rm);
          tb->put_str("; ");
          if (rn < 31u) ctx.clear_adrp(rn);
        }
        tb->put_str("}\n");
        emit_sync_q_to_d(tb, ctx, rt);
        emit_sync_q_to_d(tb, ctx, rt2);
      }
      return;
    }
  }

  // Vector Floating-Point 2-src (.2s/.4s/.2d): FADD, FSUB, FMUL, FDIV, FABD, FCMGT, FCMGE, FCMEQ
  if ((w & 0xBFA0FC00u) == 0x0E20D400u || (w & 0xBFA0FC00u) == 0x0EA0D400u ||
      (w & 0xBFA0FC00u) == 0x2E20DC00u || (w & 0xBFA0FC00u) == 0x2E20FC00u ||
      (w & 0xBFA0FC00u) == 0x2EA0D400u || (w & 0xBFA0FC00u) == 0x2EA0E400u ||
      (w & 0xBFA0FC00u) == 0x2E20E400u || (w & 0xBFA0FC00u) == 0x0E20E400u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t esize = is_double ? 64u : 32u;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    const uint32_t pat = w & 0xBFA0FC00u;
    const bool is_cmp = (pat == 0x2EA0E400u || pat == 0x2E20E400u || pat == 0x0E20E400u);
    if (lanes > 0u) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_fp_bitcast = true;
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ft = is_double ? "double" : "float";
        const char* ut = is_double ? "uint64_t" : "uint32_t";
        const char* to_f = is_double ? "__hex_u64_to_f64" : "__hex_u32_to_f32";
        const char* to_u = is_double ? "__hex_f64_to_u64" : "__hex_f32_to_u32";
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(ft); tb->put_str(" __a = "); tb->put_str(to_f); tb->put_str("(("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize); tb->put_str("))), __b = "); tb->put_str(to_f); tb->put_str("(("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rm); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize); tb->put_str("))); ");
        if (is_cmp) {
          const char* cop = (pat == 0x2EA0E400u) ? " > " : ((pat == 0x2E20E400u) ? " >= " : " == ");
          tb->put_str("if (__a"); tb->put_str(cop); tb->put_str("__b) __vr |= (uint128)("); tb->put_str(ut); tb->put_str(")(~("); tb->put_str(ut); tb->put_str(")0) << (__k * ");
        } else if (pat == 0x2EA0D400u) {
          tb->put_str(ft); tb->put_str(" __r = (__a >= __b) ? (__a - __b) : (__b - __a); __vr |= (uint128)"); tb->put_str(to_u); tb->put_str("(__r) << (__k * ");
        } else {
          const char* fop = (pat == 0x0E20D400u) ? " + " : ((pat == 0x0EA0D400u) ? " - " : ((pat == 0x2E20DC00u) ? " * " : " / "));
          tb->put_str("__vr |= (uint128)"); tb->put_str(to_u); tb->put_str("(__a"); tb->put_str(fop); tb->put_str("__b) << (__k * ");
        }
        tb->put_u64_dec(esize); tb->put_str("); } "); tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, is_double);
      }
      return;
    }
  }

  // Vector Floating-Point FMLA / FMLS (.2s/.4s/.2d): 0 Q 0 01110 op sz 1 Rm 11001 1 Rn Rd
  if ((w & 0xBF20FC00u) == 0x0E20CC00u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_sub = ((w >> 23u) & 1u) != 0u;
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    if (is_128 || !is_double) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = is_double ? 64u : 32u;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_fp_bitcast = true;
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ft = is_double ? "double" : "float";
        const char* ut = is_double ? "uint64_t" : "uint32_t";
        const char* to_f = is_double ? "__hex_u64_to_f64" : "__hex_u32_to_f32";
        const char* to_u = is_double ? "__hex_f64_to_u64" : "__hex_f32_to_u32";
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(ft); tb->put_str(" __acc = "); tb->put_str(to_f); tb->put_str("((");
        tb->put_str(ut); tb->put_str(")("); tb->put_reg_q(rd); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize);
        tb->put_str("))), __a = "); tb->put_str(to_f); tb->put_str("(("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize);
        tb->put_str("))), __b = "); tb->put_str(to_f); tb->put_str("(("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rm); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize);
        tb->put_str("))); __vr |= (uint128)"); tb->put_str(to_u);
        tb->put_str(is_sub ? "(__acc - __a * __b) << (__k * " : "(__acc + __a * __b) << (__k * ");
        tb->put_u64_dec(esize); tb->put_str("); } ");
        tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, is_double);
      }
      return;
    }
  }

  // Vector FP Compare vs #0.0
  if ((w & 0x9FBFFC00u) == 0x0EA0C800u || (w & 0x9FBFFC00u) == 0x0EA0D800u || (w & 0xBFBFFC00u) == 0x0EA0E800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t u = (w >> 29u) & 1u;
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    const uint32_t op5 = (w >> 12u) & 0x1Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t esize = is_double ? 64u : 32u;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    if (lanes > 0u) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_fp_bitcast = true;
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ft = is_double ? "double" : "float";
        const char* ut = is_double ? "uint64_t" : "uint32_t";
        const char* to_f = is_double ? "__hex_u64_to_f64" : "__hex_u32_to_f32";
        const char* cop = (op5 == 0x0Eu) ? " < 0.0" : ((op5 == 0x0Du) ? (u ? " <= 0.0" : " == 0.0") : (u ? " >= 0.0" : " > 0.0"));
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(ft); tb->put_str(" __a = "); tb->put_str(to_f); tb->put_str("(("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize); tb->put_str("))); if (__a");
        tb->put_str(cop); tb->put_str(") __vr |= (uint128)("); tb->put_str(ut); tb->put_str(")(~("); tb->put_str(ut);
        tb->put_str(")0) << (__k * "); tb->put_u64_dec(esize); tb->put_str("); } ");
        tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd);
      }
      return;
    }
  }

  // Vector FP Unary: FRINTA, FRINTP, FRINTM, FRINTZ, FCVTZS, FCVTZU, SCVTF, UCVTF
  if ((w & 0xBFBFFC00u) == 0x2E218800u || (w & 0xBFBFFC00u) == 0x0EA18800u ||
      (w & 0xBFBFFC00u) == 0x0E219800u || (w & 0xBFBFFC00u) == 0x0EA19800u ||
      (w & 0xBFBFFC00u) == 0x0EA1B800u || (w & 0xBFBFFC00u) == 0x2EA1B800u ||
      (w & 0xBFBFFC00u) == 0x0E21D800u || (w & 0xBFBFFC00u) == 0x2E21D800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t pat = w & 0xBFBFFC00u;
    const bool is_cvtzs = (pat == 0x0EA1B800u);
    const bool is_cvtzu = (pat == 0x2EA1B800u);
    const bool is_scvtf = (pat == 0x0E21D800u);
    const bool is_ucvtf = (pat == 0x2E21D800u);
    const bool is_int_cvt = is_cvtzs || is_cvtzu || is_scvtf || is_ucvtf;
    const uint32_t esize = is_double ? 64u : 32u;
    const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
    if (lanes > 0u) {
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_fp_bitcast = true;
        if (!is_int_cvt) ctx.uses_math = true;
        mark_neon_types(ctx, esize, is_cvtzs || is_scvtf);
      } else if (tb) {
        rec();
        const char* ft = is_double ? "double" : "float";
        const char* ut = is_double ? "uint64_t" : "uint32_t";
        const char* st = is_double ? "int64_t" : "int32_t";
        const char* to_f = is_double ? "__hex_u64_to_f64" : "__hex_u32_to_f32";
        const char* to_u = is_double ? "__hex_f64_to_u64" : "__hex_f32_to_u32";
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { ");
        if (is_scvtf || is_ucvtf) {
          tb->put_str(ut); tb->put_str(" __i = ("); tb->put_str(ut); tb->put_str(")(");
          tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize); tb->put_str(")); ");
          tb->put_str("__vr |= (uint128)"); tb->put_str(to_u); tb->put_str("(("); tb->put_str(ft); tb->put_str(")(");
          tb->put_str(is_scvtf ? st : ut); tb->put_str(")__i) << (__k * ");
        } else {
          tb->put_str(ft); tb->put_str(" __a = "); tb->put_str(to_f); tb->put_str("(("); tb->put_str(ut); tb->put_str(")(");
          tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize); tb->put_str("))); ");
          if (is_cvtzs) {
            tb->put_str("__vr |= (uint128)("); tb->put_str(ut); tb->put_str(")("); tb->put_str(st); tb->put_str(")__a << (__k * ");
          } else if (is_cvtzu) {
            tb->put_str("__vr |= (uint128)("); tb->put_str(ut); tb->put_str(")__a << (__k * ");
          } else {
            const char* mfn = (pat == 0x2E218800u) ? "round" : ((pat == 0x0EA18800u) ? "ceil" : ((pat == 0x0E219800u) ? "floor" : "trunc"));
            tb->put_str("__vr |= (uint128)"); tb->put_str(to_u); tb->put_str("(("); tb->put_str(ft); tb->put_str(")");
            tb->put_str(mfn); tb->put_str("((double)__a)) << (__k * ");
          }
        }
        tb->put_u64_dec(esize); tb->put_str("); } "); tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, is_double);
      }
      return;
    }
  }

  // Vector FNEG (.2s / .4s / .2d): 0 Q 1 01110 1 sz 10000 01111 10 Rn Rd
  if ((w & 0xBFBFFC00u) == 0x2EA0F800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!(is_double && !is_128)) {
      const uint32_t esize = is_double ? 64u : 32u;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        if (((ctx.fp_written | ctx.q_written) & (1u << rn)) == 0u) {
          ctx.fp_read_before_write |= (1u << rn);
        }
        ctx.mark_q(rn);
        ctx.mark_q_write(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_fp_bitcast = true;
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ft = is_double ? "double" : "float";
        const char* ut = is_double ? "uint64_t" : "uint32_t";
        const char* to_f = is_double ? "__hex_u64_to_f64" : "__hex_u32_to_f32";
        const char* to_u = is_double ? "__hex_f64_to_u64" : "__hex_f32_to_u32";
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__k) { "); tb->put_str(ft); tb->put_str(" __a = "); tb->put_str(to_f); tb->put_str("(("); tb->put_str(ut); tb->put_str(")(");
        tb->put_reg_q(rn); tb->put_str(" >> (__k * "); tb->put_u64_dec(esize); tb->put_str("))); __vr |= (uint128)");
        tb->put_str(to_u); tb->put_str("(-__a) << (__k * "); tb->put_u64_dec(esize);
        tb->put_str("); } "); tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, is_double);
      }
      return;
    }
  }

  // Vector FCVTL / FCVTL2 (float32 -> float64)
  if ((w & 0xBFFFFC00u) == 0x0E617800u) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t base_bit = is_hi ? 64u : 0u;
    if (!emit) {
      ctx.mark_q(rn); ctx.mark_q(rd);
      ctx.mark_fp_written_raw(rd);
      ctx.uses_fp_bitcast = true;
      ctx.uses_uint32 = true;
      ctx.uses_uint64_t = true;
    } else if (tb) {
      rec();
      tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < 2; ++__k) { float __f = __hex_u32_to_f32((uint32_t)(");
      tb->put_reg_q(rn); tb->put_str(" >> ("); tb->put_u64_dec(base_bit);
      tb->put_str(" + __k * 32))); __vr |= (uint128)__hex_f64_to_u64((double)__f) << (__k * 64); } ");
      tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
      emit_sync_q_to_d(tb, ctx, rd, true);
    }
    return;
  }

  // Vector FCVTN / FCVTN2 (float64 -> float32): 0 Q 0 01110 0 1 10000 10110 10 Rn Rd
  if ((w & 0xBFFFFC00u) == 0x0E616800u) {
    const bool is_hi = ((w >> 30u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      if (((ctx.fp_written | ctx.q_written) & (1u << rn)) == 0u) {
        ctx.fp_read_before_write |= (1u << rn);
      }
      if (is_hi && (((ctx.fp_written | ctx.q_written) & (1u << rd)) == 0u)) {
        ctx.fp_read_before_write |= (1u << rd);
      }
      ctx.mark_q(rn);
      ctx.mark_q_write(rd);
      ctx.mark_fp_written_raw(rd);
      ctx.uses_fp_bitcast = true;
      ctx.uses_uint32 = true;
      ctx.uses_uint64_t = true;
    } else if (tb) {
      rec();
      if (is_hi) {
        tb->put_str("    { uint128 __vr = (uint128)(uint64_t)");
        tb->put_reg_q(rd);
        tb->put_str("; for (int __k = 0; __k < 2; ++__k) { double __d = __hex_u64_to_f64((uint64_t)(");
      } else {
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < 2; ++__k) { double __d = __hex_u64_to_f64((uint64_t)(");
      }
      tb->put_reg_q(rn);
      tb->put_str(" >> (__k * 64))); __vr |= (uint128)__hex_f32_to_u32((float)__d) << (");
      if (is_hi) tb->put_str("64 + ");
      tb->put_str("__k * 32); } ");
      tb->put_reg_q(rd); tb->put_str(" = __vr; }\n");
      emit_sync_q_to_d(tb, ctx, rd, false);
    }
    return;
  }

  // Part 3.1: Vector element UMOV / SMOV / INS (general & element)
  if ((w & 0xBFE0FC00u) == 0x0E003C00u || (w & 0xBFE0FC00u) == 0x0E002C00u) {
    const bool is_signed = ((w & 0x00001000u) == 0u);
    const bool is_q = ((w >> 30u) & 1u) != 0u;
    const uint32_t imm5 = (w >> 16u) & 0x1Fu;
    if (imm5 != 0u) {
      const uint32_t tz = static_cast<uint32_t>(__builtin_ctz(imm5));
      if (tz <= 3u && !(is_signed && tz >= 3u) && !(is_signed && !is_q && tz >= 2u)) {
        const uint32_t esize = 8u << tz;
        const uint32_t idx = imm5 >> (tz + 1u);
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rd = w & 31u;
        const bool is64_dst = is_q;
        if (!emit) {
          ctx.mark_q(rn);
          if (rd < 31u) ctx.mark_gpr_write(rd, is64_dst);
          mark_neon_types(ctx, esize, is_signed);
          if (is_signed) { ctx.uses_int64_t = true; ctx.uses_int32 = true; ctx.uses_uint32 = true; }
        } else if (tb && rd < 31u) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x(rd);
          tb->put_str(" = ");
          if (is_signed) {
            tb->put_str(is64_dst ? "(uint64)(int64_t)(" : "(uint32_t)(int32_t)(");
            tb->put_str(neon_stype(esize));
          } else {
            tb->put_str("(");
            tb->put_str(neon_utype(esize));
          }
          tb->put_str(")(");
          tb->put_reg_q(rn);
          if (idx > 0u) {
            tb->put_str(" >> ");
            tb->put_u64_dec(idx * esize);
          }
          tb->put_str(");\n");
          ctx.clear_adrp(rd);
        }
        return;
      }
    }
  }
  if ((w & 0xFFE0FC00u) == 0x4E001C00u) {
    // INS Vd.<Ts>[idx], Wn/Xn (general)
    const uint32_t imm5 = (w >> 16u) & 0x1Fu;
    if (imm5 != 0u) {
      const uint32_t tz = static_cast<uint32_t>(__builtin_ctz(imm5));
      if (tz <= 3u) {
        const uint32_t esize = 8u << tz;
        const uint32_t idx = imm5 >> (tz + 1u);
        const uint32_t bitpos = idx * esize;
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rd = w & 31u;
        const uint64_t emask = (esize == 64u) ? 0xFFFFFFFFFFFFFFFFULL : ((1ULL << esize) - 1ULL);
        if (!emit) {
          ctx.mark_gpr_read(rn);
          ctx.mark_q(rd);
          ctx.mark_fp_written_raw(rd);
          mark_neon_types(ctx, esize, false);
        } else if (tb) {
          rec();
          tb->put_str("    ");
          tb->put_reg_q(rd);
          tb->put_str(" = (");
          tb->put_reg_q(rd);
          tb->put_str(" & ~((uint128)0x");
          tb->put_u64_hex(emask, true);
          tb->put_str("ULL << ");
          tb->put_u64_dec(bitpos);
          tb->put_str(")) | ((uint128)(");
          tb->put_str(neon_utype(esize));
          tb->put_str(")");
          tb->put_reg_x(rn);
          tb->put_str(" << ");
          tb->put_u64_dec(bitpos);
          tb->put_str(");\n");
          emit_sync_q_to_d(tb, ctx, rd, esize == 64u);
        }
        return;
      }
    }
  }
  if ((w & 0xFFE08400u) == 0x6E000400u) {
    // INS Vd.<Ts>[idx1], Vn.<Ts>[idx2] (element)
    const uint32_t imm5 = (w >> 16u) & 0x1Fu;
    if (imm5 != 0u) {
      const uint32_t tz = static_cast<uint32_t>(__builtin_ctz(imm5));
      if (tz <= 3u) {
        const uint32_t esize = 8u << tz;
        const uint32_t dst_idx = imm5 >> (tz + 1u);
        const uint32_t src_idx = ((w >> 11u) & 0xFu) >> tz;
        const uint32_t dst_bit = dst_idx * esize;
        const uint32_t src_bit = src_idx * esize;
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rd = w & 31u;
        const uint64_t emask = (esize == 64u) ? 0xFFFFFFFFFFFFFFFFULL : ((1ULL << esize) - 1ULL);
        if (!emit) {
          if (esize == 32u || esize == 64u) {
            const int fw = (esize == 32u) ? 1 : 2;
            if (src_idx == 0u && (((ctx.fp_written | ctx.q_written) & (1u << rn)) == 0u)) {
              ctx.mark_fp_read(rn, fw);
              if (esize == 32u) ctx.fp_single_mask |= (1u << rn);
              else ctx.fp_double_mask |= (1u << rn);
            }
            if (dst_idx > 0u && (((ctx.fp_written | ctx.q_written) & (1u << rd)) == 0u)) {
              ctx.mark_fp_read(rd, fw);
              if (esize == 32u) ctx.fp_single_mask |= (1u << rd);
              else ctx.fp_double_mask |= (1u << rd);
            }
          }
          ctx.mark_q(rn);
          ctx.mark_q(rd);
          ctx.mark_fp_written_raw(rd);
          mark_neon_types(ctx, esize, false);
        } else if (tb) {
          rec();
          tb->put_str("    ");
          tb->put_reg_q(rd);
          tb->put_str(" = (");
          tb->put_reg_q(rd);
          tb->put_str(" & ~((uint128)0x");
          tb->put_u64_hex(emask, true);
          tb->put_str("ULL << ");
          tb->put_u64_dec(dst_bit);
          tb->put_str(")) | ((uint128)(");
          tb->put_str(neon_utype(esize));
          tb->put_str(")(");
          tb->put_reg_q(rn);
          if (src_bit > 0u) {
            tb->put_str(" >> ");
            tb->put_u64_dec(src_bit);
          }
          tb->put_str(") << ");
          tb->put_u64_dec(dst_bit);
          tb->put_str(");\n");
          emit_sync_q_to_d(tb, ctx, rd, esize == 64u);
        }
        return;
      }
    }
  }

  // Part 3.2: FCSEL (scalar FP conditional select)
  if ((w & 0xFF200C00u) == 0x1E200C00u) {
    const uint32_t ftype = (w >> 22u) & 3u;
    if (ftype <= 1u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t cond = (w >> 12u) & 0xFu;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (!emit) {
        const int fw = (ftype == 0u) ? 1 : 2;
        ctx.mark_fp_read(rn, fw);
        ctx.mark_fp_read(rm, fw);
        ctx.mark_fp_write(rd, fw);
        const uint32_t mask = (1u << rn) | (1u << rm) | (1u << rd);
        if (ftype == 0u) ctx.fp_single_mask |= mask;
        else ctx.fp_double_mask |= mask;
        if (cmp.valid && !cmp.is_fp) {
          const bool signed_cmp = (cond == 0xAu || cond == 0xBu || cond == 0xCu || cond == 0xDu);
          if (cmp.is32) {
            if (signed_cmp) ctx.uses_int32 = true;
            else ctx.uses_uint32 = true;
          } else {
            if (signed_cmp) ctx.uses_int64_t = true;
            else ctx.uses_uint64_t = true;
          }
        }
      } else if (tb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_d(rd);
        tb->put_str(" = ");
        emit_cond_expr(*tb, cond, cmp, &ctx);
        tb->put_str(" ? ");
        tb->put_reg_d(rn);
        tb->put_str(" : ");
        tb->put_reg_d(rm);
        tb->put_str(";\n");
        emit_sync_d_to_q(tb, ctx, rd, ftype == 1u);
      }
      return;
    }
  }

  // Part 3.6: FCCMP / FCCMPE (FP conditional compare)
  if ((w & 0xFF200C00u) == 0x1E200400u) {
    const uint32_t ftype = (w >> 22u) & 3u;
    if (ftype <= 1u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t cond = (w >> 12u) & 0xFu;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t nzcv_imm = w & 0xFu;
      if (!emit) {
        ctx.uses_nzcv = true;
        ctx.uses_uint32 = true;
        const int fw = (ftype == 0u) ? 1 : 2;
        ctx.mark_fp_read(rn, fw);
        ctx.mark_fp_read(rm, fw);
        const uint32_t mask = (1u << rn) | (1u << rm);
        if (ftype == 0u) ctx.fp_single_mask |= mask;
        else ctx.fp_double_mask |= mask;
        if (cmp.valid && !cmp.is_fp) {
          const bool signed_cmp = (cond == 0xAu || cond == 0xBu || cond == 0xCu || cond == 0xDu);
          if (cmp.is32) {
            if (signed_cmp) ctx.uses_int32 = true;
            else ctx.uses_uint32 = true;
          } else {
            if (signed_cmp) ctx.uses_int64_t = true;
            else ctx.uses_uint64_t = true;
          }
        }
      } else if (tb) {
        rec();
        tb->put_str("    if (");
        emit_cond_expr(*tb, cond, cmp, &ctx);
        tb->put_str(") { double __fa = ");
        tb->put_reg_d(rn);
        tb->put_str(", __fb = ");
        tb->put_reg_d(rm);
        tb->put_str("; __hex_nzcv = (__fa == __fb) ? 6u : ((__fa < __fb) ? 8u : ((__fa > __fb) ? 2u : 3u)); } else { __hex_nzcv = ");
        tb->put_u64_dec(nzcv_imm);
        tb->put_str("u; }\n");
      }
      cmp = make_nzcv_cmp(false);
      return;
    }
  }

  // Part 3.3: Vector & Scalar-by-element FMUL / FMLA / FMLS
  if ((w & 0xBF800400u) == 0x0F800000u || (w & 0xFF800400u) == 0x5F800000u) {
    const uint32_t opc4 = (w >> 12u) & 0xFu;
    const bool is_scalar_elem = ((w & 0xFF800400u) == 0x5F800000u);
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_double = ((w >> 22u) & 1u) != 0u;
    const uint32_t L = (w >> 21u) & 1u;
    const uint32_t H = (w >> 11u) & 1u;
    if ((opc4 == 1u || opc4 == 5u || opc4 == 9u) && !(is_double && L != 0u) && (is_scalar_elem || is_128 || !is_double)) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t idx = is_double ? H : ((H << 1u) | L);
      const uint32_t esize = is_double ? 64u : 32u;
      if (is_scalar_elem) {
        if (!emit) {
          const int fw = is_double ? 2 : 1;
          ctx.mark_fp_read(rn, fw);
          if (opc4 != 9u) ctx.mark_fp_read(rd, fw);
          if (idx == 0u && (((ctx.fp_written | ctx.q_written) & (1u << rm)) == 0u)) {
            ctx.mark_fp_read(rm, fw);
            if (is_double) ctx.fp_double_mask |= (1u << rm);
            else ctx.fp_single_mask |= (1u << rm);
          }
          ctx.mark_fp_write(rd, is_double ? 2 : 1);
          ctx.mark_q(rm);
          ctx.uses_fp_bitcast = true;
          mark_neon_types(ctx, esize, false);
          if (is_double) ctx.fp_double_mask |= (1u << rn) | (1u << rd);
          else ctx.fp_single_mask |= (1u << rn) | (1u << rd);
        } else if (tb) {
          rec();
          const char* ut = is_double ? "uint64_t" : "uint32_t";
          const char* to_f = is_double ? "__hex_u64_to_f64" : "__hex_u32_to_f32";
          tb->put_str("    { double __e = (double)");
          tb->put_str(to_f);
          tb->put_str("((");
          tb->put_str(ut);
          tb->put_str(")(");
          tb->put_reg_q(rm);
          if (idx > 0u) { tb->put_str(" >> "); tb->put_u64_dec(idx * esize); }
          tb->put_str(")); ");
          tb->put_reg_d(rd);
          if (opc4 == 9u) {
            tb->put_str(" = ");
            tb->put_reg_d(rn);
            tb->put_str(" * __e; }\n");
          } else {
            tb->put_str(" = ");
            tb->put_reg_d(rd);
            tb->put_str(opc4 == 1u ? " + (" : " - (");
            tb->put_reg_d(rn);
            tb->put_str(" * __e); }\n");
          }
          emit_sync_d_to_q(tb, ctx, rd, is_double);
        }
      } else {
        const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
        if (!emit) {
          if (idx == 0u && (((ctx.fp_written | ctx.q_written) & (1u << rm)) == 0u)) {
            ctx.mark_fp_read(rm, is_double ? 2 : 1);
            if (is_double) ctx.fp_double_mask |= (1u << rm);
            else ctx.fp_single_mask |= (1u << rm);
          }
          ctx.mark_q(rn);
          ctx.mark_q(rm);
          ctx.mark_q(rd);
          ctx.mark_fp_written_raw(rd);
          ctx.uses_fp_bitcast = true;
          mark_neon_types(ctx, esize, false);
        } else if (tb) {
          rec();
          const char* ft = is_double ? "double" : "float";
          const char* ut = is_double ? "uint64_t" : "uint32_t";
          const char* to_f = is_double ? "__hex_u64_to_f64" : "__hex_u32_to_f32";
          const char* to_u = is_double ? "__hex_f64_to_u64" : "__hex_f32_to_u32";
          tb->put_str("    { ");
          tb->put_str(ft);
          tb->put_str(" __e = ");
          tb->put_str(to_f);
          tb->put_str("((");
          tb->put_str(ut);
          tb->put_str(")(");
          tb->put_reg_q(rm);
          if (idx > 0u) { tb->put_str(" >> "); tb->put_u64_dec(idx * esize); }
          tb->put_str(")); uint128 __vr = 0; for (int __k = 0; __k < ");
          tb->put_u64_dec(lanes);
          tb->put_str("; ++__k) { ");
          tb->put_str(ft);
          tb->put_str(" __a = ");
          tb->put_str(to_f);
          tb->put_str("((");
          tb->put_str(ut);
          tb->put_str(")(");
          tb->put_reg_q(rn);
          tb->put_str(" >> (__k * ");
          tb->put_u64_dec(esize);
          tb->put_str("))); ");
          if (opc4 == 9u) {
            tb->put_str("__vr |= (uint128)");
            tb->put_str(to_u);
            tb->put_str("(__a * __e) << (__k * ");
          } else {
            tb->put_str(ft);
            tb->put_str(" __acc = ");
            tb->put_str(to_f);
            tb->put_str("((");
            tb->put_str(ut);
            tb->put_str(")(");
            tb->put_reg_q(rd);
            tb->put_str(" >> (__k * ");
            tb->put_u64_dec(esize);
            tb->put_str("))); __vr |= (uint128)");
            tb->put_str(to_u);
            tb->put_str(opc4 == 1u ? "(__acc + __a * __e) << (__k * " : "(__acc - __a * __e) << (__k * ");
          }
          tb->put_u64_dec(esize);
          tb->put_str("); } ");
          tb->put_reg_q(rd);
          tb->put_str(" = __vr; }\n");
          emit_sync_q_to_d(tb, ctx, rd, is_double);
        }
      }
      return;
    }
  }

  // Part 3.4: SMULH / UMULH (64x64->128 high half)
  if ((w & 0xFFE0FC00u) == 0x9B407C00u || (w & 0xFFE0FC00u) == 0x9BC07C00u) {
    const bool is_u = ((w >> 23u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    if (!emit) {
      ctx.mark_gpr_read(rn);
      ctx.mark_gpr_read(rm);
      if (rd < 31u) ctx.mark_gpr_write(rd, true);
      ctx.uses_uint128 = true;
      ctx.uses_uint64_t = true;
      if (!is_u) ctx.uses_int64_t = true;
    } else if (tb && rd < 31u) {
      rec();
      tb->put_str("    ");
      tb->put_reg_x(rd);
      if (is_u) {
        tb->put_str(" = (uint64)(((uint128)(uint64_t)");
        tb->put_reg_x(rn);
        tb->put_str(" * (uint128)(uint64_t)");
        tb->put_reg_x(rm);
        tb->put_str(") >> 64);\n");
      } else {
        tb->put_str(" = (uint64)(((__int128)(int64_t)");
        tb->put_reg_x(rn);
        tb->put_str(" * (__int128)(int64_t)");
        tb->put_reg_x(rm);
        tb->put_str(") >> 64);\n");
      }
      ctx.clear_adrp(rd);
    }
    return;
  }

  // Part 3.5a: Fixed-point SCVTF / UCVTF / FCVTZS / FCVTZU (GPR <-> FP)
  if ((w & 0x5F200000u) == 0x1E000000u) {
    const bool is64_int = ((w >> 31u) & 1u) != 0u;
    const uint32_t ftype = (w >> 22u) & 3u;
    const uint32_t rmode = (w >> 19u) & 3u;
    const uint32_t opcode = (w >> 16u) & 7u;
    const uint32_t scale = (w >> 10u) & 0x3Fu;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t fbits = 64u - scale;
    const bool valid_fix = (ftype <= 1u) && (fbits >= 1u) && (is64_int || fbits <= 32u) &&
                           ((rmode == 0u && (opcode == 2u || opcode == 3u)) ||
                            (rmode == 3u && (opcode == 0u || opcode == 1u)));
    if (valid_fix) {
      const bool to_fp = (opcode == 2u || opcode == 3u);
      const bool is_u = (opcode == 1u || opcode == 3u);
      if (!emit) {
        if (to_fp) {
          ctx.mark_gpr_read(rn);
          ctx.mark_fp_write(rd, ftype == 0u ? 1 : 2);
          if (ftype == 0u) ctx.fp_single_mask |= (1u << rd);
          else ctx.fp_double_mask |= (1u << rd);
        } else {
          ctx.mark_fp_read(rn, ftype == 0u ? 1 : 2);
          if (rd < 31u) ctx.mark_gpr_write(rd, is64_int);
        }
        ctx.uses_int64_t = true;
        ctx.uses_uint64_t = true;
        ctx.uses_int32 = true;
        ctx.uses_uint32 = true;
      } else if (tb) {
        rec();
        tb->put_str("    ");
        if (to_fp) {
          tb->put_reg_d(rd);
          if (is_u) tb->put_str(is64_int ? " = (double)(uint64_t)" : " = (double)(uint32_t)");
          else tb->put_str(is64_int ? " = (double)(int64_t)" : " = (double)(int32_t)");
          tb->put_reg_x(rn);
          if (fbits == 64u) {
            tb->put_str(" / 18446744073709551616.0;\n");
          } else {
            tb->put_str(" / (double)(1ULL << ");
            tb->put_u64_dec(fbits);
            tb->put_str(");\n");
          }
          emit_sync_d_to_q(tb, ctx, rd, ftype == 1u);
        } else if (rd < 31u) {
          tb->put_reg_x(rd);
          if (is64_int) tb->put_str(is_u ? " = (uint64)(" : " = (uint64)(int64_t)(");
          else tb->put_str(is_u ? " = (uint32_t)(" : " = (uint32_t)(int64_t)(");
          tb->put_reg_d(rn);
          if (fbits == 64u) {
            tb->put_str(" * 18446744073709551616.0);\n");
          } else {
            tb->put_str(" * (double)(1ULL << ");
            tb->put_u64_dec(fbits);
            tb->put_str("));\n");
          }
          ctx.clear_adrp(rd);
        }
      }
      return;
    }
  }

  // Part 3.7: BFM (BFI / BFXIL)
  if ((w & 0x7F800000u) == 0x33000000u && (((w >> 22u) & 1u) == ((w >> 31u) & 1u))) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t immr = (w >> 16u) & 0x3Fu;
    const uint32_t imms = (w >> 10u) & 0x3Fu;
    const uint32_t width = is64 ? 64u : 32u;
    if (is64 || (immr < 32u && imms < 32u)) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (!emit) {
        ctx.mark_gpr_read(rn);
        if (rd < 31u) {
          ctx.mark_gpr_read(rd);
          ctx.mark_gpr_write(rd, is64);
        }
        ctx.uses_uint32 = true;
        ctx.uses_uint64_t = true;
      } else if (tb && rd < 31u) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rd);
        tb->put_str(" = ");
        if (!is64) tb->put_str("(uint32_t)(");
        if (imms >= immr) {
          const uint32_t bits = imms - immr + 1u;
          const uint64_t mask = (bits >= 64u) ? ~0ULL : ((1ULL << bits) - 1ULL);
          tb->put_str("((");
          tb->put_reg_x(rd);
          tb->put_str(" & ~0x");
          tb->put_u64_hex(mask, true);
          tb->put_str("ULL) | ((");
          tb->put_reg_x(rn);
          tb->put_str(" >> ");
          tb->put_u64_dec(immr);
          tb->put_str(") & 0x");
          tb->put_u64_hex(mask, true);
          tb->put_str("ULL))");
        } else {
          const uint32_t lsb = (width - immr) & (width - 1u);
          const uint32_t bits = imms + 1u;
          const uint64_t mask = (bits >= 64u) ? ~0ULL : ((1ULL << bits) - 1ULL);
          const uint64_t ins_mask = mask << lsb;
          tb->put_str("((");
          tb->put_reg_x(rd);
          tb->put_str(" & ~0x");
          tb->put_u64_hex(ins_mask, true);
          tb->put_str("ULL) | ((");
          tb->put_reg_x(rn);
          tb->put_str(" & 0x");
          tb->put_u64_hex(mask, true);
          tb->put_str("ULL) << ");
          tb->put_u64_dec(lsb);
          tb->put_str("))");
        }
        if (!is64) tb->put_char(')');
        tb->put_str(";\n");
        ctx.clear_adrp(rd);
      }
      return;
    }
  }

  // Part 3.8: EXTR / ROR (immediate)
  if ((w & 0x7FA00000u) == 0x13800000u && (((w >> 22u) & 1u) == ((w >> 31u) & 1u))) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t lsb = (w >> 10u) & 0x3Fu;
    if (is64 || lsb < 32u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t width = is64 ? 64u : 32u;
      if (!emit) {
        ctx.mark_gpr_read(rn);
        ctx.mark_gpr_read(rm);
        if (rd < 31u) ctx.mark_gpr_write(rd, is64);
        ctx.uses_uint32 = true;
        ctx.uses_uint64_t = true;
      } else if (tb && rd < 31u) {
        rec();
        tb->put_str("    ");
        tb->put_reg_x(rd);
        tb->put_str(" = ");
        if (lsb == 0u) {
          if (!is64) tb->put_str("(uint32_t)");
          tb->put_reg_x(rm);
        } else {
          tb->put_str(is64 ? "(((uint64_t)" : "(((uint32_t)");
          tb->put_reg_x(rm);
          tb->put_str(" >> ");
          tb->put_u64_dec(lsb);
          tb->put_str(is64 ? ") | ((uint64_t)" : ") | ((uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str(" << ");
          tb->put_u64_dec(width - lsb);
          tb->put_str("))");
        }
        tb->put_str(";\n");
        ctx.clear_adrp(rd);
      }
      return;
    }
  }

  // Part 3.9: LD1R..LD4R (AdvSIMD load single structure and replicate)
  if ((w & 0xBF40D000u) == 0x0D40C000u && (((w >> 23u) & 1u) != 0u || ((w >> 16u) & 31u) == 0u)) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_post = ((w >> 23u) & 1u) != 0u;
    const uint32_t op21 = (w >> 21u) & 1u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t opc = (w >> 13u) & 7u;
    const uint32_t sz = (w >> 10u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;
    const uint32_t struct_n = ((op21 << 1u) | (opc & 1u)) + 1u;
    if (is_128 || sz < 3u) {
      const uint32_t esize = 8u << sz;
      const uint32_t ebytes = esize / 8u;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.uses_uintptr = true;
        if (rn == 31u) ctx.uses_sp = true;
        else {
          ctx.mark_gpr_read(rn);
          if (is_post) ctx.mark_gpr_write(rn);
        }
        if (is_post && rm < 31u) ctx.mark_gpr_read(rm);
        for (uint32_t r = 0u; r < struct_n; ++r) {
          const uint32_t rg = (rt + r) & 31u;
          ctx.mark_q(rg);
          ctx.mark_fp_written_raw(rg);
        }
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        const char* ut = neon_utype(esize);
        rec();
        tb->put_str("    { ");
        for (uint32_t r = 0u; r < struct_n; ++r) {
          tb->put_str(ut);
          tb->put_str(" __v");
          tb->put_u64_dec(r);
          tb->put_str(" = *(");
          tb->put_str(ut);
          tb->put_str(" *)((uintptr_t)");
          tb->put_reg_x_or_sp(rn);
          if (r > 0u) {
            tb->put_str(" + ");
            tb->put_u64_dec(r * ebytes);
          }
          tb->put_str("); ");
        }
        for (uint32_t r = 0u; r < struct_n; ++r) {
          const uint32_t rg = (rt + r) & 31u;
          tb->put_str("uint128 __vr");
          tb->put_u64_dec(r);
          tb->put_str(" = 0; for (int __k = 0; __k < ");
          tb->put_u64_dec(lanes);
          tb->put_str("; ++__k) __vr");
          tb->put_u64_dec(r);
          tb->put_str(" |= (uint128)__v");
          tb->put_u64_dec(r);
          tb->put_str(" << (__k * ");
          tb->put_u64_dec(esize);
          tb->put_str("); ");
          tb->put_reg_q(rg);
          tb->put_str(" = __vr");
          tb->put_u64_dec(r);
          tb->put_str("; ");
        }
        tb->put_str("}\n");
        for (uint32_t r = 0u; r < struct_n; ++r) {
          emit_sync_q_to_d(tb, ctx, (rt + r) & 31u, esize == 64u);
        }
        if (is_post) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(" = ");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(" + ");
          if (rm == 31u) tb->put_u64_dec(struct_n * ebytes);
          else tb->put_reg_x(rm);
          tb->put_str(";\n");
          if (rn < 31u) ctx.clear_adrp(rn);
        }
      }
      return;
    }
  }

  // Part 3.9a/b: Single-structure LD1..4 / ST1..4 {vt.<T>}[index], [xn] (no-offset & post-index)
  if ((w & 0xBF000000u) == 0x0D000000u && (((w >> 23u) & 1u) != 0u || ((w >> 16u) & 31u) == 0u)) {
    const uint32_t q = (w >> 30u) & 1u;
    const bool is_post = ((w >> 23u) & 1u) != 0u;
    const bool is_load = ((w >> 22u) & 1u) != 0u;
    const uint32_t op21 = (w >> 21u) & 1u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t opc = (w >> 13u) & 7u;
    const uint32_t s = (w >> 12u) & 1u;
    const uint32_t sz = (w >> 10u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;
    const uint32_t opc_even = opc & 6u;
    const uint32_t struct_n = ((op21 << 1u) | (opc & 1u)) + 1u;
    uint32_t esize = 0u;
    uint32_t idx = 0u;
    if (opc_even == 0u) {
      esize = 8u;
      idx = (q << 3u) | (s << 2u) | sz;
    } else if (opc_even == 2u && (sz & 1u) == 0u) {
      esize = 16u;
      idx = (q << 2u) | (s << 1u) | (sz >> 1u);
    } else if (opc_even == 4u && sz == 0u) {
      esize = 32u;
      idx = (q << 1u) | s;
    } else if (opc_even == 4u && sz == 1u && s == 0u) {
      esize = 64u;
      idx = q;
    }
    if (esize != 0u) {
      const uint32_t ebytes = esize / 8u;
      if (!emit) {
        ctx.uses_uintptr = true;
        if (rn == 31u) ctx.uses_sp = true;
        else {
          ctx.mark_gpr_read(rn);
          if (is_post) ctx.mark_gpr_write(rn);
        }
        if (is_post && rm < 31u) ctx.mark_gpr_read(rm);
        for (uint32_t r = 0u; r < struct_n; ++r) {
          const uint32_t rg = (rt + r) & 31u;
          ctx.mark_q(rg);
          if (is_load) ctx.mark_fp_written_raw(rg);
        }
        mark_neon_types(ctx, esize, false);
        if (esize == 64u) ctx.uses_uint64_t = true;
      } else if (tb) {
        const char* ut = neon_utype(esize);
        rec();
        if (is_load) {
          tb->put_str("    { uint128 __mask = ~((uint128)");
          if (esize == 64u) tb->put_str("0xFFFFFFFFFFFFFFFFULL");
          else if (esize == 32u) tb->put_str("0xFFFFFFFFu");
          else if (esize == 16u) tb->put_str("0xFFFFu");
          else tb->put_str("0xFFu");
          if (idx > 0u) {
            tb->put_str(" << ");
            tb->put_u64_dec(idx * esize);
          }
          tb->put_str("); ");
          for (uint32_t r = 0u; r < struct_n; ++r) {
            const uint32_t rg = (rt + r) & 31u;
            tb->put_str(ut);
            tb->put_str(" __v");
            tb->put_u64_dec(r);
            tb->put_str(" = *(");
            tb->put_str(ut);
            tb->put_str(" *)((uintptr_t)");
            tb->put_reg_x_or_sp(rn);
            if (r > 0u) {
              tb->put_str(" + ");
              tb->put_u64_dec(r * ebytes);
            }
            tb->put_str("); ");
            tb->put_reg_q(rg);
            tb->put_str(" = (");
            tb->put_reg_q(rg);
            tb->put_str(" & __mask) | ((uint128)__v");
            tb->put_u64_dec(r);
            if (idx > 0u) {
              tb->put_str(" << ");
              tb->put_u64_dec(idx * esize);
            }
            tb->put_str("); ");
          }
          tb->put_str("}\n");
          for (uint32_t r = 0u; r < struct_n; ++r) {
            emit_sync_q_to_d(tb, ctx, (rt + r) & 31u, esize == 64u);
          }
        } else {
          for (uint32_t r = 0u; r < struct_n; ++r) {
            if (r > 0u) rec();
            const uint32_t rg = (rt + r) & 31u;
            tb->put_str("    ");
            emit_mem_deref_typed(*tb, ut, rn, static_cast<int64_t>(r * ebytes));
            tb->put_str(" = (");
            tb->put_str(ut);
            tb->put_str(")(");
            tb->put_reg_q(rg);
            if (idx > 0u) {
              tb->put_str(" >> ");
              tb->put_u64_dec(idx * esize);
            }
            tb->put_str(");\n");
          }
        }
        if (is_post) {
          rec();
          tb->put_str("    ");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(" = ");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(" + ");
          if (rm == 31u) tb->put_u64_dec(struct_n * ebytes);
          else tb->put_reg_x(rm);
          tb->put_str(";\n");
          if (rn < 31u) ctx.clear_adrp(rn);
        }
      }
      return;
    }
  }

  // Part 3.9: LD1 / ST1 (1..4 regs) & multi-structure LD2/LD3/LD4/ST2/ST3/ST4 (interleaved)
  if ((w & 0xBFBF0000u) == 0x0C000000u || (w & 0xBFA00000u) == 0x0C800000u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const bool is_post = ((w >> 23u) & 1u) != 0u;
    const bool is_load = ((w >> 22u) & 1u) != 0u;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t opc = (w >> 12u) & 0xFu;
    const uint32_t sz = (w >> 10u) & 3u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;
    uint32_t nregs = 0u;
    uint32_t struct_n = 0u;
    if (opc == 7u) nregs = 1u;
    else if (opc == 10u) nregs = 2u;
    else if (opc == 6u) nregs = 3u;
    else if (opc == 2u) nregs = 4u;
    else if (opc == 8u) struct_n = 2u;
    else if (opc == 4u) struct_n = 3u;
    else if (opc == 0u) struct_n = 4u;
    if (nregs > 0u || (struct_n > 0u && (is_128 || sz < 3u))) {
      const uint32_t rbytes = is_128 ? 16u : 8u;
      if (!emit) {
        ctx.uses_uintptr = true;
        if (rn == 31u) ctx.uses_sp = true;
        else {
          ctx.mark_gpr_read(rn);
          if (is_post) ctx.mark_gpr_write(rn);
        }
        if (is_post && rm < 31u) ctx.mark_gpr_read(rm);
        if (struct_n > 0u) {
          for (uint32_t r = 0u; r < struct_n; ++r) {
            const uint32_t rg = (rt + r) & 31u;
            ctx.mark_q(rg);
            if (is_load) ctx.mark_fp_written_raw(rg);
          }
          mark_neon_types(ctx, 8u << sz, false);
        } else {
          if (!is_128) ctx.uses_uint64_t = true;
          for (uint32_t r = 0u; r < nregs; ++r) {
            const uint32_t rg = (rt + r) & 31u;
            ctx.mark_q(rg);
            if (is_load) ctx.mark_fp_written_raw(rg);
          }
        }
      } else if (tb) {
        if (struct_n > 0u) {
          const uint32_t esize = 8u << sz;
          const uint32_t ebytes = esize / 8u;
          const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
          const char* ut = neon_utype(esize);
          rec();
          if (is_load) {
            tb->put_str("    { uint128 ");
            for (uint32_t r = 0u; r < struct_n; ++r) {
              if (r > 0u) tb->put_str(", ");
              tb->put_str("__v");
              tb->put_u64_dec(r);
              tb->put_str(" = 0");
            }
            tb->put_str("; for (int __k = 0; __k < ");
            tb->put_u64_dec(lanes);
            tb->put_str("; ++__k) { ");
            for (uint32_t r = 0u; r < struct_n; ++r) {
              tb->put_str("__v");
              tb->put_u64_dec(r);
              tb->put_str(" |= (uint128)(*(");
              tb->put_str(ut);
              tb->put_str(" *)((");
              tb->put_reg_x_or_sp(rn);
              tb->put_str(") + (__k * ");
              tb->put_u64_dec(struct_n);
              if (r > 0u) {
                tb->put_str(" + ");
                tb->put_u64_dec(r);
              }
              tb->put_str(") * ");
              tb->put_u64_dec(ebytes);
              tb->put_str(")) << (__k * ");
              tb->put_u64_dec(esize);
              tb->put_str("); ");
            }
            tb->put_str("} ");
            for (uint32_t r = 0u; r < struct_n; ++r) {
              tb->put_reg_q((rt + r) & 31u);
              tb->put_str(" = __v");
              tb->put_u64_dec(r);
              tb->put_str("; ");
            }
            tb->put_str("}\n");
            for (uint32_t r = 0u; r < struct_n; ++r) {
              emit_sync_q_to_d(tb, ctx, (rt + r) & 31u, sz == 3u);
            }
          } else {
            tb->put_str("    for (int __k = 0; __k < ");
            tb->put_u64_dec(lanes);
            tb->put_str("; ++__k) { ");
            for (uint32_t r = 0u; r < struct_n; ++r) {
              tb->put_str("*(");
              tb->put_str(ut);
              tb->put_str(" *)((");
              tb->put_reg_x_or_sp(rn);
              tb->put_str(") + (__k * ");
              tb->put_u64_dec(struct_n);
              if (r > 0u) {
                tb->put_str(" + ");
                tb->put_u64_dec(r);
              }
              tb->put_str(") * ");
              tb->put_u64_dec(ebytes);
              tb->put_str(") = (");
              tb->put_str(ut);
              tb->put_str(")(");
              tb->put_reg_q((rt + r) & 31u);
              tb->put_str(" >> (__k * ");
              tb->put_u64_dec(esize);
              tb->put_str(")); ");
            }
            tb->put_str("}\n");
          }
        } else {
          for (uint32_t r = 0u; r < nregs; ++r) {
            const uint32_t rg = (rt + r) & 31u;
            const int64_t off = static_cast<int64_t>(r * rbytes);
            rec();
            tb->put_str("    ");
            if (is_load) {
              tb->put_reg_q(rg);
              tb->put_str(is_128 ? " = " : " = (uint128)");
              emit_mem_deref_typed(*tb, is_128 ? "uint128" : "uint64_t", rn, off);
              tb->put_str(";\n");
              emit_sync_q_to_d(tb, ctx, rg, sz == 3u);
            } else {
              emit_mem_deref_typed(*tb, is_128 ? "uint128" : "uint64_t", rn, off);
              tb->put_str(is_128 ? " = " : " = (uint64_t)");
              tb->put_reg_q(rg);
              tb->put_str(";\n");
            }
          }
        }
        if (is_post) {
          const uint32_t total_bytes = ((struct_n > 0u) ? struct_n : nregs) * rbytes;
          rec();
          tb->put_str("    ");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(" = ");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(" + ");
          if (rm == 31u) tb->put_u64_dec(total_bytes);
          else tb->put_reg_x(rm);
          tb->put_str(";\n");
          if (rn < 31u) ctx.clear_adrp(rn);
        }
      }
      return;
    }
  }

  // Part 3.10a: 1-source GPR RBIT / REV16 / REV32 / REV / CLZ / CLS
  if ((w & 0x7FFFC000u) == 0x5AC00000u) {
    const bool is64 = ((w >> 31u) & 1u) != 0u;
    const uint32_t opc = (w >> 10u) & 0x3Fu;
    if (opc <= 5u && !(!is64 && opc == 3u)) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (!emit) {
        ctx.mark_gpr_read(rn);
        if (rd < 31u) ctx.mark_gpr_write(rd, is64);
        ctx.uses_uint32 = true;
        ctx.uses_uint64_t = true;
      } else if (tb && rd < 31u) {
        rec();
        if (opc == 0u) {
          // RBIT
          const uint32_t width = is64 ? 64u : 32u;
          tb->put_str(is64 ? "    { uint64_t __rb = 0, __rv = (uint64_t)" : "    { uint32_t __rb = 0, __rv = (uint32_t)");
          tb->put_reg_x(rn);
          tb->put_str("; for (int __k = 0; __k < ");
          tb->put_u64_dec(width);
          tb->put_str("; ++__k) __rb = (__rb << 1) | ((__rv >> __k) & 1u); ");
          tb->put_reg_x(rd);
          tb->put_str(" = __rb; }\n");
        } else if (opc == 1u) {
          // REV16
          if (is64) {
            tb->put_str("    { uint64_t __rv = (uint64_t)");
            tb->put_reg_x(rn);
            tb->put_str("; ");
            tb->put_reg_x(rd);
            tb->put_str(" = ((__rv & 0x00FF00FF00FF00FFULL) << 8) | ((__rv >> 8) & 0x00FF00FF00FF00FFULL); }\n");
          } else {
            tb->put_str("    { uint32_t __rv = (uint32_t)");
            tb->put_reg_x(rn);
            tb->put_str("; ");
            tb->put_reg_x(rd);
            tb->put_str(" = ((__rv & 0x00FF00FFu) << 8) | ((__rv >> 8) & 0x00FF00FFu); }\n");
          }
        } else if (opc == 2u) {
          // REV (32-bit) or REV32 (64-bit)
          if (is64) {
            tb->put_str("    { uint64_t __rv = (uint64_t)");
            tb->put_reg_x(rn);
            tb->put_str("; ");
            tb->put_reg_x(rd);
            tb->put_str(" = ((uint64_t)__builtin_bswap32((uint32_t)__rv)) | ((uint64_t)__builtin_bswap32((uint32_t)(__rv >> 32)) << 32); }\n");
          } else {
            tb->put_str("    ");
            tb->put_reg_x(rd);
            tb->put_str(" = (uint32_t)__builtin_bswap32((uint32_t)");
            tb->put_reg_x(rn);
            tb->put_str(");\n");
          }
        } else if (opc == 3u) {
          // REV (64-bit)
          tb->put_str("    ");
          tb->put_reg_x(rd);
          tb->put_str(" = __builtin_bswap64((uint64_t)");
          tb->put_reg_x(rn);
          tb->put_str(");\n");
        } else if (opc == 4u) {
          // CLZ
          tb->put_str("    ");
          tb->put_reg_x(rd);
          if (is64) {
            tb->put_str(" = ((uint64_t)");
            tb->put_reg_x(rn);
            tb->put_str(" == 0ULL) ? 64ULL : (uint64)__builtin_clzll((uint64_t)");
            tb->put_reg_x(rn);
            tb->put_str(");\n");
          } else {
            tb->put_str(" = ((uint32_t)");
            tb->put_reg_x(rn);
            tb->put_str(" == 0u) ? 32u : (uint32_t)__builtin_clz((uint32_t)");
            tb->put_reg_x(rn);
            tb->put_str(");\n");
          }
        } else {
          // CLS
          if (is64) {
            tb->put_str("    { uint64_t __v = (uint64_t)");
            tb->put_reg_x(rn);
            tb->put_str("; uint64_t __x = __v ^ (__v >> 1); ");
            tb->put_reg_x(rd);
            tb->put_str(" = ((__x & 0x7FFFFFFFFFFFFFFFULL) == 0ULL) ? 63ULL : (uint64)(__builtin_clzll(__x & 0x7FFFFFFFFFFFFFFFULL) - 1); }\n");
          } else {
            tb->put_str("    { uint32_t __v = (uint32_t)");
            tb->put_reg_x(rn);
            tb->put_str("; uint32_t __x = __v ^ (__v >> 1); ");
            tb->put_reg_x(rd);
            tb->put_str(" = ((__x & 0x7FFFFFFFu) == 0u) ? 31u : (uint32_t)(__builtin_clz(__x & 0x7FFFFFFFu) - 1); }\n");
          }
        }
        ctx.clear_adrp(rd);
      }
      return;
    }
  }

  // Part 3.10b: Vector CNT (.8b/.16b), UADDLV, ZIP1/ZIP2
  if ((w & 0xBFFFFC00u) == 0x0E205800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t lanes = is_128 ? 16u : 8u;
    if (!emit) {
      ctx.mark_q(rn); ctx.mark_q(rd);
      ctx.mark_fp_written_raw(rd);
      ctx.uses_uint8 = true;
    } else if (tb) {
      rec();
      tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
      tb->put_u64_dec(lanes);
      tb->put_str("; ++__k) __vr |= (uint128)(uint8_t)__builtin_popcount((uint8_t)(");
      tb->put_reg_q(rn);
      tb->put_str(" >> (__k * 8))) << (__k * 8); ");
      tb->put_reg_q(rd);
      tb->put_str(" = __vr; }\n");
      emit_sync_q_to_d(tb, ctx, rd);
    }
    return;
  }
  if ((w & 0xBF3FFC00u) == 0x2E303800u) {
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    if (sz <= 2u && (is_128 || sz < 2u)) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        ctx.uses_uint64_t = true;
        ctx.neon_helper_mask |= (1u << 9);
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        tb->put_str("    ");
        tb->put_reg_q(rd);
        tb->put_str(" = (uint128)__hex_vaddlv(");
        tb->put_reg_q(rn); tb->put_str(", ");
        tb->put_u64_dec(lanes); tb->put_str(", ");
        tb->put_u64_dec(esize); tb->put_str(");\n");
        emit_sync_q_to_d(tb, ctx, rd, sz == 2u);
      }
      return;
    }
  }
  if ((w & 0xBF20BC00u) == 0x0E003800u) {
    // ZIP1 (bit 14 == 0) / ZIP2 (bit 14 == 1)
    const bool is_128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    if (is_128 || sz < 3u) {
      const bool is_zip2 = ((w >> 14u) & 1u) != 0u;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t esize = 8u << sz;
      const uint32_t lanes = (is_128 ? 128u : 64u) / esize;
      const uint32_t half = lanes / 2u;
      const uint32_t base = is_zip2 ? half : 0u;
      if (!emit) {
        ctx.mark_q(rn); ctx.mark_q(rm); ctx.mark_q(rd);
        ctx.mark_fp_written_raw(rd);
        mark_neon_types(ctx, esize, false);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(esize);
        tb->put_str("    { uint128 __vr = 0; for (int __k = 0; __k < ");
        tb->put_u64_dec(half);
        tb->put_str("; ++__k) { __vr |= (uint128)(");
        tb->put_str(ut);
        tb->put_str(")(");
        tb->put_reg_q(rn);
        tb->put_str(" >> ((");
        tb->put_u64_dec(base);
        tb->put_str(" + __k) * ");
        tb->put_u64_dec(esize);
        tb->put_str(")) << ((__k * 2) * ");
        tb->put_u64_dec(esize);
        tb->put_str("); __vr |= (uint128)(");
        tb->put_str(ut);
        tb->put_str(")(");
        tb->put_reg_q(rm);
        tb->put_str(" >> ((");
        tb->put_u64_dec(base);
        tb->put_str(" + __k) * ");
        tb->put_u64_dec(esize);
        tb->put_str(")) << ((__k * 2 + 1) * ");
        tb->put_u64_dec(esize);
        tb->put_str("); } ");
        tb->put_reg_q(rd);
        tb->put_str(" = __vr; }\n");
        emit_sync_q_to_d(tb, ctx, rd, sz == 3u);
      }
      return;
    }
  }

  // Part 3.11: LDR (literal) PC-relative load (GPR & FP/SIMD, excluding PRFM literal)
  if ((w & 0x3B000000u) == 0x18000000u) {
    const uint32_t opc = (w >> 30u) & 3u;
    const bool is_fp = ((w >> 26u) & 1u) != 0u;
    if (opc <= 2u) {
      const uint32_t rt = w & 31u;
      const int64_t delta = sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL;
      const uint64_t target = pc + static_cast<uint64_t>(delta);
      if (!emit) {
        ctx.add_global(target, is_fp && opc == 2u);
        if (is_fp) {
          if (opc == 2u) { ctx.mark_q_write(rt); ctx.uses_uintptr = true; }
          else {
            ctx.mark_fp_write(rt, opc == 0u ? 1 : 2);
            ctx.uses_fp_bitcast = true;
            ctx.uses_uint32 = true;
            ctx.uses_uint64_t = true;
            if (opc == 0u) ctx.fp_single_mask |= (1u << rt);
            else ctx.fp_double_mask |= (1u << rt);
          }
        } else {
          if (rt < 31u) ctx.mark_gpr_write(rt, opc != 0u);
          if (opc == 0u) ctx.uses_uint32 = true;
          else if (opc == 2u) { ctx.uses_int32 = true; ctx.uses_int64_t = true; }
        }
      } else if (tb) {
        rec();
        tb->put_str("    ");
        if (is_fp) {
          if (opc == 2u) {
            tb->put_reg_q(rt);
            tb->put_str(" = *(uint128 *)((&global_");
            tb->put_u64_hex(target, true);
            tb->put_str("));\n");
            emit_sync_q_to_d(tb, ctx, rt);
          } else {
            tb->put_reg_d(rt);
            if (opc == 0u) {
              tb->put_str(" = (double)__hex_u32_to_f32((uint32_t)global_");
              tb->put_u64_hex(target, true);
              tb->put_str(");\n");
            } else {
              tb->put_str(" = __hex_u64_to_f64(global_");
              tb->put_u64_hex(target, true);
              tb->put_str(");\n");
            }
            emit_sync_d_to_q(tb, ctx, rt, opc == 1u);
          }
        } else if (rt == 31u) {
          tb->put_str("(void)global_");
          tb->put_u64_hex(target, true);
          tb->put_str(";\n");
        } else {
          tb->put_reg_x(rt);
          tb->put_str(opc == 0u ? " = (uint32_t)global_" : (opc == 2u ? " = (uint64)(int64_t)(int32_t)global_" : " = global_"));
          tb->put_u64_hex(target, true);
          tb->put_str(";\n");
          ctx.clear_adrp(rt);
        }
      }
      return;
    }
  }

  // Part 3.11: LSE Atomics: CAS/CASA/CASL/CASAL -> __atomic_compare_exchange_n
  if ((w & 0x3FA07C00u) == 0x08A07C00u) {
    const uint32_t sz = (w >> 30u) & 3u;
    const uint32_t bits = 8u << sz;
    const uint32_t acq = (w >> 22u) & 1u;
    const uint32_t rel = (w >> 15u) & 1u;
    const uint32_t rs = (w >> 16u) & 31u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rt = w & 31u;
    if (!emit) {
      mark_mem_types(ctx, bits, false, false);
      ctx.uses_uintptr = true;
      if (bits == 64u) ctx.uses_uint64_t = true;
      if (rn == 31u) ctx.uses_sp = true;
      else ctx.mark_gpr_read(rn);
      ctx.mark_gpr_read(rt);
      if (rs < 31u) { ctx.mark_gpr_read(rs); ctx.mark_gpr_write(rs, bits == 64u); }
    } else if (tb) {
      rec();
      const char* ut = neon_utype(bits);
      const char* succ = (acq && rel) ? "__ATOMIC_SEQ_CST" : (acq ? "__ATOMIC_ACQUIRE" : (rel ? "__ATOMIC_RELEASE" : "__ATOMIC_RELAXED"));
      const char* fail = acq ? "__ATOMIC_ACQUIRE" : "__ATOMIC_RELAXED";
      tb->put_str("    { ");
      tb->put_str(ut);
      tb->put_str(" __exp = (");
      tb->put_str(ut);
      tb->put_str(")");
      tb->put_reg_x(rs);
      tb->put_str("; __atomic_compare_exchange_n((");
      tb->put_str(ut);
      tb->put_str(" *)(uintptr_t)");
      tb->put_reg_x_or_sp(rn);
      tb->put_str(", &__exp, (");
      tb->put_str(ut);
      tb->put_str(")");
      tb->put_reg_x(rt);
      tb->put_str(", 0, ");
      tb->put_str(succ);
      tb->put_str(", ");
      tb->put_str(fail);
      tb->put_str(");");
      if (rs < 31u) {
        tb->put_char(' ');
        tb->put_reg_x(rs);
        tb->put_str(" = __exp;");
        ctx.clear_adrp(rs);
      }
      tb->put_str(" }\n");
    }
    return;
  }

  // Part 3.11: LSE Atomics: LDADD / LDCLR / LDEOR / LDSET / LDSMAX / LDSMIN / LDUMAX / LDUMIN / SWP
  if ((w & 0x3F208C00u) == 0x38200000u || (w & 0x3F20FC00u) == 0x38208000u) {
    const bool is_swp = ((w & 0x3F20FC00u) == 0x38208000u);
    const uint32_t opc = (w >> 12u) & 7u;
    if (is_swp || opc <= 7u) {
      const uint32_t sz = (w >> 30u) & 3u;
      const uint32_t bits = 8u << sz;
      const uint32_t acq = (w >> 23u) & 1u;
      const uint32_t rel = (w >> 22u) & 1u;
      const uint32_t rs = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rt = w & 31u;
      if (!emit) {
        ctx.uses_uintptr = true;
        mark_neon_types(ctx, bits, !is_swp && (opc == 4u || opc == 5u));
        if (rn == 31u) ctx.uses_sp = true;
        else ctx.mark_gpr_read(rn);
        ctx.mark_gpr_read(rs);
        if (rt < 31u) ctx.mark_gpr_write(rt, bits == 64u);
      } else if (tb) {
        rec();
        const char* ut = neon_utype(bits);
        const char* succ = (acq && rel) ? "__ATOMIC_SEQ_CST" : (acq ? "__ATOMIC_ACQUIRE" : (rel ? "__ATOMIC_RELEASE" : "__ATOMIC_RELAXED"));
        if (is_swp || opc <= 3u) {
          tb->put_str("    ");
          if (rt < 31u) {
            tb->put_reg_x(rt);
            tb->put_str(" = ");
          } else {
            tb->put_str("(void)");
          }
          if (is_swp) tb->put_str("__atomic_exchange_n((");
          else if (opc == 0u) tb->put_str("__atomic_fetch_add((");
          else if (opc == 1u) tb->put_str("__atomic_fetch_and((");
          else if (opc == 2u) tb->put_str("__atomic_fetch_xor((");
          else tb->put_str("__atomic_fetch_or((");
          tb->put_str(ut);
          tb->put_str(" *)(uintptr_t)");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(", ");
          if (!is_swp && opc == 1u) {
            tb->put_str("(");
            tb->put_str(ut);
            tb->put_str(")~(");
            tb->put_str(ut);
            tb->put_str(")");
            tb->put_reg_x(rs);
          } else {
            tb->put_str("(");
            tb->put_str(ut);
            tb->put_str(")");
            tb->put_reg_x(rs);
          }
          tb->put_str(", ");
          tb->put_str(succ);
          tb->put_str(");\n");
          if (rt < 31u) ctx.clear_adrp(rt);
        } else {
          tb->put_str("    { ");
          tb->put_str(ut);
          tb->put_str(" __old = ");
          emit_mem_deref_typed(*tb, ut, rn, 0LL);
          tb->put_str("; ");
          tb->put_str(ut);
          tb->put_str(" __v = (");
          tb->put_str(ut);
          tb->put_str(")");
          tb->put_reg_x(rs);
          tb->put_str("; ");
          emit_mem_deref_typed(*tb, ut, rn, 0LL);
          tb->put_str(" = ");
          if (opc == 4u || opc == 5u) {
            const char* st = neon_stype(bits);
            tb->put_str("((");
            tb->put_str(st);
            tb->put_str(")__old ");
            tb->put_str(opc == 4u ? "> (" : "< (");
            tb->put_str(st);
            tb->put_str(")__v ? __old : __v)");
          } else {
            tb->put_str("(__old ");
            tb->put_str(opc == 6u ? "> " : "< ");
            tb->put_str("__v ? __old : __v)");
          }
          tb->put_str(";");
          if (rt < 31u) {
            tb->put_char(' ');
            tb->put_reg_x(rt);
            tb->put_str(" = __old;");
            ctx.clear_adrp(rt);
          }
          tb->put_str(" }\n");
        }
      }
      return;
    }
  }

  // PRFM (literal) prefetch: semantic no-op
  if ((w & 0xFF000000u) == 0xD8000000u) {
    return;
  }

  // HINT / BTI / PAC / AUT hints: semantic no-op
  if ((w & 0xFFFFF01Fu) == 0xD503201Fu) {
    return;
  }

  // Barriers: DSB / DMB / ISB (0xD503309F..0xD5033FDF)
  if ((w & 0xFFFFF09Fu) == 0xD503309Fu) {
    if (emit && tb) {
      rec();
      tb->put_str("    __sync_synchronize();\n");
    }
    return;
  }

  // CLREX (0xD503305F..0xD5033F5F)
  if ((w & 0xFFFFF0FFu) == 0xD503305Fu) {
    if (emit && tb) {
      rec();
      tb->put_str("    (void)0; /* clrex */\n");
    }
    return;
  }

  // MRS Xt, <sysreg> (e.g. TPIDR_EL0 = 0xD53BD040 | Rt) and SYSL Xt, ...
  if ((w & 0xFFF00000u) == 0xD5300000u || (w & 0xFFF80000u) == 0xD5280000u) {
    const uint32_t rt = w & 31u;
    if (!emit) {
      if (rt < 31u) ctx.mark_gpr_write(rt, true);
    } else if (tb && rt < 31u) {
      rec();
      ctx.clear_adrp(rt);
      tb->put_str("    ");
      tb->put_reg_x(rt);
      tb->put_str(" = 0ULL; /* mrs */\n");
    }
    return;
  }

  // MSR <sysreg>, Xt and SYS
  if ((w & 0xFFF00000u) == 0xD5100000u || (w & 0xFFF80000u) == 0xD5080000u) {
    const uint32_t rt = w & 31u;
    if (!emit) {
      if (rt < 31u) ctx.mark_gpr_read(rt);
    } else if (tb) {
      rec();
      tb->put_str("    (void)0; /* sys */\n");
    }
    return;
  }

  // NEON ADDP Vd.<T>, Vn.<T>, Vm.<T>: 0 Q 0 01110 size 1 Rm 10111 1 Rn Rd
  if ((w & 0xBF20FC00u) == 0x0E20BC00u) {
    const bool q128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    if (sz <= 2u || (sz == 3u && q128)) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t bw = 8u << sz;
      const uint32_t lanes = (q128 ? 128u : 64u) / bw;
      const uint32_t half = lanes / 2u;
      if (!emit) {
        ctx.uses_uint128 = true;
        ctx.uses_uint64_t = true;
        ctx.mark_q(rn);
        ctx.mark_q(rm);
        ctx.mark_q_write(rd);
        ctx.fp_written |= (1u << rd);
      } else if (tb) {
        rec();
        ctx.uses_uint128 = true;
        tb->put_str("    { uint128 __r = 0; uint64_t __m = ");
        if (bw == 64u) tb->put_str("~0ULL");
        else { tb->put_str("((1ULL << "); tb->put_u64_dec(bw); tb->put_str(") - 1ULL)"); }
        tb->put_str("; for (int __i = 0; __i < ");
        tb->put_u64_dec(half);
        tb->put_str("; ++__i) { uint64_t __a = (uint64_t)(");
        tb->put_reg_q(rn);
        tb->put_str(" >> (2 * __i * ");
        tb->put_u64_dec(bw);
        tb->put_str(")) & __m; uint64_t __b = (uint64_t)(");
        tb->put_reg_q(rn);
        tb->put_str(" >> ((2 * __i + 1) * ");
        tb->put_u64_dec(bw);
        tb->put_str(")) & __m; __r |= (uint128)((__a + __b) & __m) << (__i * ");
        tb->put_u64_dec(bw);
        tb->put_str("); uint64_t __c = (uint64_t)(");
        tb->put_reg_q(rm);
        tb->put_str(" >> (2 * __i * ");
        tb->put_u64_dec(bw);
        tb->put_str(")) & __m; uint64_t __d = (uint64_t)(");
        tb->put_reg_q(rm);
        tb->put_str(" >> ((2 * __i + 1) * ");
        tb->put_u64_dec(bw);
        tb->put_str(")) & __m; __r |= (uint128)((__c + __d) & __m) << ((__i + ");
        tb->put_u64_dec(half);
        tb->put_str(") * ");
        tb->put_u64_dec(bw);
        tb->put_str("); } ");
        tb->put_reg_q(rd);
        tb->put_str(" = __r; }\n");
        emit_sync_q_to_d(tb, ctx, rd, true);
      }
      return;
    }
  }

  // NEON MUL (by element): 0 Q 0 01111 size L M Rm 1000 H 0 Rn Rd
  if ((w & 0xBF00F400u) == 0x0F008000u) {
    const bool q128 = ((w >> 30u) & 1u) != 0u;
    const uint32_t sz = (w >> 22u) & 3u;
    if (sz == 1u || sz == 2u) {
      const uint32_t L = (w >> 21u) & 1u;
      const uint32_t M = (w >> 20u) & 1u;
      const uint32_t rm = (sz == 2u) ? ((M << 4u) | ((w >> 16u) & 15u)) : ((w >> 16u) & 15u);
      const uint32_t H = (w >> 11u) & 1u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t bw = 8u << sz;
      const uint32_t lanes = (q128 ? 128u : 64u) / bw;
      const uint32_t idx = (sz == 1u) ? ((H << 2u) | (L << 1u) | M) : ((H << 1u) | L);
      if (!emit) {
        ctx.uses_uint128 = true;
        ctx.uses_uint64_t = true;
        ctx.mark_q(rn);
        ctx.mark_q(rm);
        ctx.mark_q_write(rd);
        ctx.fp_written |= (1u << rd);
      } else if (tb) {
        rec();
        ctx.uses_uint128 = true;
        tb->put_str("    { uint128 __r = 0; uint64_t __m = (1ULL << ");
        tb->put_u64_dec(bw);
        tb->put_str(") - 1ULL; uint64_t __e = (uint64_t)(");
        tb->put_reg_q(rm);
        tb->put_str(" >> ");
        tb->put_u64_dec(idx * bw);
        tb->put_str(") & __m; for (int __i = 0; __i < ");
        tb->put_u64_dec(lanes);
        tb->put_str("; ++__i) { uint64_t __a = (uint64_t)(");
        tb->put_reg_q(rn);
        tb->put_str(" >> (__i * ");
        tb->put_u64_dec(bw);
        tb->put_str(")) & __m; __r |= (uint128)((__a * __e) & __m) << (__i * ");
        tb->put_u64_dec(bw);
        tb->put_str("); } ");
        tb->put_reg_q(rd);
        tb->put_str(" = __r; }\n");
        emit_sync_q_to_d(tb, ctx, rd, true);
      }
      return;
    }
  }

  // Fallback for any other valid ARM64 instruction: emit valid C11 statement + comment
  // (safe directly after a label before '}' under -std=c11, and carries a valid linemap stmt).
  // Conservatively invalidate ADRP tracking, mark low-5-bit Rd clobbered, and reset cmp/NZCV
  // so stale values do not propagate past unknown instructions.
  {
    const uint32_t rd = w & 31u;
    for (uint32_t r = 0u; r < 31u; ++r) ctx.clear_adrp(r);
    ctx.clear_adrp_slots();
    cmp = ctx.uses_nzcv ? make_nzcv_cmp(false) : CmpState{};
    if (!emit) {
      if (rd < 31u) ctx.mark_gpr_write(rd, true);
    } else if (tb) {
      rec();
      g_general_loss_flags |= kLossUnsupportedInsn;
      tb->put_str("    (void)0; /* arm64 insn 0x");
      tb->put_u64_hex(w, true);
      tb->put_str(" */\n");
    }
  }
}

}  // namespace


struct SLine {
  uint32_t off;
  uint32_t len;
  uint32_t orig_line;
  uint64_t label_id;
  uint32_t cond_off;
  uint32_t cond_len;
  const char* synth;
  uint32_t synth_len;
  uint16_t indent;
  int8_t brace_delta;
  uint8_t kind;  // 0=OTHER, 1=LABEL, 2=IF_GOTO, 3=GOTO, 4=SYNTH, 5=DELETED
};

static bool parse_hex_u64(const char* s, uint32_t n, uint64_t* out) {
  if (n == 0u || n > 16u) return false;
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < n; ++i) {
    const char c = s[i];
    uint64_t d = 0ULL;
    if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
    else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
    else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
    else return false;
    v = (v << 4u) | d;
  }
  *out = v;
  return true;
}

static bool starts_with(const char* s, uint32_t len, const char* pat, uint32_t plen) {
  if (len < plen) return false;
  for (uint32_t i = 0u; i < plen; ++i) {
    if (s[i] != pat[i]) return false;
  }
  return true;
}

static bool ends_with(const char* s, uint32_t len, const char* pat, uint32_t plen) {
  if (len < plen) return false;
  for (uint32_t i = 0u; i < plen; ++i) {
    if (s[len - plen + i] != pat[i]) return false;
  }
  return true;
}

static const char* alloc_synth(hex::Arena& arena, const char* a, uint32_t alen, const char* b, uint32_t blen, const char* c, uint32_t clen, uint32_t* out_len) {
  const uint32_t total = alen + blen + clen;
  char* dst = arena.alloc<char>(total + 1u);
  if (!dst) return nullptr;
  uint32_t p = 0u;
  for (uint32_t i = 0u; i < alen; ++i) dst[p++] = a[i];
  for (uint32_t i = 0u; i < blen; ++i) dst[p++] = b[i];
  for (uint32_t i = 0u; i < clen; ++i) dst[p++] = c[i];
  dst[p] = '\0';
  *out_len = total;
  return dst;
}

static const char* alloc_neg_cond(hex::Arena& arena, const char* cond, uint32_t clen, const char* pre, uint32_t pre_len, const char* suf, uint32_t suf_len, uint32_t* out_len) {
  // Cleanly negate simple `X == 0u` / `X != 0u` / `X == 0` / `X != 0` when top-level
  int depth = 0;
  int eq_pos = -1;
  bool is_neq = false;
  for (uint32_t i = 0u; i + 4u <= clen; ++i) {
    if (cond[i] == '(') ++depth;
    else if (cond[i] == ')') --depth;
    else if (depth == 0) {
      if (cond[i] == '&' && cond[i + 1u] == '&') { eq_pos = -2; break; }
      if (cond[i] == '|' && cond[i + 1u] == '|') { eq_pos = -2; break; }
      if (i + 4u <= clen && cond[i] == ' ' && (cond[i + 1u] == '=' || cond[i + 1u] == '!') && cond[i + 2u] == '=' && cond[i + 3u] == ' ') {
        if (eq_pos == -1) { eq_pos = static_cast<int>(i); is_neq = (cond[i + 1u] == '!'); }
        else { eq_pos = -2; break; }
      }
    }
  }
  if (eq_pos > 0) {
    const uint32_t total = pre_len + clen + suf_len;
    char* dst = arena.alloc<char>(total + 1u);
    if (!dst) return nullptr;
    uint32_t p = 0u;
    for (uint32_t i = 0u; i < pre_len; ++i) dst[p++] = pre[i];
    for (uint32_t i = 0u; i < clen; ++i) {
      if (static_cast<int>(i) == eq_pos + 1) dst[p++] = is_neq ? '=' : '!';
      else dst[p++] = cond[i];
    }
    for (uint32_t i = 0u; i < suf_len; ++i) dst[p++] = suf[i];
    dst[p] = '\0';
    *out_len = total;
    return dst;
  }
  // Fallback: !(cond)
  const uint32_t total = pre_len + 2u + clen + 1u + suf_len;
  char* dst = arena.alloc<char>(total + 1u);
  if (!dst) return nullptr;
  uint32_t p = 0u;
  for (uint32_t i = 0u; i < pre_len; ++i) dst[p++] = pre[i];
  dst[p++] = '!';
  dst[p++] = '(';
  for (uint32_t i = 0u; i < clen; ++i) dst[p++] = cond[i];
  dst[p++] = ')';
  for (uint32_t i = 0u; i < suf_len; ++i) dst[p++] = suf[i];
  dst[p] = '\0';
  *out_len = total;
  return dst;
}

static bool emit_flat_state_machine(
    TextBuf& tb,
    uint32_t body_start_off,
    uint32_t body_start_line,
    uint32_t raw_lines,
    uint64_t base_addr,
    const char* fallback_ret,
    hex::Arena& work_arena,
    hex::Arena& emit_arena) {
  if (body_start_off >= tb.len) return false;

  // Helper to classify a flat line from pristine tb.data[body_start_off..tb.len].
  auto parse_flat_line = [](const char* s, uint32_t llen, uint64_t* out_lid,
                            uint32_t* out_cond_rel, uint32_t* out_cond_len) -> uint8_t {
    if (llen > 5u && starts_with(s, llen, "loc_", 4u) && s[llen - 1u] == ':') {
      uint64_t lid = 0ULL;
      if (parse_hex_u64(s + 4u, llen - 5u, &lid)) {
        *out_lid = lid;
        return 1u;
      }
    } else if (llen > 14u && starts_with(s, llen, "    goto loc_", 13u) && s[llen - 1u] == ';') {
      uint64_t lid = 0ULL;
      if (parse_hex_u64(s + 13u, llen - 14u, &lid)) {
        *out_lid = lid;
        return 3u;
      }
    } else if (llen > 20u && starts_with(s, llen, "    if (", 8u) && s[llen - 1u] == ';') {
      int found = -1;
      for (int k = static_cast<int>(llen) - 12; k >= 8; --k) {
        if (starts_with(s + k, llen - static_cast<uint32_t>(k), ") goto loc_", 11u)) {
          found = k;
          break;
        }
      }
      if (found > 8) {
        const uint32_t h_off = static_cast<uint32_t>(found) + 11u;
        const uint32_t h_len = llen - 1u - h_off;
        uint64_t lid = 0ULL;
        if (parse_hex_u64(s + h_off, h_len, &lid)) {
          *out_lid = lid;
          *out_cond_rel = 8u;
          *out_cond_len = static_cast<uint32_t>(found) - 8u;
          return 2u;
        }
      }
    } else if (llen > 20u && (starts_with(s, llen, "        case ", 13u) || starts_with(s, llen, "        default: ", 17u)) && s[llen - 1u] == ';') {
      for (uint32_t k = 8u; k + 11u < llen; ++k) {
        if (starts_with(s + k, llen - k, ": goto loc_", 11u)) {
          const uint32_t h_off = k + 11u;
          const uint32_t h_len = llen - 1u - h_off;
          uint64_t lid = 0ULL;
          if (parse_hex_u64(s + h_off, h_len, &lid)) {
            *out_lid = lid;
            *out_cond_rel = 0u;
            *out_cond_len = k + 2u;
            return 4u;
          }
          break;
        }
      }
    }
    return 0u;
  };

  // Pass 0: Quick zero-alloc scan to count labels & gotos.
  uint32_t label_cnt = 0u;
  uint32_t goto_cnt = 0u;
  {
    uint32_t cur = body_start_off;
    while (cur < tb.len) {
      uint32_t nl = cur;
      while (nl < tb.len && tb.data[nl] != '\n') ++nl;
      uint64_t lid = 0ULL;
      uint32_t cr = 0u, cl = 0u;
      const uint8_t kind = parse_flat_line(tb.data + cur, nl - cur, &lid, &cr, &cl);
      if (kind == 1u) ++label_cnt;
      else if (kind == 2u || kind == 3u || kind == 4u) ++goto_cnt;
      cur = (nl < tb.len) ? (nl + 1u) : tb.len;
    }
  }
  if (goto_cnt == 0u) return false;

  // Build single open-addressed hash table:
  // ht_used: 0=empty, 1=referenced by goto, 2=defined+assigned sequential state_id.
  uint32_t ht_cap = 256u;
  const uint32_t ht_target = (label_cnt + 16u) * 4u;
  while (ht_cap < ht_target && ht_cap < 262144u) ht_cap <<= 1u;
  uint64_t* ht_keys = work_arena.alloc<uint64_t>(ht_cap);
  uint32_t* ht_state = work_arena.alloc<uint32_t>(ht_cap);
  uint8_t* ht_used = work_arena.alloc<uint8_t>(ht_cap);
  if (!ht_keys || !ht_state || !ht_used) {
    if (&work_arena != &emit_arena) {
      ht_keys = emit_arena.alloc<uint64_t>(ht_cap);
      ht_state = emit_arena.alloc<uint32_t>(ht_cap);
      ht_used = emit_arena.alloc<uint8_t>(ht_cap);
    }
    if (!ht_keys || !ht_state || !ht_used) return false;
  }
  __builtin_memset(ht_used, 0, ht_cap);
  const uint32_t ht_mask = ht_cap - 1u;

  auto ht_mark_ref = [&](uint64_t key) {
    uint32_t idx = static_cast<uint32_t>((key * 0x9E3779B97F4A7C15ULL) >> 32u) & ht_mask;
    for (uint32_t probe = 0u; probe < ht_cap; ++probe) {
      if (ht_used[idx] == 0u) {
        ht_used[idx] = 1u;
        ht_keys[idx] = key;
        ht_state[idx] = 0xFFFFFFFEu;
        return;
      }
      if (ht_keys[idx] == key) return;
      idx = (idx + 1u) & ht_mask;
    }
  };
  auto ht_lookup = [&](uint64_t key) -> int32_t {
    uint32_t idx = static_cast<uint32_t>((key * 0x9E3779B97F4A7C15ULL) >> 32u) & ht_mask;
    for (uint32_t probe = 0u; probe < ht_cap; ++probe) {
      if (ht_used[idx] == 0u) return -1;
      if (ht_keys[idx] == key) return static_cast<int32_t>(idx);
      idx = (idx + 1u) & ht_mask;
    }
    return -1;
  };
  auto find_state = [&](uint64_t key) -> int64_t {
    const int32_t idx = ht_lookup(key);
    if (idx < 0 || ht_used[idx] != 2u) return -1;
    return static_cast<int64_t>(ht_state[idx]);
  };

  // Pass 1a: Collect all referenced goto targets.
  {
    uint32_t cur = body_start_off;
    while (cur < tb.len) {
      uint32_t nl = cur;
      while (nl < tb.len && tb.data[nl] != '\n') ++nl;
      uint64_t lid = 0ULL;
      uint32_t cr = 0u, cl = 0u;
      const uint8_t kind = parse_flat_line(tb.data + cur, nl - cur, &lid, &cr, &cl);
      if (kind == 2u || kind == 3u || kind == 4u) ht_mark_ref(lid);
      cur = (nl < tb.len) ? (nl + 1u) : tb.len;
    }
  }

  // Pass 1b: Assign sequential state_ids to every defined & referenced label.
  bool first_non_skip_checked = false;
  uint32_t next_sid = 1u;
  {
    uint32_t cur = body_start_off;
    while (cur < tb.len) {
      uint32_t nl = cur;
      while (nl < tb.len && tb.data[nl] != '\n') ++nl;
      uint64_t lid = 0ULL;
      uint32_t cr = 0u, cl = 0u;
      const uint8_t kind = parse_flat_line(tb.data + cur, nl - cur, &lid, &cr, &cl);
      if (kind == 1u) {
        const int32_t idx = ht_lookup(lid);
        if (idx >= 0 && ht_used[idx] == 1u) {
          if (!first_non_skip_checked) {
            first_non_skip_checked = true;
            next_sid = 0u;
          }
          ht_used[idx] = 2u;
          ht_state[idx] = next_sid++;
        }
      } else {
        if (!first_non_skip_checked) {
          first_non_skip_checked = true;
          next_sid = 1u;
        }
      }
      cur = (nl < tb.len) ? (nl + 1u) : tb.len;
    }
  }

  const uint32_t max_orig = body_start_line + raw_lines + 4u;
  uint32_t* line_remap = work_arena.alloc<uint32_t>(max_orig + 1u);
  if (!line_remap && &work_arena != &emit_arena) {
    line_remap = emit_arena.alloc<uint32_t>(max_orig + 1u);
  }
  if (!line_remap) return false;

  auto serialize_flat = [&](char* dst, uint32_t dst_cap, uint32_t* out_wp, uint32_t* out_line_final) -> bool {
    for (uint32_t i = 0u; i <= max_orig; ++i) line_remap[i] = 0u;
    uint32_t wp = 0u;
    bool overflow = false;
    auto put_ch = [&](char ch) {
      if (wp + 1u < dst_cap) dst[wp++] = ch;
      else overflow = true;
    };
    auto put_mem = [&](const char* s, uint32_t l) {
      if (wp + l < dst_cap) {
        hex::mem_copy(dst + wp, s, l);
        wp += l;
      } else {
        overflow = true;
      }
    };
    auto put_u32 = [&](uint32_t v) {
      char dbuf[12];
      uint32_t dn = 0u;
      if (v == 0u) dbuf[dn++] = '0';
      else {
        char tmp[12];
        uint32_t tn = 0u;
        while (v > 0u) {
          tmp[tn++] = static_cast<char>('0' + (v % 10u));
          v /= 10u;
        }
        while (tn > 0u) dbuf[dn++] = tmp[--tn];
      }
      put_mem(dbuf, dn);
    };

    auto put_hex = [&](uint64_t v) {
      static constexpr char kHex[] = "0123456789ABCDEF";
      char hbuf[18];
      uint32_t hn = 0u;
      if (v == 0ULL) hbuf[hn++] = '0';
      else {
        char tmp[18];
        uint32_t tn = 0u;
        while (v > 0ULL) {
          tmp[tn++] = kHex[v & 0xFu];
          v >>= 4u;
        }
        while (tn > 0u) hbuf[hn++] = tmp[--tn];
      }
      put_mem(hbuf, hn);
    };

    // Copy prelude verbatim
    put_mem(tb.data, body_start_off);
    for (uint32_t l = 1u; l < body_start_line && l <= max_orig; ++l) line_remap[l] = l;

    uint32_t out_line = body_start_line;
    put_mem("    unsigned int __hex_state = 0u;\n", 35u);
    put_mem("    while (__hex_state != 0xFFFFFFFFu) {\n", 41u);
    put_mem("        switch (__hex_state) {\n", 31u);
    put_mem("        case 0u: /* entry 0x", 28u);
    put_hex(base_addr);
    put_mem(" */\n", 4u);
    out_line += 4u;

    bool in_case = true;
    bool case_has_stmt = false;
    bool last_was_term = false;
    bool first_seen = false;

    uint32_t cur = body_start_off;
    uint32_t cur_line = body_start_line;
    while (cur < tb.len && !overflow) {
      uint32_t nl = cur;
      while (nl < tb.len && tb.data[nl] != '\n') ++nl;
      const uint32_t llen = nl - cur;
      const char* s = tb.data + cur;
      uint64_t lid = 0ULL;
      uint32_t cr = 0u, cl = 0u;
      const uint8_t kind = parse_flat_line(s, llen, &lid, &cr, &cl);

      if (kind == 1u) {
        const int64_t sid = find_state(lid);
        if (sid >= 0) {
          if (!first_seen && sid == 0) {
            first_seen = true;
            if (cur_line <= max_orig && line_remap[cur_line] == 0u) {
              line_remap[cur_line] = (out_line > 1u) ? (out_line - 1u) : 1u;
            }
          } else {
            first_seen = true;
            if (in_case && (!case_has_stmt || !last_was_term)) {
              put_mem("            __hex_state = ", 26u);
              put_u32(static_cast<uint32_t>(sid));
              put_mem("u; break;\n", 10u);
              ++out_line;
            }
            if (cur_line <= max_orig && line_remap[cur_line] == 0u) {
              line_remap[cur_line] = out_line;
            }
            put_mem("        case ", 13u);
            put_u32(static_cast<uint32_t>(sid));
            put_mem("u: /* block 0x", 14u);
            put_hex(lid);
            put_mem(" */\n", 4u);
            ++out_line;
            in_case = true;
            case_has_stmt = false;
            last_was_term = false;
          }
        }
      } else if (kind == 3u) {
        first_seen = true;
        if (cur_line <= max_orig && line_remap[cur_line] == 0u) line_remap[cur_line] = out_line;
        const int64_t sid = find_state(lid);
        if (sid >= 0) {
          put_mem("            __hex_state = ", 26u);
          put_u32(static_cast<uint32_t>(sid));
          put_mem("u; break;\n", 10u);
        } else {
          put_mem("        ", 8u);
          put_mem(s, llen);
          put_ch('\n');
        }
        ++out_line;
        case_has_stmt = true;
        last_was_term = true;
      } else if (kind == 2u) {
        first_seen = true;
        if (cur_line <= max_orig && line_remap[cur_line] == 0u) line_remap[cur_line] = out_line;
        const int64_t sid = find_state(lid);
        if (sid >= 0) {
          put_mem("            if (", 16u);
          put_mem(s + cr, cl);
          put_mem(") { __hex_state = ", 18u);
          put_u32(static_cast<uint32_t>(sid));
          put_mem("u; break; }\n", 12u);
        } else {
          put_mem("        ", 8u);
          put_mem(s, llen);
          put_ch('\n');
        }
        ++out_line;
        case_has_stmt = true;
        last_was_term = false;
      } else if (kind == 4u) {
        first_seen = true;
        if (cur_line <= max_orig && line_remap[cur_line] == 0u) line_remap[cur_line] = out_line;
        const int64_t sid = find_state(lid);
        if (sid >= 0) {
          put_mem("        ", 8u);
          put_mem(s + cr, cl);
          put_mem("{ __hex_state = ", 16u);
          put_u32(static_cast<uint32_t>(sid));
          put_mem("u; continue; }\n", 15u);
        } else {
          put_mem("        ", 8u);
          put_mem(s, llen);
          put_ch('\n');
        }
        ++out_line;
        case_has_stmt = true;
        last_was_term = false;
      } else {
        first_seen = true;
        if (cur_line <= max_orig && line_remap[cur_line] == 0u) line_remap[cur_line] = out_line;
        put_mem("        ", 8u);
        put_mem(s, llen);
        put_ch('\n');
        ++out_line;
        case_has_stmt = true;
        last_was_term = (starts_with(s, llen, "    return", 10u) && llen >= 11u && s[llen - 1u] == ';') ||
                        starts_with(s, llen, "    __builtin_trap();", 21u);
      }
      cur = (nl < tb.len) ? (nl + 1u) : tb.len;
      ++cur_line;
    }

    if (in_case && (!case_has_stmt || !last_was_term)) {
      put_mem("            __hex_state = 0xFFFFFFFFu; break;\n", 46u);
      ++out_line;
    }
    put_mem("        default:\n", 17u);
    put_mem("            __hex_state = 0xFFFFFFFFu;\n", 39u);
    put_mem("            break;\n", 19u);
    put_mem("        }\n", 10u);
    put_mem("    }\n", 6u);
    out_line += 5u;
    if (fallback_ret) {
      uint32_t flen = 0u;
      while (fallback_ret[flen] != '\0') ++flen;
      put_mem(fallback_ret, flen);
      ++out_line;
    }
    if (overflow || wp + 4u >= dst_cap) return false;
    dst[wp] = '\0';
    *out_wp = wp;
    *out_line_final = out_line;
    return true;
  };

  const size_t out_mark = work_arena.used();
  const uint32_t est_cap = tb.len + (raw_lines * 32u) + 32768u;
  uint32_t new_cap = (est_cap < tb.cap) ? est_cap : tb.cap;
  char* out_mem = work_arena.alloc<char>(new_cap);
  bool copy_back = true;
  uint32_t wp = 0u;
  uint32_t out_line = body_start_line;
  bool ok = (out_mem != nullptr) && serialize_flat(out_mem, new_cap, &wp, &out_line);
  if (!ok) {
    work_arena.restore(out_mark);
    const uint32_t big_cap = (est_cap > tb.cap) ? est_cap : (tb.len * 2u + 32768u);
    out_mem = emit_arena.alloc<char>(big_cap);
    copy_back = false;
    if (out_mem) {
      new_cap = big_cap;
      ok = serialize_flat(out_mem, new_cap, &wp, &out_line);
    }
  }
  if (!ok) return false;

  uint32_t last_valid = (out_line > 1u) ? (out_line - 1u) : 1u;
  for (int32_t l = static_cast<int32_t>(max_orig); l >= 1; --l) {
    if (line_remap[l] != 0u) last_valid = line_remap[l];
    else line_remap[l] = last_valid;
  }
  for (uint32_t k = 0u; k < tb.lm_count; ++k) {
    const uint32_t ol = tb.lm[k].line_no;
    if (ol >= 1u && ol <= max_orig) tb.lm[k].line_no = line_remap[ol];
  }

  if (copy_back) {
    hex::mem_copy(tb.data, out_mem, wp + 1u);
  } else {
    tb.data = out_mem;
    tb.cap = new_cap;
  }
  tb.len = wp;
  tb.line_no = out_line;
  return true;
}

static bool structurize_c_body(
    TextBuf& tb,
    uint32_t body_start_off,
    uint32_t body_start_line,
    uint64_t base_addr,
    const char* fallback_ret,
    hex::Arena& work_arena,
    hex::Arena& emit_arena) {
  if (body_start_off >= tb.len) return false;
  const size_t struct_mark = work_arena.used();
  const uint32_t body_len = tb.len - body_start_off;
  // Count lines in body
  uint32_t raw_lines = 0u;
  for (uint32_t i = body_start_off; i < tb.len; ++i) {
    if (tb.data[i] == '\n') ++raw_lines;
  }
  if (raw_lines < 2u) return false;
  if (raw_lines > 8192u) {
    return emit_flat_state_machine(tb, body_start_off, body_start_line, raw_lines, base_addr, fallback_ret, work_arena, emit_arena);
  }

  const uint32_t cap = raw_lines + raw_lines / 2u + 128u;
  SLine* stmts = work_arena.alloc<SLine>(cap);
  uint32_t* active = work_arena.alloc<uint32_t>(cap);
  int32_t* depth_arr = work_arena.alloc<int32_t>(cap);
  if (!stmts || !active || !depth_arr) {
    work_arena.restore(struct_mark);
    return emit_flat_state_machine(tb, body_start_off, body_start_line, raw_lines, base_addr, fallback_ret, work_arena, emit_arena);
  }

  // Open-addressed hash table for O(1) label ref-count lookups (built once per iteration).
  uint32_t ht_cap = 256u;
  while (ht_cap < raw_lines * 2u && ht_cap < 32768u) ht_cap <<= 1u;
  uint64_t* ht_keys = work_arena.alloc<uint64_t>(ht_cap);
  uint32_t* ht_vals = work_arena.alloc<uint32_t>(ht_cap);
  uint8_t* ht_used = work_arena.alloc<uint8_t>(ht_cap);
  const bool ht_ok = (ht_keys && ht_vals && ht_used);

  uint32_t n = 0u;
  uint32_t cur = body_start_off;
  uint32_t cur_line = body_start_line;
  while (cur < tb.len && n < cap) {
    uint32_t nl = cur;
    while (nl < tb.len && tb.data[nl] != '\n') ++nl;
    const uint32_t llen = nl - cur;
    const char* s = tb.data + cur;
    SLine sl{};
    sl.off = cur;
    sl.len = llen;
    sl.orig_line = cur_line;
    sl.kind = 0u;
    if (llen > 5u && starts_with(s, llen, "loc_", 4u) && s[llen - 1u] == ':') {
      uint64_t lid = 0ULL;
      if (parse_hex_u64(s + 4u, llen - 5u, &lid)) {
        sl.kind = 1u;
        sl.label_id = lid;
      }
    } else if (llen > 14u && starts_with(s, llen, "    goto loc_", 13u) && s[llen - 1u] == ';') {
      uint64_t lid = 0ULL;
      if (parse_hex_u64(s + 13u, llen - 14u, &lid)) {
        sl.kind = 3u;
        sl.label_id = lid;
      }
    } else if (llen > 20u && starts_with(s, llen, "    if (", 8u) && s[llen - 1u] == ';') {
      // Find ") goto loc_" from right
      int found = -1;
      for (int k = static_cast<int>(llen) - 12; k >= 8; --k) {
        if (starts_with(s + k, llen - static_cast<uint32_t>(k), ") goto loc_", 11u)) {
          found = k;
          break;
        }
      }
      if (found > 8) {
        const uint32_t h_off = static_cast<uint32_t>(found) + 11u;
        const uint32_t h_len = llen - 1u - h_off;
        uint64_t lid = 0ULL;
        if (parse_hex_u64(s + h_off, h_len, &lid)) {
          sl.kind = 2u;
          sl.label_id = lid;
          sl.cond_off = cur + 8u;
          sl.cond_len = static_cast<uint32_t>(found) - 8u;
        }
      }
    } else if (llen > 20u && (starts_with(s, llen, "        case ", 13u) || starts_with(s, llen, "        default: ", 17u)) && s[llen - 1u] == ';') {
      for (uint32_t k = 8u; k + 11u < llen; ++k) {
        if (starts_with(s + k, llen - k, ": goto loc_", 11u)) {
          const uint32_t h_off = k + 11u;
          const uint32_t h_len = llen - 1u - h_off;
          uint64_t lid = 0ULL;
          if (parse_hex_u64(s + h_off, h_len, &lid)) {
            sl.kind = 6u;
            sl.label_id = lid;
          }
          break;
        }
      }
    }
    stmts[n++] = sl;
    cur = (nl < tb.len) ? (nl + 1u) : tb.len;
    ++cur_line;
  }

  auto build_ref_ht = [&](uint32_t acount) {
    if (!ht_ok) return;
    __builtin_memset(ht_used, 0, ht_cap);
    const uint32_t mask = ht_cap - 1u;
    for (uint32_t k = 0u; k < acount; ++k) {
      const SLine& x = stmts[active[k]];
      if (x.kind != 2u && x.kind != 3u && x.kind != 6u) continue;
      const uint64_t key = x.label_id;
      uint32_t idx = static_cast<uint32_t>((key * 0x9E3779B97F4A7C15ULL) >> 32u) & mask;
      for (uint32_t probe = 0u; probe < ht_cap; ++probe) {
        if (ht_used[idx] == 0u) {
          ht_used[idx] = 1u;
          ht_keys[idx] = key;
          ht_vals[idx] = 1u;
          break;
        }
        if (ht_keys[idx] == key) {
          ++ht_vals[idx];
          break;
        }
        idx = (idx + 1u) & mask;
      }
    }
  };

  auto count_refs = [&](uint64_t lid, uint32_t acount) -> uint32_t {
    if (ht_ok) {
      const uint32_t mask = ht_cap - 1u;
      uint32_t idx = static_cast<uint32_t>((lid * 0x9E3779B97F4A7C15ULL) >> 32u) & mask;
      for (uint32_t probe = 0u; probe < ht_cap; ++probe) {
        if (ht_used[idx] == 0u) return 0u;
        if (ht_keys[idx] == lid) return ht_vals[idx];
        idx = (idx + 1u) & mask;
      }
      return 0u;
    }
    uint32_t rc = 0u;
    for (uint32_t k = 0u; k < acount; ++k) {
      const SLine& x = stmts[active[k]];
      if ((x.kind == 2u || x.kind == 3u || x.kind == 6u) && x.label_id == lid) ++rc;
    }
    return rc;
  };

  auto insert_before = [&](uint32_t pos, const SLine& item) -> bool {
    if (n + 1u >= cap) return false;
    for (uint32_t k = n; k > pos; --k) stmts[k] = stmts[k - 1u];
    stmts[pos] = item;
    ++n;
    return true;
  };

  auto get_stmt_text = [&](const SLine& x, const char** out_ptr, uint32_t* out_len) -> bool {
    if (x.kind == 0u) {
      *out_ptr = tb.data + x.off;
      *out_len = x.len;
      return true;
    }
    if (x.kind == 4u && x.synth) {
      *out_ptr = x.synth;
      *out_len = x.synth_len;
      return true;
    }
    *out_ptr = nullptr;
    *out_len = 0u;
    return false;
  };

  auto strip4_ptr = [&](const char* ss, uint32_t slen) -> uint32_t {
    return (slen >= 4u && ss[0] == ' ' && ss[1] == ' ' && ss[2] == ' ' && ss[3] == ' ') ? 4u : 0u;
  };

  auto is_return_stmt = [&](const SLine& x) -> bool {
    if (x.kind == 0u) {
      const char* ns = tb.data + x.off;
      return starts_with(ns, x.len, "    return", 10u) && x.len >= 11u && ns[x.len - 1u] == ';';
    }
    if (x.kind == 4u && x.synth) {
      return starts_with(x.synth, x.synth_len, "    return", 10u) ||
             (x.brace_delta == 0 &&
              ((starts_with(x.synth, x.synth_len, "    { ", 6u) && ends_with(x.synth, x.synth_len, "; }", 3u)) ||
               (starts_with(x.synth, x.synth_len, "    {\n", 6u) && ends_with(x.synth, x.synth_len, ";\n    }", 7u))));
    }
    return false;
  };

  auto is_trap_stmt = [&](const SLine& x) -> bool {
    if (x.kind == 0u) {
      const char* ns = tb.data + x.off;
      return starts_with(ns, x.len, "    __builtin_trap();", 21u);
    }
    if (x.kind == 4u && x.synth && x.brace_delta == 0) {
      return starts_with(x.synth, x.synth_len, "    __builtin_trap();", 21u);
    }
    return false;
  };

  auto is_terminator = [&](const SLine& x) -> bool {
    if (x.kind == 3u) return true;
    if (is_return_stmt(x)) return true;
    if (is_trap_stmt(x)) return true;
    if (x.kind == 4u && x.synth && x.brace_delta == 0) {
      return starts_with(x.synth, x.synth_len, "    break;", 10u) ||
             starts_with(x.synth, x.synth_len, "    continue;", 13u);
    }
    return false;
  };

  auto has_bare_loop_ctrl = [&](uint32_t a0, uint32_t a1, int32_t /*d*/) -> bool {
    int32_t loop_stack[32];
    uint32_t loop_depth = 0u;
    for (uint32_t k = a0; k < a1; ++k) {
      const SLine& x = stmts[active[k]];
      if (x.kind == 4u && x.brace_delta > 0 && x.synth &&
          (starts_with(x.synth, x.synth_len, "    do {", 8u) ||
           starts_with(x.synth, x.synth_len, "    while (", 11u))) {
        if (loop_depth < 32u) loop_stack[loop_depth++] = depth_arr[k];
        else return true;  // conservative on extreme nesting
      } else if (x.kind == 4u && x.brace_delta < 0 && loop_depth > 0u &&
                 depth_arr[k] == loop_stack[loop_depth - 1u]) {
        --loop_depth;
      } else if (loop_depth == 0u && x.kind == 4u && x.synth &&
                 (ends_with(x.synth, x.synth_len, "break;", 6u) ||
                  ends_with(x.synth, x.synth_len, "continue;", 9u))) {
        return true;
      }
    }
    return false;
  };

  auto has_cross_entry = [&](uint32_t i, uint32_t j, uint32_t acount) -> bool {
    for (uint32_t m = i + 1u; m < j; ++m) {
      const SLine& sm = stmts[active[m]];
      if (sm.kind != 1u) continue;
      const uint64_t lid = sm.label_id;
      for (uint32_t k = 0u; k < i; ++k) {
        const SLine& sk = stmts[active[k]];
        if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == lid) return true;
      }
      for (uint32_t k = j + 1u; k < acount; ++k) {
        const SLine& sk = stmts[active[k]];
        if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == lid) return true;
      }
    }
    return false;
  };

  auto is_else_open = [&](uint32_t ck) -> bool {
    const SLine& sc = stmts[active[ck]];
    return sc.kind == 4u && sc.brace_delta == 0 && sc.synth &&
           starts_with(sc.synth, sc.synth_len, "    } else {", 12u);
  };

  auto is_if_else_close = [&](uint32_t ck) -> bool {
    const SLine& sc = stmts[active[ck]];
    if (sc.kind != 4u || sc.brace_delta != -1 || !sc.synth) return false;
    if (!starts_with(sc.synth, sc.synth_len, "    }", 5u) ||
        starts_with(sc.synth, sc.synth_len, "    } while (", 13u)) {
      return false;
    }
    const int32_t cd = depth_arr[ck];
    for (int32_t b = static_cast<int32_t>(ck) - 1; b >= 0; --b) {
      if (depth_arr[b] == cd) {
        const SLine& sb = stmts[active[b]];
        return (sb.kind == 4u && sb.synth &&
                (starts_with(sb.synth, sb.synth_len, "    if (", 8u) ||
                 starts_with(sb.synth, sb.synth_len, "    } else {", 12u)));
      }
    }
    return false;
  };

  // V5-5: Step out of an enclosing IF/ELSE closing `}` or `} else { ... }` at depth `cur_d - 1`.
  // Returns the active index immediately after the enclosing IF/ELSE block, or 0 if not an IF/ELSE boundary.
  auto step_out_if_else = [&](uint32_t k, int32_t cur_d, uint32_t acount) -> uint32_t {
    if (k >= acount || cur_d <= 0 || depth_arr[k] != cur_d - 1) return 0u;
    if (is_if_else_close(k)) return k + 1u;
    if (is_else_open(k)) {
      for (uint32_t m = k + 1u; m < acount; ++m) {
        if (depth_arr[m] < cur_d - 1) return 0u;
        if (depth_arr[m] == cur_d - 1) {
          return is_if_else_close(m) ? (m + 1u) : 0u;
        }
      }
    }
    return 0u;
  };

  // Returns the active index of the innermost enclosing loop header for `pos`, or -1 if outside any loop.
  auto enclosing_loop_idx = [&](uint32_t pos) -> int32_t {
    int32_t cur_d = depth_arr[pos];
    if (cur_d <= 0) return -1;
    for (int32_t k = static_cast<int32_t>(pos) - 1; k >= 0; --k) {
      if (depth_arr[k] < cur_d) {
        cur_d = depth_arr[k];
        const SLine& sk = stmts[active[k]];
        if (sk.kind == 4u && sk.brace_delta == 1 && sk.synth &&
            (starts_with(sk.synth, sk.synth_len, "    do {", 8u) ||
             starts_with(sk.synth, sk.synth_len, "    while (", 11u))) {
          return k;
        }
        if (cur_d == 0) break;
      }
    }
    return -1;
  };

  bool any_change = false;
  uint32_t r5_total_added = 0u;
  for (uint32_t iter = 0u; iter < 4096u; ++iter) {
    uint32_t acount = 0u;
    int32_t d = 0;
    for (uint32_t i = 0u; i < n; ++i) {
      if (stmts[i].kind == 5u) continue;
      const bool is_else_hdr = (stmts[i].kind == 4u && stmts[i].synth &&
                                starts_with(stmts[i].synth, stmts[i].synth_len, "    } else {", 12u));
      if (stmts[i].brace_delta < 0) d += stmts[i].brace_delta;
      active[acount] = i;
      depth_arr[acount] = is_else_hdr ? (d - 1) : d;
      if (stmts[i].brace_delta > 0) d += stmts[i].brace_delta;
      ++acount;
    }
    build_ref_ht(acount);

    bool changed = false;

    // Rule 0: Delete unreferenced labels
    for (uint32_t a = 0u; a < acount; ++a) {
      SLine& sl = stmts[active[a]];
      if (sl.kind == 1u && count_refs(sl.label_id, acount) == 0u) {
        sl.kind = 5u;
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // Rule 0b: Delete fallthrough goto / if-goto targeting any immediately following consecutive label at same depth
    for (uint32_t a = 0u; a + 1u < acount; ++a) {
      SLine& sa = stmts[active[a]];
      if (sa.kind != 2u && sa.kind != 3u) continue;
      for (uint32_t k = a + 1u; k < acount; ++k) {
        const SLine& sb = stmts[active[k]];
        if (sb.kind != 1u || depth_arr[k] != depth_arr[a]) break;
        if (sa.label_id == sb.label_id) {
          sa.kind = 5u;
          changed = true;
          any_change = true;
          break;
        }
      }
    }
    if (changed) continue;

    // Rule 0c: Unreachable Dead-Code Elimination (DCE) after unconditional goto/return/break/continue/__builtin_trap
    for (uint32_t a = 0u; a + 1u < acount; ++a) {
      const SLine& sa = stmts[active[a]];
      if (!is_terminator(sa)) continue;
      const int32_t ad = depth_arr[a];
      for (uint32_t k = a + 1u; k < acount; ++k) {
        if (depth_arr[k] != ad) break;
        SLine& sk = stmts[active[k]];
        if (sk.kind == 1u || sk.brace_delta != 0) break;
        if (is_else_open(k)) break;
        sk.kind = 5u;
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // Rule 0d (V5-5): Multi-level IF/ELSE block-exit fallthrough deletion for unconditional `goto L;`
    // Deletes `goto L;` when crossing only IF/ELSE closing `}`s or `} else { ... }`s (never LOOP!) reaches `L:`.
    for (uint32_t a = 0u; a + 2u < acount; ++a) {
      SLine& sa = stmts[active[a]];
      if (sa.kind != 3u || depth_arr[a] <= 0) continue;
      int32_t cur_d = depth_arr[a];
      uint32_t k = a + 1u;
      uint32_t crossed = 0u;
      while (k < acount && cur_d > 0) {
        const uint32_t next_k = step_out_if_else(k, cur_d, acount);
        if (next_k == 0u) break;
        --cur_d;
        ++crossed;
        k = next_k;
      }
      if (crossed > 0u && k < acount && stmts[active[k]].kind == 1u &&
          depth_arr[k] == cur_d && stmts[active[k]].label_id == sa.label_id) {
        sa.kind = 5u;
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // Rule 0e: Adjacent-Label / Jump-to-Jump Forwarding
    // If `L1:` is immediately followed by `L2:` or `goto L2;` (L1 != L2, same depth), rewrite jumps targeting L1 -> L2.
    for (uint32_t a = 0u; a + 1u < acount && !changed; ++a) {
      const SLine& sl = stmts[active[a]];
      if (sl.kind != 1u) continue;
      const SLine& sb = stmts[active[a + 1u]];
      if (depth_arr[a + 1u] != depth_arr[a]) continue;
      if ((sb.kind == 1u || sb.kind == 3u) && sb.label_id != sl.label_id) {
        const uint64_t l1 = sl.label_id;
        const uint64_t l2 = sb.label_id;
        if (count_refs(l1, acount) > 0u) {
          bool has_case_ref = false;
          for (uint32_t k = 0u; k < acount; ++k) {
            if (stmts[active[k]].kind == 6u && stmts[active[k]].label_id == l1) {
              has_case_ref = true;
              break;
            }
          }
          if (!has_case_ref) {
            for (uint32_t k = 0u; k < acount; ++k) {
              SLine& sk = stmts[active[k]];
              if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == l1) {
                sk.label_id = l2;
                changed = true;
                any_change = true;
              }
            }
          }
        }
      }
    }
    if (changed) continue;

    // Rule 7: Short-circuit || merge: consecutive `if (C1) goto L; if (C2) goto L;` at same depth -> `if ((C1) || (C2)) goto L;`
    for (uint32_t a = 0u; a + 1u < acount && !changed; ++a) {
      SLine& s1 = stmts[active[a]];
      SLine& s2 = stmts[active[a + 1u]];
      if (s1.kind == 2u && s2.kind == 2u && depth_arr[a] == depth_arr[a + 1u] && s1.label_id == s2.label_id &&
          s1.cond_len + s2.cond_len < 512u) {
        const char* c1 = (s1.synth && s1.cond_off == 0xFFFFFFFFu) ? s1.synth : (tb.data + s1.cond_off);
        const char* c2 = (s2.synth && s2.cond_off == 0xFFFFFFFFu) ? s2.synth : (tb.data + s2.cond_off);
        const uint32_t mlen = 1u + s1.cond_len + 6u + s2.cond_len + 1u;
        char* mbuf = work_arena.alloc<char>(mlen + 1u);
        if (mbuf) {
          uint32_t p2 = 0u;
          mbuf[p2++] = '(';
          for (uint32_t z = 0u; z < s1.cond_len; ++z) mbuf[p2++] = c1[z];
          const char* mid = ") || (";
          for (uint32_t z = 0u; z < 6u; ++z) mbuf[p2++] = mid[z];
          for (uint32_t z = 0u; z < s2.cond_len; ++z) mbuf[p2++] = c2[z];
          mbuf[p2++] = ')';
          mbuf[p2] = '\0';
          s1.synth = mbuf;
          s1.cond_off = 0xFFFFFFFFu;
          s1.cond_len = p2;
          s2.kind = 5u;
          changed = true;
          any_change = true;
        }
      }
    }
    if (changed) continue;

    // V5-1: Rule 5 epilogue folding helper (called both pre-Rule-4 and as post-Rule-4c fallback):
    // Supports straight-line epilogues (<= 24 stmts) ending in `return ...;` / `{ ... return ...; }` (kind 0 or 4)
    // or `__builtin_trap();`, balanced structured `if`/`else` epilogues (<= 16 stmts, no gotos/labels/loops),
    // and depth-0 cold EOF noreturn blocks (1..12 balanced stmts preceded by a terminator, ending at EOF).
    auto try_rule5 = [&](bool is_fallback) -> bool {
      for (uint32_t a = 0u; a + 1u < acount; ++a) {
        const SLine& sl = stmts[active[a]];
        if (sl.kind != 1u) continue;
        const uint32_t refs = count_refs(sl.label_id, acount);
        if (refs == 0u) continue;
        const int32_t ld = depth_arr[a];

        int32_t ret_idx = -1;
        int32_t rel_d = 0;
        bool has_braces = false;
        bool valid_scan = true;
        bool reached_eof = false;
        for (uint32_t k = a + 1u; k < acount && k <= a + 24u; ++k) {
          if (depth_arr[k] < ld) { valid_scan = false; break; }
          const SLine& sk = stmts[active[k]];
          if (sk.kind != 0u && sk.kind != 4u) { valid_scan = false; break; }
          if (sk.kind == 4u) {
            if (!sk.synth) { valid_scan = false; break; }
            if (starts_with(sk.synth, sk.synth_len, "    do {", 8u) ||
                starts_with(sk.synth, sk.synth_len, "    while (", 11u) ||
                starts_with(sk.synth, sk.synth_len, "    } while (", 13u) ||
                ends_with(sk.synth, sk.synth_len, "break;", 6u) ||
                ends_with(sk.synth, sk.synth_len, "continue;", 9u)) {
              valid_scan = false;
              break;
            }
          }
          const bool is_eh = is_else_open(k);
          if (sk.brace_delta < 0) {
            rel_d += sk.brace_delta;
            if (rel_d < 0) { valid_scan = false; break; }
          }
          if (sk.brace_delta != 0 || is_eh) has_braces = true;
          if (rel_d == 0 && !is_eh && sk.brace_delta == 0) {
            if (is_return_stmt(sk) || is_trap_stmt(sk)) {
              if (!has_braces || (k - a) <= 16u) {
                ret_idx = static_cast<int32_t>(k);
              }
              break;
            }
          }
          if (sk.brace_delta > 0) rel_d += sk.brace_delta;
          if (k + 1u == acount) reached_eof = true;
        }

        bool is_cold_eof = false;
        if (is_fallback && ret_idx < 0 && valid_scan && reached_eof && rel_d == 0 && ld == 0 &&
            a > 0u && depth_arr[a - 1u] == 0 && is_terminator(stmts[active[a - 1u]])) {
          const uint32_t rem = (acount - 1u) - a;
          const SLine& last_sl = stmts[active[acount - 1u]];
          if (rem >= 1u && rem <= 12u && last_sl.kind == 0u) {
            const char* lp = nullptr;
            uint32_t ll = 0u;
            if (get_stmt_text(last_sl, &lp, &ll) && ends_with(lp, ll, ");", 2u)) {
              uint32_t p = 0u;
              while (p < ll && lp[p] == ' ') ++p;
              // Skip optional simple register assignment prefix `xN = ` or `wN = ` or `dN = `
              uint32_t eq = p;
              while (eq < ll && ((lp[eq] >= 'a' && lp[eq] <= 'z') || (lp[eq] >= '0' && lp[eq] <= '9') || lp[eq] == '_')) ++eq;
              if (eq > p && eq + 3u <= ll && lp[eq] == ' ' && lp[eq + 1u] == '=' && lp[eq + 2u] == ' ') {
                p = eq + 3u;
              }
              // Require an unconditional direct call `ident(...);`, excluding control keywords and casts `(type)...`
              auto is_id0 = [](char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'; };
              auto is_id = [](char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_'; };
              if (p < ll && is_id0(lp[p])) {
                uint32_t id_end = p + 1u;
                while (id_end < ll && is_id(lp[id_end])) ++id_end;
                const uint32_t id_len = id_end - p;
                const bool is_kw = (id_len == 2u && lp[p] == 'i' && lp[p + 1u] == 'f') ||
                                   (id_len == 3u && lp[p] == 'f' && lp[p + 1u] == 'o' && lp[p + 2u] == 'r') ||
                                   (id_len == 5u && starts_with(lp + p, id_len, "while", 5u)) ||
                                   (id_len == 6u && starts_with(lp + p, id_len, "switch", 6u)) ||
                                   (id_len == 6u && starts_with(lp + p, id_len, "return", 6u)) ||
                                   (id_len == 6u && starts_with(lp + p, id_len, "sizeof", 6u));
                if (!is_kw && id_end < ll && lp[id_end] == '(') {
                  // Ensure the `(` at id_end matches the closing `)` right before `;`
                  int32_t pdepth = 0;
                  bool matches_end = false;
                  for (uint32_t q = id_end; q + 1u < ll; ++q) {
                    if (lp[q] == '(') ++pdepth;
                    else if (lp[q] == ')') {
                      --pdepth;
                      if (pdepth == 0) {
                        matches_end = (q + 2u == ll && lp[q + 1u] == ';');
                        break;
                      }
                    }
                  }
                  if (matches_end) {
                    ret_idx = static_cast<int32_t>(acount - 1u);
                    is_cold_eof = true;
                  }
                }
              }
            }
          }
        }
        if (ret_idx < 0) continue;

        const uint32_t ep_cnt = static_cast<uint32_t>(ret_idx) - a;
        if (ep_cnt == 0u) continue;
        // Pre-Rule-4 skip: defer duplicating a multi-stmt 1-ref fallthrough epilogue so Rule 3/V4-1/Rule 4
        // can form clean `if/else` first; the post-Rule-4c fallback (`is_fallback == true`) folds any remainder.
        if (!is_fallback && !is_cold_eof && ep_cnt > 1u && refs == 1u && a > 0u &&
            depth_arr[a - 1u] == ld && !is_terminator(stmts[active[a - 1u]])) {
          continue;
        }
        if (refs * ep_cnt > 320u) continue;

        // Compute combined inline epilogue text (bounded <= 2400 bytes).
        // Emit multi-line indented statements whenever wrapping a multi-statement
        // epilogue (or any statement with an embedded newline) so frame restores
        // like `sp = sp + N;` sit on their own line for `compute_constant_frame_deltas`.
        const bool wrap_braces = (ep_cnt > 1u) || has_braces || (stmts[active[a + 1u]].kind == 4u);
        bool ep_has_newline = false;
        bool ep_has_sp_restore = false;
        bool ep_has_tail_call = false;
        uint32_t ep_sublines = 0u;
        uint32_t ep_raw_chars = 0u;
        bool text_ok = true;
        for (uint32_t e = 0u; e < ep_cnt; ++e) {
          const SLine& se = stmts[active[a + 1u + e]];
          const char* sptr = nullptr;
          uint32_t slen = 0u;
          if (!get_stmt_text(se, &sptr, &slen)) { text_ok = false; break; }
          uint32_t pos = strip4_ptr(sptr, slen);
          while (pos < slen) {
            uint32_t nl = pos;
            while (nl < slen && sptr[nl] != '\n') ++nl;
            if (nl < slen) ep_has_newline = true;
            uint32_t ls = pos;
            while (ls < nl && sptr[ls] == ' ') ++ls;
            if (ls < nl) {
              const char* sub_p = sptr + ls;
              const uint32_t sub_l = nl - ls;
              if (starts_with(sub_p, sub_l, "sp = sp + ", 10u) ||
                  starts_with(sub_p, sub_l, "sp += ", 6u)) {
                ep_has_sp_restore = true;
              }
              ep_has_tail_call = starts_with(sub_p, sub_l, "return sub_", 11u);
              ep_raw_chars += sub_l;
              ++ep_sublines;
            }
            pos = (nl < slen) ? (nl + 1u) : slen;
          }
        }
        const bool multi_line_ep =
            wrap_braces && (ep_has_newline || (ep_has_sp_restore && ep_has_tail_call));
        const uint32_t ep_bytes = multi_line_ep
            ? (ep_raw_chars + ep_sublines * 9u)  // "\n        " before each sub-line
            : (ep_raw_chars + (ep_sublines > 0u ? (ep_sublines - 1u) : 0u));
        if (!text_ok || ep_sublines == 0u || ep_bytes == 0u || ep_bytes > 2400u) continue;
        if (r5_total_added + refs * ep_bytes > tb.cap / 4u) continue;

        char* ep_txt = work_arena.alloc<char>(ep_bytes + 4u);
        if (!ep_txt) continue;
        uint32_t ep_len = 0u;
        uint32_t emitted_sub = 0u;
        for (uint32_t e = 0u; e < ep_cnt; ++e) {
          const SLine& se = stmts[active[a + 1u + e]];
          const char* ss = nullptr;
          uint32_t slen = 0u;
          get_stmt_text(se, &ss, &slen);
          uint32_t pos = strip4_ptr(ss, slen);
          while (pos < slen) {
            uint32_t nl = pos;
            while (nl < slen && ss[nl] != '\n') ++nl;
            uint32_t ls = pos;
            while (ls < nl && ss[ls] == ' ') ++ls;
            if (ls < nl) {
              if (multi_line_ep) {
                ep_txt[ep_len++] = '\n';
                for (uint32_t sp = 0u; sp < 8u; ++sp) ep_txt[ep_len++] = ' ';
              } else if (emitted_sub > 0u) {
                ep_txt[ep_len++] = ' ';
              }
              for (uint32_t z = ls; z < nl; ++z) ep_txt[ep_len++] = ss[z];
              ++emitted_sub;
            }
            pos = (nl < slen) ? (nl + 1u) : slen;
          }
        }
        ep_txt[ep_len] = '\0';

        uint32_t rewritten = 0u;
        for (uint32_t k = 0u; k < acount; ++k) {
          SLine& sk = stmts[active[k]];
          if (sk.kind == 3u && sk.label_id == sl.label_id) {
            uint32_t rlen = 0u;
            const char* rtxt = (!wrap_braces)
                ? alloc_synth(work_arena, "    ", 4u, ep_txt, ep_len, "", 0u, &rlen)
                : (multi_line_ep
                    ? alloc_synth(work_arena, "    {", 5u, ep_txt, ep_len, "\n    }", 6u, &rlen)
                    : alloc_synth(work_arena, "    { ", 6u, ep_txt, ep_len, " }", 2u, &rlen));
            if (rtxt) {
              sk.kind = 4u; sk.synth = rtxt; sk.synth_len = rlen; sk.brace_delta = 0;
              r5_total_added += ep_len;
              ++rewritten;
            }
          } else if (sk.kind == 2u && sk.label_id == sl.label_id) {
            const char* cptr = (sk.cond_off == 0xFFFFFFFFu) ? sk.synth : (tb.data + sk.cond_off);
            const uint32_t extra = (!wrap_braces) ? 2u : (multi_line_ep ? 9u : 6u);
            const uint32_t total = 8u + sk.cond_len + extra + ep_len;
            char* rtxt = work_arena.alloc<char>(total + 1u);
            if (rtxt) {
              uint32_t wp2 = 0u;
              const char* pfx = "    if (";
              for (uint32_t z = 0u; z < 8u; ++z) rtxt[wp2++] = pfx[z];
              for (uint32_t z = 0u; z < sk.cond_len; ++z) rtxt[wp2++] = cptr[z];
              if (!wrap_braces) {
                rtxt[wp2++] = ')'; rtxt[wp2++] = ' ';
                for (uint32_t z = 0u; z < ep_len; ++z) rtxt[wp2++] = ep_txt[z];
              } else if (multi_line_ep) {
                const char* mid = ") {";
                for (uint32_t z = 0u; z < 3u; ++z) rtxt[wp2++] = mid[z];
                for (uint32_t z = 0u; z < ep_len; ++z) rtxt[wp2++] = ep_txt[z];
                const char* tail = "\n    }";
                for (uint32_t z = 0u; z < 6u; ++z) rtxt[wp2++] = tail[z];
              } else {
                const char* mid = ") { ";
                for (uint32_t z = 0u; z < 4u; ++z) rtxt[wp2++] = mid[z];
                for (uint32_t z = 0u; z < ep_len; ++z) rtxt[wp2++] = ep_txt[z];
                rtxt[wp2++] = ' '; rtxt[wp2++] = '}';
              }
              rtxt[wp2] = '\0';
              sk.kind = 4u; sk.synth = rtxt; sk.synth_len = wp2; sk.brace_delta = 0;
              r5_total_added += ep_len;
              ++rewritten;
            }
          }
        }
        if (rewritten > 0u) {
          if (is_cold_eof && rewritten == refs) {
            for (uint32_t k = a; k < acount; ++k) stmts[active[k]].kind = 5u;
          }
          any_change = true;
          return true;
        }
      }
      return false;
    };

    if (try_rule5(false)) { changed = true; continue; }

    // Rule 8 + V5-3b: Loop-continue folding with proper nested-loop stack tracking:
    // (a) L_cont: immediately before loop closing brace -> continue;
    // (b) V5-3b: L_hdr: immediately before `while (1) {` or `do { ... } while (W);` with back-edges
    //     at loop_depth == 0 -> convert `do-while(W)` to `while (1) { ... if (!(W)) break; }` and emit `continue;`.
    for (uint32_t a = 0u; a < acount && !changed; ++a) {
      const SLine& sh = stmts[active[a]];
      if (sh.kind != 4u || sh.brace_delta != 1 || !sh.synth) continue;
      const bool is_do = starts_with(sh.synth, sh.synth_len, "    do {", 8u);
      const bool is_while1 = starts_with(sh.synth, sh.synth_len, "    while (1) {", 15u);
      const bool is_while_any = starts_with(sh.synth, sh.synth_len, "    while (", 11u);
      if (!is_do && !is_while_any) continue;
      const int32_t ld = depth_arr[a];
      int32_t close_idx = -1;
      for (uint32_t k = a + 1u; k < acount; ++k) {
        if (depth_arr[k] == ld && stmts[active[k]].brace_delta == -1) {
          close_idx = static_cast<int32_t>(k);
          break;
        }
      }
      if (close_idx < 2) continue;
      const uint32_t ci = static_cast<uint32_t>(close_idx);

      // Rule 8a: L_cont: immediately before loop closing brace (including consecutive labels)
      if (stmts[active[ci - 1u]].kind == 1u && depth_arr[ci - 1u] == ld + 1) {
        uint32_t cont_first = ci - 1u;
        while (cont_first > a + 1u && stmts[active[cont_first - 1u]].kind == 1u && depth_arr[cont_first - 1u] == ld + 1) {
          --cont_first;
        }
        auto is_cont_lbl = [&](uint64_t lid) -> bool {
          for (uint32_t c = cont_first; c < ci; ++c) {
            if (stmts[active[c]].label_id == lid) return true;
          }
          return false;
        };
        int32_t loop_stack[32];
        uint32_t loop_depth = 0u;
        for (uint32_t k = a + 1u; k < ci - 1u; ++k) {
          SLine& sk = stmts[active[k]];
          if (sk.kind == 4u && sk.brace_delta == 1 && sk.synth &&
              (starts_with(sk.synth, sk.synth_len, "    do {", 8u) ||
               starts_with(sk.synth, sk.synth_len, "    while (", 11u))) {
            if (loop_depth < 32u) loop_stack[loop_depth++] = depth_arr[k];
            else break;
            continue;
          }
          if (sk.kind == 4u && sk.brace_delta == -1 && loop_depth > 0u &&
              depth_arr[k] == loop_stack[loop_depth - 1u]) {
            --loop_depth;
            continue;
          }
          if (loop_depth > 0u) continue;
          if (sk.kind == 3u && is_cont_lbl(sk.label_id)) {
            uint32_t clen2 = 0u;
            const char* ctxt = alloc_synth(work_arena, "    continue;", 13u, "", 0u, "", 0u, &clen2);
            if (ctxt) { sk.kind = 4u; sk.synth = ctxt; sk.synth_len = clen2; changed = true; any_change = true; }
          } else if (sk.kind == 2u && is_cont_lbl(sk.label_id)) {
            const char* cptr = (sk.cond_off == 0xFFFFFFFFu) ? sk.synth : (tb.data + sk.cond_off);
            uint32_t clen2 = 0u;
            const char* ctxt = alloc_synth(work_arena, "    if (", 8u, cptr, sk.cond_len, ") continue;", 11u, &clen2);
            if (ctxt) { sk.kind = 4u; sk.synth = ctxt; sk.synth_len = clen2; changed = true; any_change = true; }
          }
        }
        if (changed) break;
      }

      // V5-3b: L_hdr: immediately before `while (1) {` or `do { ... } while (W);`
      if ((is_while1 || is_do) && a > 0u && stmts[active[a - 1u]].kind == 1u && depth_arr[a - 1u] == ld) {
        const uint64_t hdr_lid = stmts[active[a - 1u]].label_id;
        const SLine& scls = stmts[active[ci]];
        const char* w_ptr = nullptr;
        uint32_t w_len = 0u;
        bool convert_do_to_while1 = false;
        if (is_do) {
          if (!scls.synth || scls.synth_len <= 15u ||
              !starts_with(scls.synth, scls.synth_len, "    } while (", 13u) ||
              !ends_with(scls.synth, scls.synth_len, ");", 2u)) {
            continue;
          }
          w_ptr = scls.synth + 13u;
          w_len = scls.synth_len - 15u;
          convert_do_to_while1 = !(w_len == 1u && w_ptr[0] == '1');
        }
        uint32_t hit_cnt = 0u;
        bool has_bare_cont = false;
        int32_t loop_stack[32];
        uint32_t loop_depth = 0u;
        for (uint32_t k = a + 1u; k < ci; ++k) {
          const SLine& sk = stmts[active[k]];
          if (sk.kind == 4u && sk.brace_delta == 1 && sk.synth &&
              (starts_with(sk.synth, sk.synth_len, "    do {", 8u) ||
               starts_with(sk.synth, sk.synth_len, "    while (", 11u))) {
            if (loop_depth < 32u) loop_stack[loop_depth++] = depth_arr[k];
            else { hit_cnt = 0u; break; }
            continue;
          }
          if (sk.kind == 4u && sk.brace_delta == -1 && loop_depth > 0u &&
              depth_arr[k] == loop_stack[loop_depth - 1u]) {
            --loop_depth;
            continue;
          }
          if (loop_depth > 0u) continue;
          if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == hdr_lid) {
            ++hit_cnt;
          } else if (convert_do_to_while1 && sk.kind == 4u && sk.synth &&
                     ends_with(sk.synth, sk.synth_len, "continue;", 9u)) {
            has_bare_cont = true;
          }
        }
        if (hit_cnt > 0u && !has_bare_cont && (!convert_do_to_while1 || n + 1u < cap)) {
          uint32_t w1len = 0u, brklen = 0u, w1clen = 0u;
          const char* w1_hdr = convert_do_to_while1 ? alloc_synth(work_arena, "    while (1) {", 15u, "", 0u, "", 0u, &w1len) : "";
          const char* brk_txt = convert_do_to_while1 ? alloc_neg_cond(work_arena, w_ptr, w_len, "    if (", 8u, ") break;", 8u, &brklen) : "";
          const char* w1_cls = convert_do_to_while1 ? alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &w1clen) : "";
          if (w1_hdr && brk_txt && w1_cls) {
            const uint32_t lp_pos = active[a];
            const uint32_t ci_pos = active[ci];
            const uint16_t lp_ind = sh.indent;
            const uint32_t ci_oline = scls.orig_line;
            loop_depth = 0u;
            for (uint32_t k = a + 1u; k < ci; ++k) {
              SLine& sk = stmts[active[k]];
              if (sk.kind == 4u && sk.brace_delta == 1 && sk.synth &&
                  (starts_with(sk.synth, sk.synth_len, "    do {", 8u) ||
                   starts_with(sk.synth, sk.synth_len, "    while (", 11u))) {
                if (loop_depth < 32u) loop_stack[loop_depth++] = depth_arr[k];
                else break;
                continue;
              }
              if (sk.kind == 4u && sk.brace_delta == -1 && loop_depth > 0u &&
                  depth_arr[k] == loop_stack[loop_depth - 1u]) {
                --loop_depth;
                continue;
              }
              if (loop_depth > 0u) continue;
              if (sk.kind == 3u && sk.label_id == hdr_lid) {
                uint32_t clen2 = 0u;
                const char* ctxt = alloc_synth(work_arena, "    continue;", 13u, "", 0u, "", 0u, &clen2);
                if (ctxt) { sk.kind = 4u; sk.synth = ctxt; sk.synth_len = clen2; changed = true; any_change = true; }
              } else if (sk.kind == 2u && sk.label_id == hdr_lid) {
                const char* cptr = (sk.cond_off == 0xFFFFFFFFu) ? sk.synth : (tb.data + sk.cond_off);
                uint32_t clen2 = 0u;
                const char* ctxt = alloc_synth(work_arena, "    if (", 8u, cptr, sk.cond_len, ") continue;", 11u, &clen2);
                if (ctxt) { sk.kind = 4u; sk.synth = ctxt; sk.synth_len = clen2; changed = true; any_change = true; }
              }
            }
            if (changed && convert_do_to_while1) {
              stmts[lp_pos].synth = w1_hdr;
              stmts[lp_pos].synth_len = w1len;
              stmts[ci_pos].synth = w1_cls;
              stmts[ci_pos].synth_len = w1clen;
              SLine brk_sl{};
              brk_sl.kind = 4u; brk_sl.synth = brk_txt; brk_sl.synth_len = brklen; brk_sl.brace_delta = 0;
              brk_sl.indent = static_cast<uint16_t>(lp_ind + 1u);
              brk_sl.orig_line = ci_oline;
              insert_before(ci_pos, brk_sl);
            }
          }
        }
      }
    }
    if (changed) continue;

    // Rule 6 (V5-5): Loop-exit goto -> break; with nested-loop tracking & `else`-skipping across enclosing IF/ELSE.
    for (uint32_t a = 0u; a < acount && !changed; ++a) {
      const SLine& sh = stmts[active[a]];
      if (sh.kind != 4u || sh.brace_delta != 1 || !sh.synth) continue;
      const bool is_loop_hdr = starts_with(sh.synth, sh.synth_len, "    do {", 8u) ||
                               starts_with(sh.synth, sh.synth_len, "    while (", 11u);
      if (!is_loop_hdr) continue;
      const int32_t ld = depth_arr[a];
      int32_t close_idx = -1;
      for (uint32_t k = a + 1u; k < acount; ++k) {
        if (depth_arr[k] == ld && stmts[active[k]].brace_delta == -1) {
          close_idx = static_cast<int32_t>(k);
          break;
        }
      }
      if (close_idx < 0 || static_cast<uint32_t>(close_idx) + 1u >= acount) continue;
      int32_t cur_d = ld;
      uint32_t nxt = static_cast<uint32_t>(close_idx) + 1u;
      while (nxt < acount && !(stmts[active[nxt]].kind == 1u && depth_arr[nxt] == cur_d)) {
        if (cur_d <= 0) break;
        const uint32_t stepped = step_out_if_else(nxt, cur_d, acount);
        if (stepped == 0u) break;
        --cur_d;
        nxt = stepped;
      }
      if (nxt >= acount || stmts[active[nxt]].kind != 1u || depth_arr[nxt] != cur_d) continue;
      uint32_t exit_end = nxt + 1u;
      while (exit_end < acount && stmts[active[exit_end]].kind == 1u && depth_arr[exit_end] == cur_d) {
        ++exit_end;
      }
      auto is_exit_lbl = [&](uint64_t lid) -> bool {
        for (uint32_t e = nxt; e < exit_end; ++e) {
          if (stmts[active[e]].label_id == lid) return true;
        }
        return false;
      };
      int32_t loop_stack[32];
      uint32_t loop_depth = 0u;
      for (uint32_t k = a + 1u; k < static_cast<uint32_t>(close_idx); ++k) {
        SLine& sk = stmts[active[k]];
        if (sk.kind == 4u && sk.brace_delta == 1 && sk.synth &&
            (starts_with(sk.synth, sk.synth_len, "    do {", 8u) ||
             starts_with(sk.synth, sk.synth_len, "    while (", 11u))) {
          if (loop_depth < 32u) loop_stack[loop_depth++] = depth_arr[k];
          else break;
          continue;
        }
        if (sk.kind == 4u && sk.brace_delta == -1 && loop_depth > 0u &&
            depth_arr[k] == loop_stack[loop_depth - 1u]) {
          --loop_depth;
          continue;
        }
        if (loop_depth > 0u) continue;
        if (sk.kind == 3u && is_exit_lbl(sk.label_id)) {
          uint32_t blen = 0u;
          const char* btxt = alloc_synth(work_arena, "    break;", 10u, "", 0u, "", 0u, &blen);
          if (btxt) { sk.kind = 4u; sk.synth = btxt; sk.synth_len = blen; changed = true; any_change = true; }
        } else if (sk.kind == 2u && is_exit_lbl(sk.label_id)) {
          uint32_t blen = 0u;
          const char* btxt = alloc_synth(work_arena, "    if (", 8u, (sk.cond_off == 0xFFFFFFFFu ? sk.synth : (tb.data + sk.cond_off)), sk.cond_len, ") break;", 8u, &blen);
          if (btxt) { sk.kind = 4u; sk.synth = btxt; sk.synth_len = blen; changed = true; any_change = true; }
        }
      }
    }
    if (changed) continue;

    // Rule 1 (V5-2): GCC inverted loop: goto L_cond; L_body: <body>; L_cond: <0..12 straight stmts>; if (C) goto L_body;
    // Guarded by has_cross_entry(b, c, acount); supports refs(L_cond) >= 1 when no ref lies inside (b, e].
    for (uint32_t g = 0u; g + 3u < acount && !changed; ++g) {
      const SLine& sg = stmts[active[g]];
      if (sg.kind != 3u) continue;
      const int32_t gd = depth_arr[g];
      const uint32_t b = g + 1u;
      if (depth_arr[b] != gd || stmts[active[b]].kind != 1u) continue;
      const uint64_t l_cond = sg.label_id;
      const uint64_t l_body = stmts[active[b]].label_id;
      if (l_cond == l_body) continue;
      const uint32_t cond_refs = count_refs(l_cond, acount);
      if (cond_refs == 0u || count_refs(l_body, acount) != 1u) continue;

      int32_t c_idx = -1;
      for (uint32_t k = b + 1u; k < acount; ++k) {
        if (depth_arr[k] < gd) break;
        if (depth_arr[k] == gd && stmts[active[k]].kind == 1u && stmts[active[k]].label_id == l_cond) {
          c_idx = static_cast<int32_t>(k);
          break;
        }
      }
      if (c_idx < 0 || static_cast<uint32_t>(c_idx) <= b + 1u) continue;
      const uint32_t c = static_cast<uint32_t>(c_idx);
      if (has_cross_entry(b, c, acount) || has_bare_loop_ctrl(b + 1u, c, gd)) continue;

      int32_t e_idx = -1;
      for (uint32_t k = c + 1u; k < acount && k <= c + 13u; ++k) {
        if (depth_arr[k] != gd) break;
        const SLine& sk = stmts[active[k]];
        if (sk.kind == 2u && sk.label_id == l_body) {
          e_idx = static_cast<int32_t>(k);
          break;
        }
        if (sk.kind != 0u) break;
      }
      if (e_idx < 0) continue;
      const uint32_t e = static_cast<uint32_t>(e_idx);
      if (cond_refs > 1u) {
        bool cond_ref_blocked = false;
        for (uint32_t k = b + 1u; k < acount; ++k) {
          const SLine& sk = stmts[active[k]];
          if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == l_cond) {
            if (k <= e || depth_arr[k] == gd) {
              cond_ref_blocked = true;
              break;
            }
          }
        }
        if (cond_ref_blocked) continue;
      }
      const SLine se_copy = stmts[active[e]];
      const uint16_t base_indent = stmts[active[g]].indent;

      if (c + 1u == e) {
        uint32_t slen = 0u;
        const char* hdr = alloc_synth(work_arena, "    while (", 11u, (se_copy.cond_off == 0xFFFFFFFFu ? se_copy.synth : (tb.data + se_copy.cond_off)), se_copy.cond_len, ") {", 3u, &slen);
        uint32_t clen = 0u;
        const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
        if (hdr && cls) {
          if (cond_refs > 1u) {
            stmts[active[g]] = stmts[active[c]];
            stmts[active[b]].kind = 4u; stmts[active[b]].synth = hdr; stmts[active[b]].synth_len = slen; stmts[active[b]].brace_delta = 1;
            stmts[active[b]].indent = base_indent;
          } else {
            stmts[active[g]].kind = 4u; stmts[active[g]].synth = hdr; stmts[active[g]].synth_len = slen; stmts[active[g]].brace_delta = 1;
            stmts[active[b]].kind = 5u;
          }
          stmts[active[c]].kind = 5u;
          stmts[active[e]].kind = 4u; stmts[active[e]].synth = cls; stmts[active[e]].synth_len = clen; stmts[active[e]].brace_delta = -1;
          for (uint32_t k = b + 1u; k < c; ++k) stmts[active[k]].indent++;
          changed = true;
          any_change = true;
        }
      } else {
        const uint32_t ncond = e - (c + 1u);
        if (n + ncond + 3u < cap) {
          uint32_t hlen = 0u, blen = 0u, clen = 0u;
          const char* hdr = alloc_synth(work_arena, "    while (1) {", 15u, "", 0u, "", 0u, &hlen);
          const char* brk = alloc_neg_cond(work_arena, (se_copy.cond_off == 0xFFFFFFFFu ? se_copy.synth : (tb.data + se_copy.cond_off)), se_copy.cond_len, "    if (", 8u, ") break;", 8u, &blen);
          const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
          if (hdr && brk && cls) {
            SLine cond_buf[16];
            for (uint32_t k = 0u; k < ncond; ++k) {
              cond_buf[k] = stmts[active[c + 1u + k]];
              cond_buf[k].indent++;
              stmts[active[c + 1u + k]].kind = 5u;
            }
            if (cond_refs > 1u) {
              stmts[active[g]] = stmts[active[c]];
              stmts[active[b]].kind = 4u; stmts[active[b]].synth = hdr; stmts[active[b]].synth_len = hlen; stmts[active[b]].brace_delta = 1;
              stmts[active[b]].indent = base_indent;
            } else {
              stmts[active[g]].kind = 4u; stmts[active[g]].synth = hdr; stmts[active[g]].synth_len = hlen; stmts[active[g]].brace_delta = 1;
              stmts[active[b]].kind = 5u;
            }
            stmts[active[c]].kind = 5u;
            stmts[active[e]].kind = 4u; stmts[active[e]].synth = cls; stmts[active[e]].synth_len = clen; stmts[active[e]].brace_delta = -1;
            for (uint32_t k = b + 1u; k < c; ++k) stmts[active[k]].indent++;
            uint32_t ins_pos = active[b] + 1u;
            for (uint32_t k = 0u; k < ncond; ++k) {
              insert_before(ins_pos++, cond_buf[k]);
            }
            SLine brk_sl{};
            brk_sl.kind = 4u; brk_sl.synth = brk; brk_sl.synth_len = blen;
            brk_sl.indent = static_cast<uint16_t>(base_indent + 1u);
            brk_sl.orig_line = se_copy.orig_line;
            insert_before(ins_pos, brk_sl);
            changed = true;
            any_change = true;
          }
        }
      }
    }
    if (changed) continue;

    // V4-3 (V5-3c): GCC Pre-Header Alt-Branch Loop Rotation (cap raised 16 -> 64, allows both `if (C) goto` and `goto`):
    for (uint32_t g = 0u; g + 4u < acount && !changed; ++g) {
      const SLine& sg = stmts[active[g]];
      if (sg.kind != 3u) continue;
      const int32_t gd = depth_arr[g];
      const uint32_t alt = g + 1u;
      if (depth_arr[alt] != gd || stmts[active[alt]].kind != 1u) continue;
      const uint64_t l_hdr = sg.label_id;
      const uint64_t l_alt = stmts[active[alt]].label_id;
      if (l_alt == l_hdr || count_refs(l_alt, acount) != 1u) continue;

      int32_t hdr_idx = -1;
      int32_t rel_d = 0;
      for (uint32_t k = alt + 1u; k < acount && k <= alt + 65u; ++k) {
        if (depth_arr[k] < gd) break;
        const SLine& sk = stmts[active[k]];
        if (sk.brace_delta < 0) rel_d += sk.brace_delta;
        if (rel_d < 0) break;
        if (rel_d == 0 && sk.kind == 1u && sk.label_id == l_hdr) {
          hdr_idx = static_cast<int32_t>(k);
          break;
        }
        if (sk.brace_delta > 0) rel_d += sk.brace_delta;
      }
      if (hdr_idx < 0 || rel_d != 0) continue;
      const uint32_t h = static_cast<uint32_t>(hdr_idx);
      const uint32_t alt_cnt = h - (alt + 1u);
      if (alt_cnt == 0u || alt_cnt > 64u) continue;
      if (has_cross_entry(alt, h, acount) || has_bare_loop_ctrl(alt + 1u, h, gd)) continue;

      const uint32_t lp = h + 1u;
      if (lp + 2u >= acount || depth_arr[lp] != gd) continue;
      const SLine& slp = stmts[active[lp]];
      if (slp.kind != 4u || slp.brace_delta != 1 || !slp.synth) continue;
      const bool is_do = starts_with(slp.synth, slp.synth_len, "    do {", 8u);
      const bool is_while1 = starts_with(slp.synth, slp.synth_len, "    while (1) {", 15u);
      if (!is_do && !is_while1) continue;

      int32_t close_idx = -1;
      for (uint32_t k = lp + 1u; k < acount; ++k) {
        if (depth_arr[k] == gd && stmts[active[k]].brace_delta == -1) {
          close_idx = static_cast<int32_t>(k);
          break;
        }
      }
      if (close_idx < 0) continue;
      const uint32_t ci = static_cast<uint32_t>(close_idx);
      const SLine& scls = stmts[active[ci]];
      const char* w_ptr = nullptr;
      uint32_t w_len = 0u;
      bool convert_do_to_while1 = false;
      if (is_do) {
        if (!scls.synth || scls.synth_len <= 15u ||
            !starts_with(scls.synth, scls.synth_len, "    } while (", 13u) ||
            !ends_with(scls.synth, scls.synth_len, ");", 2u)) {
          continue;
        }
        w_ptr = scls.synth + 13u;
        w_len = scls.synth_len - 15u;
        convert_do_to_while1 = !(w_len == 1u && w_ptr[0] == '1');
      }

      // Find the single `if (C) goto L_alt;` or `goto L_alt;` directly inside this loop (loop_depth == 0)
      int32_t j_idx = -1;
      bool has_bare_cont = false;
      int32_t loop_stack[32];
      uint32_t loop_depth = 0u;
      for (uint32_t k = lp + 1u; k < ci; ++k) {
        const SLine& sk = stmts[active[k]];
        if (sk.kind == 4u && sk.brace_delta == 1 && sk.synth &&
            (starts_with(sk.synth, sk.synth_len, "    do {", 8u) ||
             starts_with(sk.synth, sk.synth_len, "    while (", 11u))) {
          if (loop_depth < 32u) loop_stack[loop_depth++] = depth_arr[k];
          else { j_idx = -1; break; }
          continue;
        }
        if (sk.kind == 4u && sk.brace_delta == -1 && loop_depth > 0u &&
            depth_arr[k] == loop_stack[loop_depth - 1u]) {
          --loop_depth;
          continue;
        }
        if (loop_depth > 0u) continue;
        if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == l_alt) {
          j_idx = static_cast<int32_t>(k);
        } else if (convert_do_to_while1 && sk.kind == 4u && sk.synth &&
                   ends_with(sk.synth, sk.synth_len, "continue;", 9u)) {
          has_bare_cont = true;
        }
      }
      if (j_idx < 0 || has_bare_cont) continue;
      if (n + alt_cnt + 4u >= cap) continue;

      const uint32_t ju = static_cast<uint32_t>(j_idx);
      const SLine sj_copy = stmts[active[ju]];
      const uint32_t j_stmt_pos = active[ju];
      const uint32_t lp_stmt_pos = active[lp];
      const uint32_t ci_stmt_pos = active[ci];
      const uint16_t src_base_indent = stmts[active[g]].indent;
      const uint16_t lp_indent = slp.indent;
      const uint32_t ci_orig_line = scls.orig_line;

      SLine alt_buf[64];
      for (uint32_t k = 0u; k < alt_cnt; ++k) alt_buf[k] = stmts[active[alt + 1u + k]];
      const bool need_cont = !is_terminator(alt_buf[alt_cnt - 1u]);

      uint32_t hlen = 0u, clen = 0u, contlen = 0u;
      const char* if_hdr = "";
      const char* if_cls = "";
      if (sj_copy.kind == 2u) {
        const char* cptr = (sj_copy.cond_off == 0xFFFFFFFFu) ? sj_copy.synth : (tb.data + sj_copy.cond_off);
        if_hdr = alloc_synth(work_arena, "    if (", 8u, cptr, sj_copy.cond_len, ") {", 3u, &hlen);
        if_cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
      }
      const char* cont_txt = need_cont ? alloc_synth(work_arena, "    continue;", 13u, "", 0u, "", 0u, &contlen) : "";
      uint32_t w1len = 0u, brklen = 0u, w1clen = 0u;
      const char* w1_hdr = convert_do_to_while1 ? alloc_synth(work_arena, "    while (1) {", 15u, "", 0u, "", 0u, &w1len) : "";
      const char* brk_txt = convert_do_to_while1 ? alloc_neg_cond(work_arena, w_ptr, w_len, "    if (", 8u, ") break;", 8u, &brklen) : "";
      const char* w1_cls = convert_do_to_while1 ? alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &w1clen) : "";

      if (if_hdr && if_cls && cont_txt && w1_hdr && brk_txt && w1_cls) {
        stmts[active[g]].kind = 5u;
        for (uint32_t k = alt; k < h; ++k) stmts[active[k]].kind = 5u;
        if (convert_do_to_while1) {
          stmts[lp_stmt_pos].synth = w1_hdr;
          stmts[lp_stmt_pos].synth_len = w1len;
          stmts[ci_stmt_pos].synth = w1_cls;
          stmts[ci_stmt_pos].synth_len = w1clen;
          SLine brk_sl{};
          brk_sl.kind = 4u; brk_sl.synth = brk_txt; brk_sl.synth_len = brklen; brk_sl.brace_delta = 0;
          brk_sl.indent = static_cast<uint16_t>(lp_indent + 1u);
          brk_sl.orig_line = ci_orig_line;
          insert_before(ci_stmt_pos, brk_sl);  // ci_stmt_pos > j_stmt_pos so j_stmt_pos stays valid
        }
        if (sj_copy.kind == 2u) {
          stmts[j_stmt_pos].kind = 4u;
          stmts[j_stmt_pos].synth = if_hdr;
          stmts[j_stmt_pos].synth_len = hlen;
          stmts[j_stmt_pos].brace_delta = 1;
          uint32_t ins_pos = j_stmt_pos + 1u;
          for (uint32_t k = 0u; k < alt_cnt; ++k) {
            int32_t rel_ind = static_cast<int32_t>(alt_buf[k].indent) - static_cast<int32_t>(src_base_indent);
            if (rel_ind < 0) rel_ind = 0;
            alt_buf[k].indent = static_cast<uint16_t>(sj_copy.indent + 1u + static_cast<uint32_t>(rel_ind));
            insert_before(ins_pos++, alt_buf[k]);
          }
          if (need_cont) {
            SLine cont_sl{};
            cont_sl.kind = 4u; cont_sl.synth = cont_txt; cont_sl.synth_len = contlen; cont_sl.brace_delta = 0;
            cont_sl.indent = static_cast<uint16_t>(sj_copy.indent + 1u);
            cont_sl.orig_line = sj_copy.orig_line;
            insert_before(ins_pos++, cont_sl);
          }
          SLine cls_sl{};
          cls_sl.kind = 4u; cls_sl.synth = if_cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
          cls_sl.indent = sj_copy.indent;
          cls_sl.orig_line = sj_copy.orig_line;
          insert_before(ins_pos, cls_sl);
        } else {
          for (uint32_t k = 0u; k < alt_cnt; ++k) {
            int32_t rel_ind = static_cast<int32_t>(alt_buf[k].indent) - static_cast<int32_t>(src_base_indent);
            if (rel_ind < 0) rel_ind = 0;
            alt_buf[k].indent = static_cast<uint16_t>(sj_copy.indent + static_cast<uint32_t>(rel_ind));
          }
          stmts[j_stmt_pos] = alt_buf[0];
          uint32_t ins_pos = j_stmt_pos + 1u;
          for (uint32_t k = 1u; k < alt_cnt; ++k) {
            insert_before(ins_pos++, alt_buf[k]);
          }
          if (need_cont) {
            SLine cont_sl{};
            cont_sl.kind = 4u; cont_sl.synth = cont_txt; cont_sl.synth_len = contlen; cont_sl.brace_delta = 0;
            cont_sl.indent = sj_copy.indent;
            cont_sl.orig_line = sj_copy.orig_line;
            insert_before(ins_pos++, cont_sl);
          }
        }
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // Rule 2: Backward loop: L: <body>; if (C) goto L; (or goto L;)
    // Guarded by no-cross-entry check and top-level return separation check for multi-ref while(1).
    int32_t best_li = -1, best_lj = -1;
    uint32_t best_lspan = 0xFFFFFFFFu;
    uint32_t best_lrefs = 0u;
    for (uint32_t i = 0u; i + 1u < acount; ++i) {
      const SLine& si = stmts[active[i]];
      if (si.kind != 1u) continue;
      const uint32_t refs = count_refs(si.label_id, acount);
      if (refs == 0u) continue;
      const int32_t id = depth_arr[i];
      for (uint32_t j = i + 1u; j < acount; ++j) {
        if (depth_arr[j] < id) break;
        const SLine& sj = stmts[active[j]];
        if (depth_arr[j] == id && (sj.kind == 2u || sj.kind == 3u) && sj.label_id == si.label_id) {
          bool ok_loop = (j > i + 1u) && !has_bare_loop_ctrl(i + 1u, j, id) && !has_cross_entry(i, j, acount);
          if (ok_loop && sj.kind == 3u && refs > 1u) {
            for (uint32_t k = i + 1u; k < j; ++k) {
              if (depth_arr[k] == id && is_return_stmt(stmts[active[k]])) {
                ok_loop = false;
                break;
              }
            }
          }
          if (ok_loop && (j - i) < best_lspan) {
            best_lspan = j - i;
            best_li = static_cast<int32_t>(i);
            best_lj = static_cast<int32_t>(j);
            best_lrefs = refs;
          }
          break;
        }
      }
    }
    if (best_li >= 0) {
      const uint32_t i = static_cast<uint32_t>(best_li);
      const uint32_t j = static_cast<uint32_t>(best_lj);
      const SLine sj_copy = stmts[active[j]];
      uint32_t hlen = 0u, clen = 0u;
      const char* hdr = (sj_copy.kind == 2u)
          ? alloc_synth(work_arena, "    do {", 8u, "", 0u, "", 0u, &hlen)
          : alloc_synth(work_arena, "    while (1) {", 15u, "", 0u, "", 0u, &hlen);
      const char* cls = (sj_copy.kind == 2u)
          ? alloc_synth(work_arena, "    } while (", 13u, (sj_copy.cond_off == 0xFFFFFFFFu ? sj_copy.synth : (tb.data + sj_copy.cond_off)), sj_copy.cond_len, ");", 2u, &clen)
          : alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
      if (hdr && cls) {
        if (best_lrefs == 1u) {
          stmts[active[i]].kind = 4u; stmts[active[i]].synth = hdr; stmts[active[i]].synth_len = hlen; stmts[active[i]].brace_delta = 1;
          stmts[active[i]].indent = sj_copy.indent;
          stmts[active[j]].kind = 4u; stmts[active[j]].synth = cls; stmts[active[j]].synth_len = clen; stmts[active[j]].brace_delta = -1;
          for (uint32_t k = i + 1u; k < j; ++k) stmts[active[k]].indent++;
          changed = true;
          any_change = true;
        } else if (n + 1u < cap) {
          stmts[active[j]].kind = 4u; stmts[active[j]].synth = cls; stmts[active[j]].synth_len = clen; stmts[active[j]].brace_delta = -1;
          for (uint32_t k = i + 1u; k < j; ++k) stmts[active[k]].indent++;
          SLine hdr_sl{};
          hdr_sl.kind = 4u; hdr_sl.synth = hdr; hdr_sl.synth_len = hlen; hdr_sl.brace_delta = 1;
          hdr_sl.indent = sj_copy.indent;
          hdr_sl.orig_line = stmts[active[i]].orig_line;
          insert_before(active[i] + 1u, hdr_sl);
          changed = true;
          any_change = true;
        }
      }
    }
    if (changed) continue;

    // V5-3a: GCC Latch-Before-Header Loop Un-Rotation:
    // Matches `(goto L_hdr; || prev_is_term) L_latch: <LATCH (1..40 balanced stmts)> L_hdr: <BODY>`
    // where <BODY> ends in terminator or `if (C) goto L_latch;`, L_latch has >= 1 back-edge from <BODY>
    // and 0 refs outside (L_latch, end_of_BODY], and no bare loop control would be captured.
    for (uint32_t latch = 1u; latch + 3u < acount && !changed; ++latch) {
      const SLine& slatch = stmts[active[latch]];
      if (slatch.kind != 1u) continue;
      const int32_t gd = depth_arr[latch];
      const uint32_t prev = latch - 1u;
      if (depth_arr[prev] != gd) continue;
      const SLine& sprev = stmts[active[prev]];
      if (!is_terminator(sprev)) continue;
      const bool has_leading_goto_cand = (sprev.kind == 3u);
      const uint64_t l_latch = slatch.label_id;

      // Scan 1..40 balanced statements to find L_hdr at depth gd
      int32_t hdr_idx = -1;
      int32_t rel_d = 0;
      for (uint32_t k = latch + 1u; k < acount && k <= latch + 41u; ++k) {
        if (depth_arr[k] < gd) break;
        const SLine& sk = stmts[active[k]];
        const bool is_eh = is_else_open(k);
        if (sk.brace_delta < 0) rel_d += sk.brace_delta;
        if (rel_d < 0) break;
        if (rel_d == 0 && !is_eh && sk.kind == 1u && sk.label_id != l_latch) {
          if (has_leading_goto_cand) {
            if (sk.label_id == sprev.label_id) {
              hdr_idx = static_cast<int32_t>(k);
              break;
            }
          } else {
            hdr_idx = static_cast<int32_t>(k);
            break;
          }
        }
        if (sk.brace_delta > 0) rel_d += sk.brace_delta;
      }
      if (hdr_idx < 0 || rel_d != 0) continue;
      const uint32_t hdr = static_cast<uint32_t>(hdr_idx);
      const uint32_t latch_cnt = hdr - (latch + 1u);
      if (latch_cnt == 0u || latch_cnt > 40u) continue;
      const uint64_t l_hdr = stmts[active[hdr]].label_id;
      const bool has_leading_goto = has_leading_goto_cand && (sprev.label_id == l_hdr);

      // Scan <BODY> from hdr + 1 until top-level terminator or `if (C) goto L_latch;` at depth gd
      int32_t end_idx = -1;
      int32_t brel_d = 0;
      for (uint32_t k = hdr + 1u; k < acount; ++k) {
        if (depth_arr[k] < gd) break;
        const SLine& sk = stmts[active[k]];
        const bool is_eh = is_else_open(k);
        if (sk.brace_delta < 0) brel_d += sk.brace_delta;
        if (brel_d < 0) break;
        if (brel_d == 0 && !is_eh && sk.brace_delta == 0) {
          if ((sk.kind == 2u && sk.label_id == l_latch) || is_terminator(sk)) {
            end_idx = static_cast<int32_t>(k);
            break;
          }
        }
        if (sk.brace_delta > 0) brel_d += sk.brace_delta;
      }
      if (end_idx < 0 || brel_d != 0) continue;
      const uint32_t bend = static_cast<uint32_t>(end_idx);

      // Verify L_latch has >= 1 ref in (hdr, bend], 0 refs in (latch, hdr), and 0 refs outside [latch, bend]
      uint32_t latch_refs_body = 0u;
      bool latch_ref_bad = false;
      for (uint32_t k = 0u; k < acount; ++k) {
        const SLine& sk = stmts[active[k]];
        if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == l_latch) {
          if (k > hdr && k <= bend) ++latch_refs_body;
          else { latch_ref_bad = true; break; }
        }
      }
      if (latch_refs_body == 0u || latch_ref_bad) continue;

      // Verify no cross-entry into any label in (latch, bend) except hdr
      bool bad_cross = false;
      for (uint32_t m = latch + 1u; m < bend && !bad_cross; ++m) {
        if (m == hdr) continue;
        const SLine& sm = stmts[active[m]];
        if (sm.kind != 1u) continue;
        const uint64_t lid = sm.label_id;
        for (uint32_t k = 0u; k < latch; ++k) {
          const SLine& sk = stmts[active[k]];
          if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == lid) { bad_cross = true; break; }
        }
        for (uint32_t k = bend + 1u; k < acount && !bad_cross; ++k) {
          const SLine& sk = stmts[active[k]];
          if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == lid) { bad_cross = true; break; }
        }
      }
      if (bad_cross) continue;
      if (has_bare_loop_ctrl(latch + 1u, hdr, gd) || has_bare_loop_ctrl(hdr + 1u, bend + 1u, gd)) continue;

      const uint32_t latch_total = hdr - latch;  // L_latch + 1..40 stmts (<= 41)
      if (n + latch_total + 4u >= cap) continue;

      const uint32_t hdr_refs = count_refs(l_hdr, acount);
      const bool keep_hdr_lbl = (hdr_refs > (has_leading_goto ? 1u : 0u));
      const uint16_t base_indent = stmts[active[prev]].indent;
      const SLine sbend_copy = stmts[active[bend]];

      uint32_t hlen = 0u, clen = 0u, brklen = 0u;
      const char* w1_hdr = alloc_synth(work_arena, "    while (1) {", 15u, "", 0u, "", 0u, &hlen);
      const char* w1_cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
      const bool bend_is_if_latch = (sbend_copy.kind == 2u && sbend_copy.label_id == l_latch);
      const bool bend_is_goto_latch = (sbend_copy.kind == 3u && sbend_copy.label_id == l_latch);
      const char* brk_txt = bend_is_if_latch
          ? alloc_neg_cond(work_arena,
                           (sbend_copy.cond_off == 0xFFFFFFFFu ? sbend_copy.synth : (tb.data + sbend_copy.cond_off)),
                           sbend_copy.cond_len, "    if (", 8u, ") break;", 8u, &brklen)
          : "";
      if (w1_hdr && w1_cls && brk_txt) {
        SLine latch_buf[44];
        for (uint32_t k = 0u; k < latch_total; ++k) {
          latch_buf[k] = stmts[active[latch + k]];
          if (k > 0u) {
            int32_t rel_ind = static_cast<int32_t>(latch_buf[k].indent) - static_cast<int32_t>(base_indent);
            if (rel_ind < 0) rel_ind = 0;
            latch_buf[k].indent = static_cast<uint16_t>(base_indent + 1u + static_cast<uint32_t>(rel_ind));
          }
        }
        // 1. Indent body & rewrite body_end
        for (uint32_t k = hdr + 1u; k <= bend; ++k) stmts[active[k]].indent++;
        if (bend_is_if_latch) {
          stmts[active[bend]].kind = 4u;
          stmts[active[bend]].synth = brk_txt;
          stmts[active[bend]].synth_len = brklen;
          stmts[active[bend]].brace_delta = 0;
        } else if (bend_is_goto_latch) {
          stmts[active[bend]].kind = 5u;
        }
        // 2. Insert L_latch + <LATCH> + `}` right after active[bend] (higher index first!)
        uint32_t ins_pos = active[bend] + 1u;
        for (uint32_t k = 0u; k < latch_total; ++k) {
          insert_before(ins_pos++, latch_buf[k]);
        }
        SLine cls_sl{};
        cls_sl.kind = 4u; cls_sl.synth = w1_cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
        cls_sl.indent = base_indent;
        cls_sl.orig_line = sbend_copy.orig_line;
        insert_before(ins_pos, cls_sl);
        // 3. Delete leading goto L_hdr (if present) and original L_latch..<LATCH>
        if (has_leading_goto) stmts[active[prev]].kind = 5u;
        for (uint32_t k = latch; k < hdr; ++k) stmts[active[k]].kind = 5u;
        // 4. Emit `while (1) {` at hdr (keeping L_hdr: above it if externally referenced)
        SLine w1_sl{};
        w1_sl.kind = 4u; w1_sl.synth = w1_hdr; w1_sl.synth_len = hlen; w1_sl.brace_delta = 1;
        w1_sl.indent = base_indent;
        w1_sl.orig_line = stmts[active[hdr]].orig_line;
        if (keep_hdr_lbl) {
          insert_before(active[hdr] + 1u, w1_sl);
        } else {
          stmts[active[hdr]] = w1_sl;
        }
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // V4-1 (V5-5 multi-level `else`-skipping) + V5-6 Twin-`goto` `if-else`:
    // Matches `if (C) { <then>; goto L_join; } <else> (L_join: | enclosing-if-else->L_join: | goto L_join;)`
    // where `if` has no existing `else` and `<else>` is non-empty with balanced braces and no cross-entry.
    {
      int32_t best_vi = -1, best_vc = -1, best_ve = -1;
      uint32_t best_vspan = 0xFFFFFFFFu;
      for (uint32_t i = 0u; i + 4u < acount; ++i) {
        const SLine& si = stmts[active[i]];
        if (si.kind != 4u || si.brace_delta != 1 || !si.synth ||
            !starts_with(si.synth, si.synth_len, "    if (", 8u)) {
          continue;
        }
        const int32_t id = depth_arr[i];
        int32_t close_idx = -1;
        for (uint32_t k = i + 1u; k < acount; ++k) {
          if (depth_arr[k] < id) break;
          if (depth_arr[k] == id) {
            if (is_else_open(k)) break;
            if (is_if_else_close(k)) close_idx = static_cast<int32_t>(k);
            break;
          }
        }
        if (close_idx < 0 || static_cast<uint32_t>(close_idx) <= i + 1u) continue;
        const uint32_t ci = static_cast<uint32_t>(close_idx);
        const uint32_t gi = ci - 1u;
        if (depth_arr[gi] != id + 1 || stmts[active[gi]].kind != 3u) continue;
        const uint64_t l_join = stmts[active[gi]].label_id;
        int32_t e_idx = -1;
        for (uint32_t k = ci + 1u; k < acount; ++k) {
          if (depth_arr[k] < id) {
            // V5-5: Multi-level IF/ELSE exit check (crossing `}` or `} else { ... }`)
            if (depth_arr[k] == id - 1 && id > 0) {
              int32_t cur_d = id;
              uint32_t wk = k;
              uint32_t crossed = 0u;
              while (wk < acount && cur_d > 0) {
                const uint32_t next_wk = step_out_if_else(wk, cur_d, acount);
                if (next_wk == 0u) break;
                --cur_d;
                ++crossed;
                wk = next_wk;
              }
              if (crossed > 0u && wk < acount && stmts[active[wk]].kind == 1u &&
                  depth_arr[wk] == cur_d && stmts[active[wk]].label_id == l_join) {
                e_idx = static_cast<int32_t>(k);
              }
            }
            break;
          }
          if (depth_arr[k] == id) {
            const SLine& sk = stmts[active[k]];
            if (sk.kind == 1u && sk.label_id == l_join) {
              e_idx = static_cast<int32_t>(k);
              break;
            }
            // V5-6: Twin-`goto` `if-else`: `if (A) { <S1>; goto L; } <S2>; goto L;`
            if (sk.kind == 3u && sk.label_id == l_join) {
              e_idx = static_cast<int32_t>(k);
              break;
            }
            if (is_terminator(sk)) break;
          }
        }
        if (e_idx < 0 || static_cast<uint32_t>(e_idx) <= ci + 1u) continue;
        const uint32_t ei = static_cast<uint32_t>(e_idx);
        if (has_cross_entry(ci, ei, acount)) continue;
        if ((ei - i) < best_vspan) {
          best_vspan = ei - i;
          best_vi = static_cast<int32_t>(i);
          best_vc = static_cast<int32_t>(ci);
          best_ve = static_cast<int32_t>(ei);
        }
      }
      if (best_vi >= 0 && n + 2u < cap) {
        const uint32_t i = static_cast<uint32_t>(best_vi);
        const uint32_t ci = static_cast<uint32_t>(best_vc);
        const uint32_t ei = static_cast<uint32_t>(best_ve);
        uint32_t elen = 0u, clen = 0u;
        const char* els = alloc_synth(work_arena, "    } else {", 12u, "", 0u, "", 0u, &elen);
        const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
        if (els && cls) {
          const uint16_t base_ind = stmts[active[i]].indent;
          stmts[active[ci - 1u]].kind = 5u;  // delete tail goto L_join;
          stmts[active[ci]].kind = 4u;
          stmts[active[ci]].synth = els;
          stmts[active[ci]].synth_len = elen;
          stmts[active[ci]].brace_delta = 0;
          stmts[active[ci]].indent = base_ind;
          for (uint32_t k = ci + 1u; k < ei; ++k) stmts[active[k]].indent++;
          SLine cls_sl{};
          cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
          cls_sl.indent = base_ind;
          cls_sl.orig_line = stmts[active[ei]].orig_line;
          insert_before(active[ei], cls_sl);
          changed = true;
          any_change = true;
        }
      }
    }
    if (changed) continue;

    // Rule 3 (V5-2): Diamond if-else: if (C) goto L1; <then> goto L2; L1: <else> L2: (innermost first)
    // Guarded by has_cross_entry on BOTH branches so shared suffixes are never trapped inside else { ... }.
    int32_t best_ei = -1, best_em = -1, best_ee = -1;
    uint32_t best_espan = 0xFFFFFFFFu;
    for (uint32_t i = 0u; i + 4u < acount; ++i) {
      const SLine& si = stmts[active[i]];
      if (si.kind != 2u || count_refs(si.label_id, acount) != 1u) continue;
      const int32_t id = depth_arr[i];
      int32_t m_idx = -1;
      for (uint32_t k = i + 1u; k < acount; ++k) {
        if (depth_arr[k] < id) break;
        if (depth_arr[k] == id && stmts[active[k]].kind == 1u && stmts[active[k]].label_id == si.label_id) {
          m_idx = static_cast<int32_t>(k);
          break;
        }
      }
      if (m_idx < 0 || static_cast<uint32_t>(m_idx) <= i + 2u) continue;
      const uint32_t m = static_cast<uint32_t>(m_idx);
      if (depth_arr[m - 1u] != id || stmts[active[m - 1u]].kind != 3u) continue;
      const uint64_t l2 = stmts[active[m - 1u]].label_id;
      int32_t e_idx = -1;
      for (uint32_t k = m + 1u; k < acount; ++k) {
        if (depth_arr[k] < id) break;
        if (depth_arr[k] == id && stmts[active[k]].kind == 1u && stmts[active[k]].label_id == l2) {
          e_idx = static_cast<int32_t>(k);
          break;
        }
      }
      if (e_idx < 0 || static_cast<uint32_t>(e_idx) <= m + 1u) continue;
      const uint32_t e = static_cast<uint32_t>(e_idx);
      if (has_cross_entry(i, m - 1u, acount) || has_cross_entry(m, e, acount)) continue;
      if ((e - i) < best_espan) {
        best_espan = e - i;
        best_ei = static_cast<int32_t>(i);
        best_em = static_cast<int32_t>(m);
        best_ee = static_cast<int32_t>(e);
      }
    }
    if (best_ei >= 0) {
      const uint32_t i = static_cast<uint32_t>(best_ei);
      const uint32_t m = static_cast<uint32_t>(best_em);
      const uint32_t e = static_cast<uint32_t>(best_ee);
      const SLine si_copy = stmts[active[i]];
      uint32_t hlen = 0u, elen = 0u, clen = 0u;
      const char* hdr = alloc_neg_cond(work_arena, (si_copy.cond_off == 0xFFFFFFFFu ? si_copy.synth : (tb.data + si_copy.cond_off)), si_copy.cond_len, "    if (", 8u, ") {", 3u, &hlen);
      const char* els = alloc_synth(work_arena, "    } else {", 12u, "", 0u, "", 0u, &elen);
      const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
      if (hdr && els && cls && n + 1u < cap) {
        stmts[active[i]].kind = 4u; stmts[active[i]].synth = hdr; stmts[active[i]].synth_len = hlen; stmts[active[i]].brace_delta = 1;
        stmts[active[m - 1u]].kind = 5u;
        stmts[active[m]].kind = 4u; stmts[active[m]].synth = els; stmts[active[m]].synth_len = elen; stmts[active[m]].brace_delta = 0;
        stmts[active[m]].indent = si_copy.indent;
        for (uint32_t k = i + 1u; k < m - 1u; ++k) stmts[active[k]].indent++;
        for (uint32_t k = m + 1u; k < e; ++k) stmts[active[k]].indent++;
        SLine cls_sl{};
        cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
        cls_sl.indent = si_copy.indent;
        cls_sl.orig_line = stmts[active[e]].orig_line;
        insert_before(active[e], cls_sl);
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // V5-2: Small sibling-suffix duplication:
    // `if (A) { ...; if (B) goto L_suf; [<rest>] } else { ...; L_suf: <1..8 straight stmts>; }` (and symmetric case).
    for (uint32_t i = 0u; i + 5u < acount && !changed; ++i) {
      const SLine& si = stmts[active[i]];
      if (si.kind != 4u || si.brace_delta != 1 || !si.synth ||
          !starts_with(si.synth, si.synth_len, "    if (", 8u)) {
        continue;
      }
      const int32_t id = depth_arr[i];
      int32_t else_idx = -1, end_idx = -1;
      for (uint32_t k = i + 1u; k < acount; ++k) {
        if (depth_arr[k] < id) break;
        if (depth_arr[k] == id) {
          if (else_idx < 0 && is_else_open(k)) {
            else_idx = static_cast<int32_t>(k);
          } else if (else_idx >= 0 && is_if_else_close(k)) {
            end_idx = static_cast<int32_t>(k);
            break;
          } else {
            break;
          }
        }
      }
      if (else_idx < 0 || end_idx < 0) continue;
      const uint32_t ei = static_cast<uint32_t>(else_idx);
      const uint32_t ci = static_cast<uint32_t>(end_idx);

      // Try both directions: dir 0 = L_suf in else, jump in then; dir 1 = L_suf in then, jump in else.
      for (uint32_t dir = 0u; dir < 2u && !changed; ++dir) {
        const uint32_t src_b = (dir == 0u) ? (i + 1u) : (ei + 1u);
        const uint32_t src_e = (dir == 0u) ? ei : ci;
        const uint32_t dst_b = (dir == 0u) ? (ei + 1u) : (i + 1u);
        const uint32_t dst_e = (dir == 0u) ? ci : ei;

        // Find a label L_suf at depth id + 1 near the end of dst (1..8 straight stmts before dst_e)
        for (uint32_t ls = (dst_e > dst_b + 8u ? dst_e - 9u : dst_b); ls + 1u < dst_e && !changed; ++ls) {
          if (depth_arr[ls] != id + 1 || stmts[active[ls]].kind != 1u) continue;
          const uint32_t suf_cnt = dst_e - (ls + 1u);
          if (suf_cnt == 0u || suf_cnt > 8u) continue;
          bool suf_ok = true;
          uint32_t suf_bytes = 0u;
          for (uint32_t k = ls + 1u; k < dst_e; ++k) {
            const SLine& sk = stmts[active[k]];
            if (depth_arr[k] != id + 1 || sk.brace_delta != 0 || (sk.kind != 0u && sk.kind != 4u)) {
              suf_ok = false; break;
            }
            if (sk.kind == 4u && sk.synth &&
                (ends_with(sk.synth, sk.synth_len, "break;", 6u) ||
                 ends_with(sk.synth, sk.synth_len, "continue;", 9u) ||
                 is_else_open(k))) {
              suf_ok = false; break;
            }
            const char* sptr = nullptr;
            uint32_t slen = 0u;
            if (!get_stmt_text(sk, &sptr, &slen)) { suf_ok = false; break; }
            suf_bytes += slen;
          }
          if (!suf_ok || r5_total_added + suf_bytes > tb.cap / 4u) continue;
          const uint64_t l_suf = stmts[active[ls]].label_id;

          // Look for a jump to l_suf in src_b..src_e at depth id + 1 (or exiting cleanly to src_e)
          for (uint32_t j = src_b; j < src_e && !changed; ++j) {
            const SLine& sj = stmts[active[j]];
            if ((sj.kind != 2u && sj.kind != 3u) || sj.label_id != l_suf) continue;
            if (depth_arr[j] != id + 1) continue;
            if (j + 1u == src_e) {
              // Tail of sibling branch: replace `goto L_suf;` with <suf>, or `if (B) goto L_suf;` with `if (B) { <suf> }`
              if (n + suf_cnt + 2u >= cap) continue;
              SLine suf_buf[8];
              for (uint32_t k = 0u; k < suf_cnt; ++k) suf_buf[k] = stmts[active[ls + 1u + k]];
              const SLine sj_copy = sj;
              const uint32_t j_pos = active[j];
              if (sj_copy.kind == 3u) {
                for (uint32_t k = 0u; k < suf_cnt; ++k) suf_buf[k].indent = sj_copy.indent;
                stmts[j_pos] = suf_buf[0];
                uint32_t ins_pos = j_pos + 1u;
                for (uint32_t k = 1u; k < suf_cnt; ++k) insert_before(ins_pos++, suf_buf[k]);
                r5_total_added += suf_bytes;
                changed = true; any_change = true;
              } else {
                const char* cptr = (sj_copy.cond_off == 0xFFFFFFFFu) ? sj_copy.synth : (tb.data + sj_copy.cond_off);
                uint32_t hlen = 0u, clen = 0u;
                const char* hdr = alloc_synth(work_arena, "    if (", 8u, cptr, sj_copy.cond_len, ") {", 3u, &hlen);
                const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
                if (hdr && cls) {
                  stmts[j_pos].kind = 4u; stmts[j_pos].synth = hdr; stmts[j_pos].synth_len = hlen; stmts[j_pos].brace_delta = 1;
                  uint32_t ins_pos = j_pos + 1u;
                  for (uint32_t k = 0u; k < suf_cnt; ++k) {
                    suf_buf[k].indent = static_cast<uint16_t>(sj_copy.indent + 1u);
                    insert_before(ins_pos++, suf_buf[k]);
                  }
                  SLine cls_sl{};
                  cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
                  cls_sl.indent = sj_copy.indent;
                  cls_sl.orig_line = sj_copy.orig_line;
                  insert_before(ins_pos, cls_sl);
                  r5_total_added += suf_bytes;
                  changed = true; any_change = true;
                }
              }
            } else if (sj.kind == 2u && !has_cross_entry(j, src_e, acount)) {
              // Mid-branch `if (B) goto L_suf; <rest>` -> `if (B) { <suf> } else { <rest> }`
              if (n + suf_cnt + 3u >= cap) continue;
              SLine suf_buf[8];
              for (uint32_t k = 0u; k < suf_cnt; ++k) suf_buf[k] = stmts[active[ls + 1u + k]];
              const SLine sj_copy = sj;
              const char* cptr = (sj_copy.cond_off == 0xFFFFFFFFu) ? sj_copy.synth : (tb.data + sj_copy.cond_off);
              uint32_t hlen = 0u, elen = 0u, clen = 0u;
              const char* hdr = alloc_synth(work_arena, "    if (", 8u, cptr, sj_copy.cond_len, ") {", 3u, &hlen);
              const char* els = alloc_synth(work_arena, "    } else {", 12u, "", 0u, "", 0u, &elen);
              const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
              if (hdr && els && cls) {
                const uint32_t j_pos = active[j];
                const uint32_t se_pos = active[src_e];
                for (uint32_t k = j + 1u; k < src_e; ++k) stmts[active[k]].indent++;
                SLine cls_sl{};
                cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
                cls_sl.indent = sj_copy.indent;
                cls_sl.orig_line = stmts[se_pos].orig_line;
                insert_before(se_pos, cls_sl);  // higher index first
                stmts[j_pos].kind = 4u; stmts[j_pos].synth = hdr; stmts[j_pos].synth_len = hlen; stmts[j_pos].brace_delta = 1;
                uint32_t ins_pos = j_pos + 1u;
                for (uint32_t k = 0u; k < suf_cnt; ++k) {
                  suf_buf[k].indent = static_cast<uint16_t>(sj_copy.indent + 1u);
                  insert_before(ins_pos++, suf_buf[k]);
                }
                SLine els_sl{};
                els_sl.kind = 4u; els_sl.synth = els; els_sl.synth_len = elen; els_sl.brace_delta = 0;
                els_sl.indent = sj_copy.indent;
                els_sl.orig_line = sj_copy.orig_line;
                insert_before(ins_pos, els_sl);
                r5_total_added += suf_bytes;
                changed = true; any_change = true;
              }
            }
          }
        }
      }
    }
    if (changed) continue;

    // V5-4: Post-`if-else` Short-Tail Sinking (`std::function` pattern):
    // Matches `if (C1) { ...; if (C2) goto L_join; <A> } [else { <B> }] <S (1..8 straight stmts)> L_join:`
    // (or symmetric with `if (C2) goto L_join; <A>` in `else`) and sinks `<S>` into both branches.
    for (uint32_t i = 0u; i + 4u < acount && !changed; ++i) {
      const SLine& si = stmts[active[i]];
      if (si.kind != 4u || si.brace_delta != 1 || !si.synth ||
          !starts_with(si.synth, si.synth_len, "    if (", 8u)) {
        continue;
      }
      const int32_t id = depth_arr[i];
      int32_t else_idx = -1, end_idx = -1;
      for (uint32_t k = i + 1u; k < acount; ++k) {
        if (depth_arr[k] < id) break;
        if (depth_arr[k] == id) {
          if (else_idx < 0 && is_else_open(k)) {
            else_idx = static_cast<int32_t>(k);
          } else if (is_if_else_close(k)) {
            end_idx = static_cast<int32_t>(k);
            break;
          } else {
            break;
          }
        }
      }
      if (end_idx < 0) continue;
      const uint32_t if_end = static_cast<uint32_t>(end_idx);
      const bool has_else = (else_idx >= 0);
      const uint32_t then_end = has_else ? static_cast<uint32_t>(else_idx) : if_end;

      // Scan <S> (1..8 straight-line non-terminator stmts at depth id) immediately followed by L_join:
      int32_t join_idx = -1;
      uint32_t s_bytes = 0u;
      for (uint32_t k = if_end + 1u; k < acount && k <= if_end + 9u; ++k) {
        if (depth_arr[k] != id) break;
        const SLine& sk = stmts[active[k]];
        if (sk.kind == 1u) {
          if (k > if_end + 1u) join_idx = static_cast<int32_t>(k);
          break;
        }
        if (sk.kind != 0u || sk.brace_delta != 0 || is_terminator(sk)) break;
        s_bytes += sk.len;
      }
      if (join_idx < 0) continue;
      const uint32_t ji = static_cast<uint32_t>(join_idx);
      const uint32_t s_cnt = ji - (if_end + 1u);
      if (s_cnt == 0u || s_cnt > 8u) continue;
      if (r5_total_added + s_bytes * 2u > tb.cap / 4u) continue;
      if (n + s_cnt * 2u + 5u >= cap) continue;
      const uint64_t l_join = stmts[active[ji]].label_id;

      // Check branch 0 (then) and, if has_else, branch 1 (else) for `if (C2) goto L_join; <A>`
      for (uint32_t br = 0u; br < (has_else ? 2u : 1u) && !changed; ++br) {
        const uint32_t b_start = (br == 0u) ? (i + 1u) : (then_end + 1u);
        const uint32_t b_end = (br == 0u) ? then_end : if_end;
        int32_t j_found = -1;
        for (uint32_t k = b_start; k < b_end; ++k) {
          if (depth_arr[k] == id + 1 && stmts[active[k]].kind == 2u && stmts[active[k]].label_id == l_join) {
            j_found = static_cast<int32_t>(k);
          }
        }
        if (j_found < 0) continue;
        const uint32_t ju = static_cast<uint32_t>(j_found);
        // Verify <A> = (ju + 1 .. b_end - 1) has no labels, gotos, or terminators so every path through <A> reaches <S>
        bool a_ok = !has_cross_entry(ju, b_end, acount);
        for (uint32_t k = ju + 1u; k < b_end && a_ok; ++k) {
          const SLine& sk = stmts[active[k]];
          if (sk.kind == 1u || sk.kind == 2u || sk.kind == 3u || is_terminator(sk)) {
            a_ok = false;
          } else if (sk.kind == 4u && sk.synth &&
                     (ends_with(sk.synth, sk.synth_len, "break;", 6u) ||
                      ends_with(sk.synth, sk.synth_len, "continue;", 9u))) {
            a_ok = false;
          }
        }
        if (!a_ok) continue;

        SLine s_buf[8];
        for (uint32_t k = 0u; k < s_cnt; ++k) s_buf[k] = stmts[active[if_end + 1u + k]];

        const SLine sj_copy = stmts[active[ju]];
        const char* cptr = (sj_copy.cond_off == 0xFFFFFFFFu) ? sj_copy.synth : (tb.data + sj_copy.cond_off);
        uint32_t hlen = 0u, clen = 0u, elen = 0u;
        const char* neg_hdr = alloc_neg_cond(work_arena, cptr, sj_copy.cond_len, "    if (", 8u, ") {", 3u, &hlen);
        const char* cls_txt = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
        const char* els_txt = (!has_else) ? alloc_synth(work_arena, "    } else {", 12u, "", 0u, "", 0u, &elen) : "";
        if (!neg_hdr || !cls_txt || !els_txt) continue;

        const uint16_t base_ind = si.indent;
        // Mark original <S> deleted first
        for (uint32_t k = if_end + 1u; k < ji; ++k) stmts[active[k]].kind = 5u;

        // Perform insertions in strictly descending stmts[] order to preserve earlier active[] indices!
        if (br == 0u) {
          // 1. Higher index: else branch (or add `else { <S> }`) at active[if_end]
          if (!has_else) {
            const uint32_t end_pos = active[if_end];
            stmts[end_pos].synth = els_txt;
            stmts[end_pos].synth_len = elen;
            stmts[end_pos].brace_delta = 0;
            uint32_t ins_pos = end_pos + 1u;
            for (uint32_t k = 0u; k < s_cnt; ++k) {
              SLine sc = s_buf[k];
              sc.indent = static_cast<uint16_t>(base_ind + 1u);
              insert_before(ins_pos++, sc);
            }
            SLine end_cls{};
            end_cls.kind = 4u; end_cls.synth = cls_txt; end_cls.synth_len = clen; end_cls.brace_delta = -1;
            end_cls.indent = base_ind;
            end_cls.orig_line = stmts[end_pos].orig_line;
            insert_before(ins_pos, end_cls);
          } else {
            const bool else_falls = (if_end == then_end + 1u) ||
                                    !(depth_arr[if_end - 1u] == id + 1 && is_terminator(stmts[active[if_end - 1u]]));
            if (else_falls) {
              uint32_t ins_pos = active[if_end];
              for (uint32_t k = 0u; k < s_cnt; ++k) {
                SLine sc = s_buf[k];
                sc.indent = static_cast<uint16_t>(base_ind + 1u);
                insert_before(ins_pos++, sc);
              }
            }
          }
          // 2. Lower index: then branch: wrap <A> + <S> in `if (!(C2)) { <A> <S> }`
          for (uint32_t k = ju + 1u; k < then_end; ++k) stmts[active[k]].indent++;
          uint32_t ins_pos = active[then_end];
          for (uint32_t k = 0u; k < s_cnt; ++k) {
            SLine sc = s_buf[k];
            sc.indent = static_cast<uint16_t>(sj_copy.indent + 1u);
            insert_before(ins_pos++, sc);
          }
          SLine inner_cls{};
          inner_cls.kind = 4u; inner_cls.synth = cls_txt; inner_cls.synth_len = clen; inner_cls.brace_delta = -1;
          inner_cls.indent = sj_copy.indent;
          inner_cls.orig_line = sj_copy.orig_line;
          insert_before(ins_pos, inner_cls);
          stmts[active[ju]].kind = 4u;
          stmts[active[ju]].synth = neg_hdr;
          stmts[active[ju]].synth_len = hlen;
          stmts[active[ju]].brace_delta = 1;
        } else {
          // br == 1u (has_else is true):
          // 1. Higher index: else branch: wrap <A> + <S> in `if (!(C2)) { <A> <S> }`
          for (uint32_t k = ju + 1u; k < if_end; ++k) stmts[active[k]].indent++;
          uint32_t ins_pos = active[if_end];
          for (uint32_t k = 0u; k < s_cnt; ++k) {
            SLine sc = s_buf[k];
            sc.indent = static_cast<uint16_t>(sj_copy.indent + 1u);
            insert_before(ins_pos++, sc);
          }
          SLine inner_cls{};
          inner_cls.kind = 4u; inner_cls.synth = cls_txt; inner_cls.synth_len = clen; inner_cls.brace_delta = -1;
          inner_cls.indent = sj_copy.indent;
          inner_cls.orig_line = sj_copy.orig_line;
          insert_before(ins_pos, inner_cls);
          stmts[active[ju]].kind = 4u;
          stmts[active[ju]].synth = neg_hdr;
          stmts[active[ju]].synth_len = hlen;
          stmts[active[ju]].brace_delta = 1;
          // 2. Lower index: then branch: append <S> before `} else {` if then falls through
          const bool then_falls = (then_end == i + 1u) ||
                                  !(depth_arr[then_end - 1u] == id + 1 && is_terminator(stmts[active[then_end - 1u]]));
          if (then_falls) {
            uint32_t tins = active[then_end];
            for (uint32_t k = 0u; k < s_cnt; ++k) {
              SLine sc = s_buf[k];
              sc.indent = static_cast<uint16_t>(base_ind + 1u);
              insert_before(tins++, sc);
            }
          }
        }
        r5_total_added += s_bytes;
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // Rule 4: Forward conditional skip: if (C) goto L; <body> L: (innermost first, guarded by no-cross-entry)
    int32_t best_fi = -1, best_fj = -1;
    uint32_t best_fspan = 0xFFFFFFFFu;
    for (uint32_t i = 0u; i + 2u < acount; ++i) {
      const SLine& si = stmts[active[i]];
      if (si.kind != 2u) continue;
      const int32_t id = depth_arr[i];
      for (uint32_t j = i + 1u; j < acount; ++j) {
        if (depth_arr[j] < id) break;
        if (depth_arr[j] == id && stmts[active[j]].kind == 1u && stmts[active[j]].label_id == si.label_id) {
          if (j > i + 1u && !has_cross_entry(i, j, acount) && (j - i) < best_fspan) {
            best_fspan = j - i;
            best_fi = static_cast<int32_t>(i);
            best_fj = static_cast<int32_t>(j);
          }
          break;
        }
      }
    }
    if (best_fi >= 0) {
      const uint32_t i = static_cast<uint32_t>(best_fi);
      const uint32_t j = static_cast<uint32_t>(best_fj);
      const SLine si_copy = stmts[active[i]];
      uint32_t hlen = 0u, clen = 0u;
      const char* hdr = alloc_neg_cond(work_arena, (si_copy.cond_off == 0xFFFFFFFFu ? si_copy.synth : (tb.data + si_copy.cond_off)), si_copy.cond_len, "    if (", 8u, ") {", 3u, &hlen);
      const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
      if (hdr && cls && n + 1u < cap) {
        stmts[active[i]].kind = 4u; stmts[active[i]].synth = hdr; stmts[active[i]].synth_len = hlen; stmts[active[i]].brace_delta = 1;
        for (uint32_t k = i + 1u; k < j; ++k) stmts[active[k]].indent++;
        SLine cls_sl{};
        cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
        cls_sl.indent = si_copy.indent;
        cls_sl.orig_line = stmts[active[j]].orig_line;
        insert_before(active[j], cls_sl);
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // Rule 4b / 4c (V5-5): Multi-level IF/ELSE block-exit conditional skip with `else`-skipping:
    // Walks up one or more enclosing IF/ELSE closing `}`s or `} else { ... }`s (never LOOP!) to see if `L:` follows.
    for (uint32_t i = 0u; i + 2u < acount && !changed; ++i) {
      const SLine& si = stmts[active[i]];
      if (si.kind != 2u || depth_arr[i] <= 0) continue;
      const int32_t id = depth_arr[i];
      int32_t close_k = -1;
      for (uint32_t k = i + 1u; k < acount; ++k) {
        if (depth_arr[k] == id - 1) {
          if (is_if_else_close(k) || is_else_open(k)) close_k = static_cast<int32_t>(k);
          break;
        }
      }
      if (close_k < 0 || static_cast<uint32_t>(close_k) <= i + 1u) continue;
      const uint32_t ck = static_cast<uint32_t>(close_k);
      if (has_cross_entry(i, ck, acount)) continue;
      int32_t cur_d = id;
      uint32_t lbl_k = ck;
      uint32_t crossed = 0u;
      while (lbl_k < acount && cur_d > 0) {
        const uint32_t next_k = step_out_if_else(lbl_k, cur_d, acount);
        if (next_k == 0u) break;
        --cur_d;
        ++crossed;
        lbl_k = next_k;
      }
      if (crossed > 0u && lbl_k < acount && stmts[active[lbl_k]].kind == 1u && depth_arr[lbl_k] == cur_d &&
          stmts[active[lbl_k]].label_id == si.label_id && n + 1u < cap) {
        const SLine si_copy = si;
        uint32_t hlen = 0u, clen = 0u;
        const char* hdr = alloc_neg_cond(work_arena, (si_copy.cond_off == 0xFFFFFFFFu ? si_copy.synth : (tb.data + si_copy.cond_off)), si_copy.cond_len, "    if (", 8u, ") {", 3u, &hlen);
        const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
        if (hdr && cls) {
          stmts[active[i]].kind = 4u; stmts[active[i]].synth = hdr; stmts[active[i]].synth_len = hlen; stmts[active[i]].brace_delta = 1;
          for (uint32_t k = i + 1u; k < ck; ++k) stmts[active[k]].indent++;
          SLine cls_sl{};
          cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
          cls_sl.indent = si_copy.indent;
          cls_sl.orig_line = stmts[active[ck]].orig_line;
          insert_before(active[ck], cls_sl);
          changed = true;
          any_change = true;
        }
      }
    }
    if (changed) continue;

    // Rule 5b (V4-2 moved after Rules 2/3/4 + V5-6 YWP safeguard + Small Multi-Ref Cold Tail Duplication):
    // (a) Single-ref (`refs == 1`): 1..32 balanced stmts preceded by a terminator, ending in `goto L_rejoin` / `return` / `__builtin_trap()`.
    //     Rejects `goto L_rejoin`-ended blocks containing external `IF_GOTO`s when inlined into an `if (C)` jump unless `L_rejoin` follows the jump's block.
    // (b) Multi-ref (`2 <= refs <= 6`): 1..6 straight-line stmts (<= 1 internal `if_goto`), preceded by a terminator,
    //     ending in `goto`/`return`/`break`/`continue`/`__builtin_trap()`, bounded by `r5_total_added` byte budget.
    for (uint32_t a = 1u; a + 1u < acount && !changed; ++a) {
      const SLine& sl = stmts[active[a]];
      if (sl.kind != 1u) continue;
      const uint32_t refs = count_refs(sl.label_id, acount);
      if (refs == 0u || refs > 6u) continue;
      const int32_t ld = depth_arr[a];
      if (depth_arr[a - 1u] != ld || !is_terminator(stmts[active[a - 1u]])) continue;

      if (refs == 1u) {
        int32_t end_idx = -1;
        int32_t rel_depth = 0;
        for (uint32_t k = a + 1u; k < acount && k <= a + 32u; ++k) {
          if (depth_arr[k] < ld) break;
          const SLine& sk = stmts[active[k]];
          const bool is_eh = is_else_open(k);
          if (sk.brace_delta < 0) rel_depth += sk.brace_delta;
          if (rel_depth < 0) break;
          if (rel_depth == 0 && !is_eh && sk.brace_delta == 0) {
            if (sk.kind == 3u) {
              if (sk.label_id != sl.label_id && k > a + 1u) {
                end_idx = static_cast<int32_t>(k);
              }
              break;
            }
            if (is_return_stmt(sk) || is_trap_stmt(sk)) {
              end_idx = static_cast<int32_t>(k);
              break;
            }
          }
          if (sk.kind != 0u && sk.kind != 1u && sk.kind != 2u && sk.kind != 4u &&
              !(rel_depth > 0 && sk.kind == 3u)) {
            break;
          }
          if (sk.brace_delta > 0) rel_depth += sk.brace_delta;
        }
        if (end_idx < 0 || rel_depth != 0) continue;
        const uint32_t e = static_cast<uint32_t>(end_idx);
        const uint32_t cnt = e - a;
        if (cnt == 0u || cnt > 32u) continue;
        if (has_cross_entry(a, e, acount) || has_bare_loop_ctrl(a + 1u, e + 1u, ld)) continue;

        int32_t j_idx = -1;
        for (uint32_t k = 0u; k < acount; ++k) {
          const SLine& sk = stmts[active[k]];
          if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == sl.label_id) {
            j_idx = static_cast<int32_t>(k);
            break;
          }
        }
        if (j_idx < 0) continue;
        const uint32_t ju = static_cast<uint32_t>(j_idx);
        if (ju >= a && ju <= e) continue;

        // V5-6 YWP safeguard: if ending in `goto L_rejoin;` and jumping from `if (C) goto L_cold;`,
        // reject if block contains any external IF_GOTO unless L_rejoin immediately follows the jump's block.
        if (stmts[active[e]].kind == 3u && stmts[active[ju]].kind == 2u) {
          bool has_ext_if_goto = false;
          for (uint32_t k = a + 1u; k < e; ++k) {
            const SLine& sk = stmts[active[k]];
            if (sk.kind != 2u) continue;
            bool internal_target = false;
            for (uint32_t m = a + 1u; m < e; ++m) {
              if (stmts[active[m]].kind == 1u && stmts[active[m]].label_id == sk.label_id) {
                internal_target = true;
                break;
              }
            }
            if (!internal_target) { has_ext_if_goto = true; break; }
          }
          if (has_ext_if_goto) {
            const uint64_t l_rejoin = stmts[active[e]].label_id;
            bool rejoin_follows = false;
            const int32_t jd = depth_arr[ju];
            for (uint32_t k = ju + 1u; k < acount; ++k) {
              if (depth_arr[k] < jd) break;
              if (depth_arr[k] == jd && stmts[active[k]].kind == 1u && stmts[active[k]].label_id == l_rejoin) {
                rejoin_follows = true;
                break;
              }
            }
            if (!rejoin_follows) continue;
          }
        }

        SLine blk_buf[32];
        for (uint32_t k = 0u; k < cnt; ++k) blk_buf[k] = stmts[active[a + 1u + k]];
        const uint16_t src_base_indent = blk_buf[cnt - 1u].indent;
        const SLine sj_copy = stmts[active[ju]];
        const uint32_t j_stmt_pos = active[ju];

        if (sj_copy.kind == 3u) {
          if (n + cnt < cap) {
            for (uint32_t k = a; k <= e; ++k) stmts[active[k]].kind = 5u;
            for (uint32_t k = 0u; k < cnt; ++k) {
              int32_t rel_ind = static_cast<int32_t>(blk_buf[k].indent) - static_cast<int32_t>(src_base_indent);
              if (rel_ind < 0) rel_ind = 0;
              blk_buf[k].indent = static_cast<uint16_t>(sj_copy.indent + static_cast<uint32_t>(rel_ind));
            }
            stmts[j_stmt_pos] = blk_buf[0];
            uint32_t ins_pos = j_stmt_pos + 1u;
            for (uint32_t k = 1u; k < cnt; ++k) insert_before(ins_pos++, blk_buf[k]);
            changed = true;
            any_change = true;
          }
        } else if (sj_copy.kind == 2u) {
          if (n + cnt + 2u < cap) {
            const char* cptr = (sj_copy.cond_off == 0xFFFFFFFFu) ? sj_copy.synth : (tb.data + sj_copy.cond_off);
            uint32_t hlen = 0u, clen = 0u;
            const char* hdr = alloc_synth(work_arena, "    if (", 8u, cptr, sj_copy.cond_len, ") {", 3u, &hlen);
            const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
            if (hdr && cls) {
              for (uint32_t k = a; k <= e; ++k) stmts[active[k]].kind = 5u;
              stmts[j_stmt_pos].kind = 4u;
              stmts[j_stmt_pos].synth = hdr;
              stmts[j_stmt_pos].synth_len = hlen;
              stmts[j_stmt_pos].brace_delta = 1;
              uint32_t ins_pos = j_stmt_pos + 1u;
              for (uint32_t k = 0u; k < cnt; ++k) {
                int32_t rel_ind = static_cast<int32_t>(blk_buf[k].indent) - static_cast<int32_t>(src_base_indent);
                if (rel_ind < 0) rel_ind = 0;
                blk_buf[k].indent = static_cast<uint16_t>(sj_copy.indent + 1u + static_cast<uint32_t>(rel_ind));
                insert_before(ins_pos++, blk_buf[k]);
              }
              SLine cls_sl{};
              cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
              cls_sl.indent = sj_copy.indent;
              cls_sl.orig_line = sj_copy.orig_line;
              insert_before(ins_pos, cls_sl);
              changed = true;
              any_change = true;
            }
          }
        }
      } else {
        // V5-6: Small multi-ref cold tail duplication (2 <= refs <= 6, 1..6 straight-line stmts, <= 1 internal if_goto)
        int32_t end_idx = -1;
        uint32_t if_goto_cnt = 0u;
        uint32_t blk_bytes = 0u;
        for (uint32_t k = a + 1u; k < acount && k <= a + 6u; ++k) {
          if (depth_arr[k] != ld) break;
          const SLine& sk = stmts[active[k]];
          if (sk.brace_delta != 0 || sk.kind == 1u || is_else_open(k)) break;
          if (sk.kind == 2u) {
            if (sk.label_id == sl.label_id) break;
            ++if_goto_cnt;
            if (if_goto_cnt > 1u) break;
            blk_bytes += sk.cond_len + 24u;
            continue;
          }
          if (sk.kind == 3u) {
            if (sk.label_id != sl.label_id && k > a + 1u) {
              blk_bytes += 20u;
              end_idx = static_cast<int32_t>(k);
            }
            break;
          }
          const char* sptr = nullptr;
          uint32_t slen = 0u;
          if (!get_stmt_text(sk, &sptr, &slen)) break;
          blk_bytes += slen;
          if (is_terminator(sk)) {
            end_idx = static_cast<int32_t>(k);
            break;
          }
        }
        if (end_idx < 0 || blk_bytes == 0u || blk_bytes > 600u) continue;
        const uint32_t e = static_cast<uint32_t>(end_idx);
        const uint32_t cnt = e - a;
        if (cnt == 0u || cnt > 6u) continue;
        if (r5_total_added + refs * blk_bytes > tb.cap / 4u) continue;
        if (n + refs * (cnt + 2u) >= cap) continue;

        const bool has_loop_ctrl = has_bare_loop_ctrl(a + 1u, e + 1u, ld);
        const int32_t src_loop = has_loop_ctrl ? enclosing_loop_idx(a) : -1;

        uint32_t j_list[6];
        uint32_t j_cnt = 0u;
        bool j_ok = true;
        for (uint32_t k = 0u; k < acount; ++k) {
          const SLine& sk = stmts[active[k]];
          if ((sk.kind == 2u || sk.kind == 3u) && sk.label_id == sl.label_id) {
            if (k >= a && k <= e) { j_ok = false; break; }
            if (has_loop_ctrl && enclosing_loop_idx(k) != src_loop) { j_ok = false; break; }
            if (j_cnt < 6u) j_list[j_cnt++] = k;
            else { j_ok = false; break; }
          }
        }
        if (!j_ok || j_cnt != refs) continue;

        SLine blk_buf[6];
        for (uint32_t k = 0u; k < cnt; ++k) blk_buf[k] = stmts[active[a + 1u + k]];

        // Pre-allocate any needed `if (...) {` / `}` headers before mutating
        const char* hdrs[6];
        uint32_t hlens[6];
        uint32_t clen = 0u;
        const char* cls = alloc_synth(work_arena, "    }", 5u, "", 0u, "", 0u, &clen);
        if (!cls) continue;
        bool alloc_ok = true;
        for (uint32_t r = 0u; r < j_cnt; ++r) {
          const SLine& sj = stmts[active[j_list[r]]];
          if (sj.kind == 2u) {
            const char* cptr = (sj.cond_off == 0xFFFFFFFFu) ? sj.synth : (tb.data + sj.cond_off);
            hdrs[r] = alloc_synth(work_arena, "    if (", 8u, cptr, sj.cond_len, ") {", 3u, &hlens[r]);
            if (!hdrs[r]) { alloc_ok = false; break; }
          } else {
            hdrs[r] = nullptr;
            hlens[r] = 0u;
          }
        }
        if (!alloc_ok) continue;

        // Mark cold tail deleted before inserting at jump sites in descending active[] order
        for (uint32_t k = a; k <= e; ++k) stmts[active[k]].kind = 5u;
        for (int32_t r = static_cast<int32_t>(j_cnt) - 1; r >= 0; --r) {
          const uint32_t ju = j_list[r];
          const SLine sj_copy = stmts[active[ju]];
          const uint32_t j_pos = active[ju];
          if (sj_copy.kind == 3u) {
            SLine first = blk_buf[0];
            first.indent = sj_copy.indent;
            stmts[j_pos] = first;
            uint32_t ins_pos = j_pos + 1u;
            for (uint32_t k = 1u; k < cnt; ++k) {
              SLine item = blk_buf[k];
              item.indent = sj_copy.indent;
              insert_before(ins_pos++, item);
            }
          } else {
            stmts[j_pos].kind = 4u;
            stmts[j_pos].synth = hdrs[r];
            stmts[j_pos].synth_len = hlens[r];
            stmts[j_pos].brace_delta = 1;
            uint32_t ins_pos = j_pos + 1u;
            for (uint32_t k = 0u; k < cnt; ++k) {
              SLine item = blk_buf[k];
              item.indent = static_cast<uint16_t>(sj_copy.indent + 1u);
              insert_before(ins_pos++, item);
            }
            SLine cls_sl{};
            cls_sl.kind = 4u; cls_sl.synth = cls; cls_sl.synth_len = clen; cls_sl.brace_delta = -1;
            cls_sl.indent = sj_copy.indent;
            cls_sl.orig_line = sj_copy.orig_line;
            insert_before(ins_pos, cls_sl);
          }
        }
        r5_total_added += refs * blk_bytes;
        changed = true;
        any_change = true;
      }
    }
    if (changed) continue;

    // V5-1: Post-Rule-4c Rule 5 fallback sweep (without the refs==1 && !prev_term skip)
    if (try_rule5(true)) { changed = true; continue; }

    if (!changed) break;
  }

  // Wave 31: Hybrid 2-Mode State-Machine Residual Goto Eliminator (100% zero-goto guarantee).
  {
    uint32_t acount = 0u;
    int32_t d = 0;
    for (uint32_t i = 0u; i < n; ++i) {
      if (stmts[i].kind == 5u) continue;
      const bool is_else_hdr = (stmts[i].kind == 4u && stmts[i].brace_delta == 0 && stmts[i].synth &&
                                starts_with(stmts[i].synth, stmts[i].synth_len, "    } else {", 12u));
      if (stmts[i].brace_delta < 0) d += stmts[i].brace_delta;
      active[acount] = i;
      depth_arr[acount] = is_else_hdr ? (d - 1) : d;
      if (stmts[i].brace_delta > 0) d += stmts[i].brace_delta;
      ++acount;
    }

    uint32_t residual_gotos = 0u;
    bool has_synth_goto = false;
    for (uint32_t a = 0u; a < acount; ++a) {
      const SLine& sl = stmts[active[a]];
      if (sl.kind == 2u || sl.kind == 3u) {
        ++residual_gotos;
      } else if (sl.kind == 4u && sl.synth && sl.synth_len >= 5u) {
        for (uint32_t c = 0u; c + 5u <= sl.synth_len; ++c) {
          if (sl.synth[c] == 'g' && sl.synth[c + 1u] == 'o' && sl.synth[c + 2u] == 't' &&
              sl.synth[c + 3u] == 'o' && sl.synth[c + 4u] == ' ') {
            has_synth_goto = true;
            break;
          }
        }
      }
    }

    if (residual_gotos > 0u || has_synth_goto) {
      // Check Mode 1 eligibility (Hybrid Structured-Region State Machine).
      bool mode1_ok = (!has_synth_goto && d == 0);
      if (mode1_ok) {
        int32_t loop_stack[64];
        uint32_t loop_depth = 0u;
        for (uint32_t a = 0u; a < acount; ++a) {
          const SLine& sl = stmts[active[a]];
          if (sl.kind == 4u && sl.brace_delta > 0 && sl.synth &&
              (starts_with(sl.synth, sl.synth_len, "    do {", 8u) ||
               starts_with(sl.synth, sl.synth_len, "    while (", 11u) ||
               starts_with(sl.synth, sl.synth_len, "    switch (", 12u))) {
            if (loop_depth < 64u) loop_stack[loop_depth++] = depth_arr[a];
            else { mode1_ok = false; break; }
          } else if (sl.kind == 4u && sl.brace_delta < 0 && loop_depth > 0u &&
                     depth_arr[a] == loop_stack[loop_depth - 1u]) {
            --loop_depth;
          }
          if (sl.kind == 1u && depth_arr[a] != 0) {
            mode1_ok = false;
            break;
          }
          if ((sl.kind == 2u || sl.kind == 3u) && loop_depth > 0u) {
            mode1_ok = false;
            break;
          }
          if (loop_depth == 0u && sl.kind == 4u && sl.synth &&
              (ends_with(sl.synth, sl.synth_len, "break;", 6u) ||
               ends_with(sl.synth, sl.synth_len, "continue;", 9u))) {
            mode1_ok = false;
            break;
          }
        }
        if (loop_depth != 0u) mode1_ok = false;
      }

      if (mode1_ok) {
        build_ref_ht(acount);
        uint32_t st_cap = ht_cap;
        uint64_t* st_keys = work_arena.alloc<uint64_t>(st_cap);
        uint32_t* st_vals = work_arena.alloc<uint32_t>(st_cap);
        uint8_t* st_used = work_arena.alloc<uint8_t>(st_cap);
        if (!st_keys || !st_vals || !st_used) {
          mode1_ok = false;
        } else {
          __builtin_memset(st_used, 0, st_cap);
          const uint32_t st_mask = st_cap - 1u;
          auto st_find = [&](uint64_t key) -> int64_t {
            uint32_t idx = static_cast<uint32_t>((key * 0x9E3779B97F4A7C15ULL) >> 32u) & st_mask;
            for (uint32_t probe = 0u; probe < st_cap; ++probe) {
              if (st_used[idx] == 0u) return -1;
              if (st_keys[idx] == key) return static_cast<int64_t>(st_vals[idx]);
              idx = (idx + 1u) & st_mask;
            }
            return -1;
          };
          auto st_insert = [&](uint64_t key, uint32_t val) -> bool {
            uint32_t idx = static_cast<uint32_t>((key * 0x9E3779B97F4A7C15ULL) >> 32u) & st_mask;
            for (uint32_t probe = 0u; probe < st_cap; ++probe) {
              if (st_used[idx] == 0u) {
                st_used[idx] = 1u;
                st_keys[idx] = key;
                st_vals[idx] = val;
                return true;
              }
              if (st_keys[idx] == key) return true;
              idx = (idx + 1u) & st_mask;
            }
            return false;
          };

          uint32_t first_non_skip = acount;
          for (uint32_t a = 0u; a < acount; ++a) {
            const SLine& sl = stmts[active[a]];
            if (sl.kind == 1u && count_refs(sl.label_id, acount) == 0u) continue;
            first_non_skip = a;
            break;
          }
          uint32_t next_sid = (first_non_skip < acount && stmts[active[first_non_skip]].kind == 1u) ? 0u : 1u;
          for (uint32_t a = 0u; a < acount && mode1_ok; ++a) {
            const SLine& sl = stmts[active[a]];
            if (sl.kind == 1u && count_refs(sl.label_id, acount) > 0u) {
              if (st_find(sl.label_id) < 0) {
                if (!st_insert(sl.label_id, next_sid++)) mode1_ok = false;
              }
            }
          }
          // Verify every active goto target resolves to a valid state_id.
          for (uint32_t a = 0u; a < acount && mode1_ok; ++a) {
            const SLine& sl = stmts[active[a]];
            if ((sl.kind == 2u || sl.kind == 3u) && st_find(sl.label_id) < 0) {
              mode1_ok = false;
            }
          }

          if (mode1_ok) {
            const uint32_t max_orig = body_start_line + raw_lines + 4u;
            uint32_t* line_remap = work_arena.alloc<uint32_t>(max_orig + 1u);
            if (!line_remap && &work_arena != &emit_arena) {
              line_remap = emit_arena.alloc<uint32_t>(max_orig + 1u);
            }
            if (line_remap) {
              auto serialize_mode1 = [&](char* dst, uint32_t dst_cap, uint32_t* out_wp, uint32_t* out_line_final) -> bool {
                for (uint32_t i = 0u; i <= max_orig; ++i) line_remap[i] = 0u;
                uint32_t wp = 0u;
                bool overflow = false;
                auto put_ch = [&](char ch) {
                  if (wp + 1u < dst_cap) dst[wp++] = ch;
                  else overflow = true;
                };
                auto put_mem = [&](const char* s, uint32_t l) {
                  if (wp + l < dst_cap) {
                    hex::mem_copy(dst + wp, s, l);
                    wp += l;
                  } else {
                    overflow = true;
                  }
                };
                auto put_u32 = [&](uint32_t v) {
                  char dbuf[12];
                  uint32_t dn = 0u;
                  if (v == 0u) dbuf[dn++] = '0';
                  else {
                    char tmp[12];
                    uint32_t tn = 0u;
                    while (v > 0u) {
                      tmp[tn++] = static_cast<char>('0' + (v % 10u));
                      v /= 10u;
                    }
                    while (tn > 0u) dbuf[dn++] = tmp[--tn];
                  }
                  put_mem(dbuf, dn);
                };

                auto put_hex = [&](uint64_t v) {
                  static constexpr char kHex[] = "0123456789ABCDEF";
                  char hbuf[18];
                  uint32_t hn = 0u;
                  if (v == 0ULL) hbuf[hn++] = '0';
                  else {
                    char tmp[18];
                    uint32_t tn = 0u;
                    while (v > 0ULL) {
                      tmp[tn++] = kHex[v & 0xFu];
                      v >>= 4u;
                    }
                    while (tn > 0u) hbuf[hn++] = tmp[--tn];
                  }
                  put_mem(hbuf, hn);
                };

                put_mem(tb.data, body_start_off);
                for (uint32_t l = 1u; l < body_start_line && l <= max_orig; ++l) line_remap[l] = l;

                uint32_t out_line = body_start_line;
                put_mem("    unsigned int __hex_state = 0u;\n", 35u);
                put_mem("    while (__hex_state != 0xFFFFFFFFu) {\n", 41u);
                put_mem("        switch (__hex_state) {\n", 31u);
                put_mem("        case 0u: /* entry 0x", 28u);
                put_hex(base_addr);
                put_mem(" */\n", 4u);
                out_line += 4u;

                bool in_case = true;
                bool case_has_stmt = false;
                bool last_d0_was_term = false;
                bool first_seen = false;

                for (uint32_t a = 0u; a < acount && !overflow; ++a) {
                  const SLine& sl = stmts[active[a]];
                  if (sl.kind == 1u) {
                    const int64_t sid = st_find(sl.label_id);
                    if (sid < 0) continue;  // unreferenced label
                    if (!first_seen && sid == 0) {
                      first_seen = true;
                      if (sl.orig_line <= max_orig && line_remap[sl.orig_line] == 0u) {
                        line_remap[sl.orig_line] = (out_line > 1u) ? (out_line - 1u) : 1u;
                      }
                      continue;
                    }
                    first_seen = true;
                    if (in_case && (!case_has_stmt || !last_d0_was_term)) {
                      put_mem("            __hex_state = ", 26u);
                      put_u32(static_cast<uint32_t>(sid));
                      put_mem("u; break;\n", 10u);
                      ++out_line;
                    }
                    if (sl.orig_line <= max_orig && line_remap[sl.orig_line] == 0u) {
                      line_remap[sl.orig_line] = out_line;
                    }
                    put_mem("        case ", 13u);
                    put_u32(static_cast<uint32_t>(sid));
                    put_mem("u: /* block 0x", 14u);
                    put_hex(sl.label_id);
                    put_mem(" */\n", 4u);
                    ++out_line;
                    in_case = true;
                    case_has_stmt = false;
                    last_d0_was_term = false;
                    continue;
                  }

                  first_seen = true;
                  if (sl.orig_line <= max_orig && line_remap[sl.orig_line] == 0u) {
                    line_remap[sl.orig_line] = out_line;
                  }
                  for (uint16_t sp = 0u; sp < sl.indent + 2u; ++sp) put_mem("    ", 4u);
                  if (sl.kind == 3u) {
                    const uint32_t sid = static_cast<uint32_t>(st_find(sl.label_id));
                    put_mem("    __hex_state = ", 18u);
                    put_u32(sid);
                    put_mem("u; break;", 9u);
                  } else if (sl.kind == 2u) {
                    const uint32_t sid = static_cast<uint32_t>(st_find(sl.label_id));
                    const char* cptr = (sl.cond_off == 0xFFFFFFFFu && sl.synth) ? sl.synth : (tb.data + sl.cond_off);
                    put_mem("    if (", 8u);
                    put_mem(cptr, sl.cond_len);
                    put_mem(") { __hex_state = ", 18u);
                    put_u32(sid);
                    put_mem("u; break; }", 11u);
                  } else if (sl.kind == 4u) {
                    uint32_t seg = 0u;
                    for (uint32_t p = 0u; p < sl.synth_len; ++p) {
                      if (sl.synth[p] == '\n') {
                        put_mem(sl.synth + seg, p - seg);
                        put_ch('\n');
                        ++out_line;
                        for (uint16_t sp = 0u; sp < sl.indent + 2u; ++sp) put_mem("    ", 4u);
                        seg = p + 1u;
                      }
                    }
                    if (seg < sl.synth_len) put_mem(sl.synth + seg, sl.synth_len - seg);
                  } else {
                    put_mem(tb.data + sl.off, sl.len);
                  }
                  put_ch('\n');
                  ++out_line;
                  case_has_stmt = true;
                  if (depth_arr[a] == 0) {
                    last_d0_was_term = (sl.kind == 3u) || is_return_stmt(sl) || is_trap_stmt(sl);
                  }
                }

                if (in_case && (!case_has_stmt || !last_d0_was_term)) {
                  put_mem("            __hex_state = 0xFFFFFFFFu; break;\n", 46u);
                  ++out_line;
                }
                put_mem("        default:\n", 17u);
                put_mem("            __hex_state = 0xFFFFFFFFu;\n", 39u);
                put_mem("            break;\n", 19u);
                put_mem("        }\n", 10u);
                put_mem("    }\n", 6u);
                out_line += 5u;
                if (fallback_ret) {
                  uint32_t flen = 0u;
                  while (fallback_ret[flen] != '\0') ++flen;
                  put_mem(fallback_ret, flen);
                  ++out_line;
                }
                if (overflow || wp + 4u >= dst_cap) return false;
                dst[wp] = '\0';
                *out_wp = wp;
                *out_line_final = out_line;
                return true;
              };

              const size_t out_mark = work_arena.used();
              const uint32_t est_cap = tb.len + (acount * 32u) + 32768u;
              uint32_t new_cap = (est_cap < tb.cap) ? est_cap : tb.cap;
              char* out_mem = work_arena.alloc<char>(new_cap);
              bool copy_back = true;
              uint32_t wp = 0u;
              uint32_t out_line = body_start_line;
              bool ok = (out_mem != nullptr) && serialize_mode1(out_mem, new_cap, &wp, &out_line);
              if (!ok) {
                work_arena.restore(out_mark);
                const uint32_t big_cap = (est_cap > tb.cap) ? est_cap : (tb.len * 2u + 32768u);
                out_mem = emit_arena.alloc<char>(big_cap);
                copy_back = false;
                if (out_mem) {
                  new_cap = big_cap;
                  ok = serialize_mode1(out_mem, new_cap, &wp, &out_line);
                }
              }
              if (ok) {
                uint32_t last_valid = (out_line > 1u) ? (out_line - 1u) : 1u;
                for (int32_t l = static_cast<int32_t>(max_orig); l >= 1; --l) {
                  if (line_remap[l] != 0u) last_valid = line_remap[l];
                  else line_remap[l] = last_valid;
                }
                for (uint32_t k = 0u; k < tb.lm_count; ++k) {
                  const uint32_t ol = tb.lm[k].line_no;
                  if (ol >= 1u && ol <= max_orig) tb.lm[k].line_no = line_remap[ol];
                }
                if (copy_back) {
                  hex::mem_copy(tb.data, out_mem, wp + 1u);
                } else {
                  tb.data = out_mem;
                  tb.cap = new_cap;
                }
                tb.len = wp;
                tb.line_no = out_line;
                (void)body_len;
                return true;
              }
            }
          }
        }
      }

      // Mode 2 fallback: Flat-CFG State Machine from pristine tb.data[body_start_off..tb.len].
      work_arena.restore(struct_mark);
      return emit_flat_state_machine(tb, body_start_off, body_start_line, raw_lines, base_addr, fallback_ret, work_arena, emit_arena);
    }
  }

  if (!any_change) return false;

  // V4-0: Serialize into work_arena and copy back into tb.data so giant functions consume 0 extra emit_arena.
  const uint32_t est_cap = tb.len + (tb.len / 2u) + 16384u;
  const uint32_t new_cap = (est_cap < tb.cap) ? est_cap : tb.cap;
  char* out_mem = work_arena.alloc<char>(new_cap);
  bool copy_back = true;
  if (!out_mem && &work_arena != &emit_arena) {
    out_mem = emit_arena.alloc<char>(new_cap);
    copy_back = false;
  }
  const uint32_t max_orig = body_start_line + raw_lines + 4u;
  uint32_t* line_remap = work_arena.alloc<uint32_t>(max_orig + 1u);
  if (!out_mem || !line_remap) return false;
  for (uint32_t i = 0u; i <= max_orig; ++i) line_remap[i] = 0u;

  uint32_t wp = 0u;
  auto put_ch = [&](char ch) {
    if (wp + 1u < new_cap) out_mem[wp++] = ch;
  };
  auto put_mem = [&](const char* s, uint32_t l) {
    for (uint32_t i = 0u; i < l; ++i) put_ch(s[i]);
  };
  auto put_hex = [&](uint64_t hv) {
    char hbuf[20];
    uint32_t hlen = 0u;
    if (hv == 0ULL) hbuf[hlen++] = '0';
    else {
      char tmp[20]; uint32_t tn = 0u;
      while (hv > 0ULL) {
        const uint32_t d4 = static_cast<uint32_t>(hv & 0xFu);
        tmp[tn++] = static_cast<char>(d4 < 10u ? ('0' + d4) : ('A' + d4 - 10u));
        hv >>= 4u;
      }
      while (tn > 0u) hbuf[hlen++] = tmp[--tn];
    }
    put_mem(hbuf, hlen);
  };

  // Copy prelude verbatim
  put_mem(tb.data, body_start_off);
  for (uint32_t l = 1u; l < body_start_line && l <= max_orig; ++l) line_remap[l] = l;

  uint32_t out_line = body_start_line;
  bool prev_was_label = false;
  for (uint32_t i = 0u; i < n; ++i) {
    const SLine& sl = stmts[i];
    if (sl.kind == 5u) continue;
    const bool is_close = (sl.kind == 4u && sl.synth && sl.synth_len >= 5u && sl.synth[4] == '}');
    if (prev_was_label && is_close) {
      for (uint16_t sp = 0u; sp < sl.indent + 1u; ++sp) put_mem("    ", 4u);
      put_mem("(void)0;\n", 9u);
      ++out_line;
    }
    if (sl.orig_line <= max_orig && line_remap[sl.orig_line] == 0u) {
      line_remap[sl.orig_line] = out_line;
    }
    if (sl.kind != 1u) {
      for (uint16_t sp = 0u; sp < sl.indent; ++sp) put_mem("    ", 4u);
    }
    if (sl.kind == 4u) {
      uint32_t seg = 0u;
      for (uint32_t p = 0u; p < sl.synth_len; ++p) {
        if (sl.synth[p] == '\n') {
          put_mem(sl.synth + seg, p - seg);
          put_ch('\n');
          ++out_line;
          for (uint16_t sp = 0u; sp < sl.indent; ++sp) put_mem("    ", 4u);
          seg = p + 1u;
        }
      }
      if (seg < sl.synth_len) put_mem(sl.synth + seg, sl.synth_len - seg);
    } else if (sl.kind == 2u) {
      const char* cptr = (sl.cond_off == 0xFFFFFFFFu && sl.synth) ? sl.synth : (tb.data + sl.cond_off);
      put_mem("    if (", 8u);
      put_mem(cptr, sl.cond_len);
      put_mem(") goto loc_", 11u);
      put_hex(sl.label_id);
      put_ch(';');
    } else if (sl.kind == 3u) {
      put_mem("    goto loc_", 13u);
      put_hex(sl.label_id);
      put_ch(';');
    } else {
      put_mem(tb.data + sl.off, sl.len);
    }
    put_ch('\n');
    ++out_line;
    prev_was_label = (sl.kind == 1u);
  }
  if (prev_was_label) {
    put_mem("    (void)0;\n", 13u);
    ++out_line;
  }
  if (wp + 4u >= new_cap) return false;
  out_mem[wp] = '\0';

  // Fill any unmapped orig lines (from deleted labels/gotos) with nearest following line
  uint32_t last_valid = (out_line > 1u) ? (out_line - 1u) : 1u;
  for (int32_t l = static_cast<int32_t>(max_orig); l >= 1; --l) {
    if (line_remap[l] != 0u) last_valid = line_remap[l];
    else line_remap[l] = last_valid;
  }
  for (uint32_t k = 0u; k < tb.lm_count; ++k) {
    const uint32_t ol = tb.lm[k].line_no;
    if (ol >= 1u && ol <= max_orig) tb.lm[k].line_no = line_remap[ol];
  }

  if (copy_back) {
    hex::mem_copy(tb.data, out_mem, wp + 1u);
  } else {
    tb.data = out_mem;
    tb.cap = new_cap;
  }
  tb.len = wp;
  tb.line_no = out_line;
  (void)body_len;
  return true;
}

// P5-2: Recognize LL/SC atomic loops (LD[A]XR + optional op + ST[L]XR + CBNZ, or LL/SC CAS)
// and emit __atomic_fetch_* / __atomic_exchange_n / __atomic_compare_exchange_n.
static bool try_emit_llsc_atomic_loop(
    const uint32_t* words,
    uint32_t word_count,
    uint32_t start_idx,
    uint64_t base_addr,
    const uint8_t* is_label,
    AnalysisCtx& ctx,
    bool emit,
    TextBuf* tb,
    uint32_t* out_consumed) {
  if (!words || !out_consumed || start_idx + 2u >= word_count) return false;
  const uint32_t w0 = words[start_idx];
  if ((w0 & 0x3FFF7C00u) != 0x085F7C00u) return false;
  const uint32_t sz = (w0 >> 30u) & 3u;
  const uint32_t bits = 8u << sz;
  const bool acq = ((w0 >> 15u) & 1u) != 0u;
  const uint32_t rn = (w0 >> 5u) & 31u;
  const uint32_t rt = w0 & 31u;
  if (rt >= 31u) return false;

  auto order_name = [](bool a, bool r) -> const char* {
    if (a && r) return "__ATOMIC_SEQ_CST";
    if (a) return "__ATOMIC_ACQUIRE";
    if (r) return "__ATOMIC_RELEASE";
    return "__ATOMIC_RELAXED";
  };

  auto no_inner_labels = [&](uint32_t end_excl) -> bool {
    if (!is_label) return true;
    for (uint32_t k = start_idx + 1u; k < end_excl; ++k) {
      if (is_label[k] != 0u) return false;
    }
    return true;
  };

  // Pattern A: fetch-op / exchange loop
  {
    enum OpKind { kExch = 0, kAdd, kSub, kAnd, kBic, kOrr, kEor };
    OpKind okind = kExch;
    bool op_has_imm = false;
    uint64_t op_imm = 0ULL;
    uint32_t op_rm = 31u;
    uint32_t op_rd = rt;
    uint32_t st_idx = start_idx + 1u;

    if (start_idx + 3u < word_count) {
      const uint32_t w1 = words[start_idx + 1u];
      bool matched_op = false;
      if ((w1 & 0x1F800000u) == 0x11000000u && ((w1 >> 29u) & 1u) == 0u) {
        const uint32_t rn1 = (w1 >> 5u) & 31u;
        const uint32_t rd1 = w1 & 31u;
        const bool is_sub = ((w1 >> 30u) & 1u) != 0u;
        const uint32_t sh = (w1 >> 22u) & 1u;
        if (rn1 == rt && rd1 < 31u && rd1 != rn) {
          okind = is_sub ? kSub : kAdd;
          op_has_imm = true;
          op_imm = static_cast<uint64_t>((w1 >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
          op_rd = rd1;
          matched_op = true;
        }
      }
      if (!matched_op && (w1 & 0x1F20FC00u) == 0x0B000000u && ((w1 >> 29u) & 1u) == 0u) {
        const uint32_t rn1 = (w1 >> 5u) & 31u;
        const uint32_t rm1 = (w1 >> 16u) & 31u;
        const uint32_t rd1 = w1 & 31u;
        const bool is_sub = ((w1 >> 30u) & 1u) != 0u;
        if (rd1 < 31u && rd1 != rn && (rn1 == rt || (!is_sub && rm1 == rt))) {
          okind = is_sub ? kSub : kAdd;
          op_has_imm = false;
          op_rm = (rn1 == rt) ? rm1 : rn1;
          op_rd = rd1;
          matched_op = true;
        }
      }
      if (!matched_op && (w1 & 0x1F20FC00u) == 0x0A000000u && ((w1 >> 29u) & 3u) != 3u) {
        const uint32_t opc1 = (w1 >> 29u) & 3u;
        const bool inv_n = ((w1 >> 21u) & 1u) != 0u;
        const uint32_t rn1 = (w1 >> 5u) & 31u;
        const uint32_t rm1 = (w1 >> 16u) & 31u;
        const uint32_t rd1 = w1 & 31u;
        if (rd1 < 31u && rd1 != rn && (!inv_n || opc1 == 0u)) {
          if (rn1 == rt || (!inv_n && rm1 == rt)) {
            if (opc1 == 0u) okind = inv_n ? kBic : kAnd;
            else if (opc1 == 1u) okind = kOrr;
            else okind = kEor;
            op_has_imm = false;
            op_rm = (rn1 == rt) ? rm1 : rn1;
            op_rd = rd1;
            matched_op = true;
          }
        }
      }
      if (matched_op) st_idx = start_idx + 2u;
    }

    if (st_idx + 1u < word_count && no_inner_labels(st_idx + 2u)) {
      const uint32_t wst = words[st_idx];
      const uint32_t wb = words[st_idx + 1u];
      if ((wst & 0x3FE07C00u) == 0x08007C00u &&
          ((wst >> 30u) & 3u) == sz &&
          ((wst >> 5u) & 31u) == rn &&
          (wb & 0xFF000000u) == 0x35000000u) {
        const uint32_t rs = (wst >> 16u) & 31u;
        const uint32_t st_rt = wst & 31u;
        const bool rel = ((wst >> 15u) & 1u) != 0u;
        const uint32_t br_rs = wb & 31u;
        const int64_t bdelta = sign_extend((wb >> 5u) & 0x7FFFFu, 19u);
        const int64_t tgt_idx = static_cast<int64_t>(st_idx + 1u) + bdelta;
        const bool st_val_ok = (okind != kExch) ? (st_rt == op_rd) : (st_rt != rt && st_rt != rn);
        if (rs < 31u && rs != rn && rs != rt && br_rs == rs &&
            tgt_idx == static_cast<int64_t>(start_idx) && st_val_ok) {
          const char* ut = neon_utype(bits);
          const char* ord = order_name(acq, rel);
          if (!emit) {
            ctx.uses_uintptr = true;
            mark_mem_types(ctx, bits, false, false);
            if (rn == 31u) ctx.uses_sp = true;
            else ctx.mark_gpr_read(rn);
            if (okind == kExch) {
              if (st_rt < 31u) ctx.mark_gpr_read(st_rt);
            } else if (!op_has_imm && op_rm < 31u) {
              ctx.mark_gpr_read(op_rm);
            }
            ctx.mark_gpr_write(rt, bits == 64u);
            if (okind != kExch && op_rd != rt) ctx.mark_gpr_write(op_rd, bits == 64u);
            ctx.mark_gpr_write(rs, false);
          } else if (tb) {
            tb->record_line(base_addr + static_cast<uint64_t>(start_idx) * 4ULL);
            tb->put_str("    ");
            tb->put_reg_x(rt);
            tb->put_str(" = ");
            if (okind == kExch) tb->put_str("__atomic_exchange_n((");
            else if (okind == kAdd) tb->put_str("__atomic_fetch_add((");
            else if (okind == kSub) tb->put_str("__atomic_fetch_sub((");
            else if (okind == kAnd || okind == kBic) tb->put_str("__atomic_fetch_and((");
            else if (okind == kOrr) tb->put_str("__atomic_fetch_or((");
            else tb->put_str("__atomic_fetch_xor((");
            tb->put_str(ut);
            tb->put_str(" *)(uintptr_t)");
            tb->put_reg_x_or_sp(rn);
            tb->put_str(", ");
            if (okind == kBic) {
              tb->put_str("(");
              tb->put_str(ut);
              tb->put_str(")~(");
              tb->put_str(ut);
              tb->put_str(")");
              tb->put_reg_x(op_rm);
            } else if (okind == kExch) {
              tb->put_str("(");
              tb->put_str(ut);
              tb->put_str(")");
              tb->put_reg_x(st_rt);
            } else if (op_has_imm) {
              tb->put_str("(");
              tb->put_str(ut);
              tb->put_str(")");
              tb->put_imm(op_imm);
            } else {
              tb->put_str("(");
              tb->put_str(ut);
              tb->put_str(")");
              tb->put_reg_x(op_rm);
            }
            tb->put_str(", ");
            tb->put_str(ord);
            tb->put_str(");\n");
            ctx.clear_adrp(rt);
            tb->record_line(base_addr + static_cast<uint64_t>(st_idx) * 4ULL);
            tb->put_str("    ");
            tb->put_reg_x(rs);
            tb->put_str(" = 0;\n");
            ctx.clear_adrp(rs);
          }
          *out_consumed = (st_idx + 2u) - start_idx;
          return true;
        }
      }
    }
  }

  // Pattern B: LL/SC CAS loop
  if (start_idx + 4u < word_count && no_inner_labels(start_idx + 5u)) {
    const uint32_t w1 = words[start_idx + 1u];
    const uint32_t w2 = words[start_idx + 2u];
    const uint32_t w3 = words[start_idx + 3u];
    const uint32_t w4 = words[start_idx + 4u];
    const bool is_cmp_reg = ((w1 & 0x7F20FC1Fu) == 0x6B00001Fu) && (((w1 >> 5u) & 31u) == rt);
    const bool is_bne = ((w2 & 0xFF00001Fu) == 0x54000001u);
    const bool is_stx = ((w3 & 0x3FE07C00u) == 0x08007C00u) && ((w3 >> 30u) & 3u) == sz && ((w3 >> 5u) & 31u) == rn;
    const bool is_cbnz = ((w4 & 0xFF000000u) == 0x35000000u);
    if (is_cmp_reg && is_bne && is_stx && is_cbnz) {
      const uint32_t exp_reg = (w1 >> 16u) & 31u;
      const uint32_t rs = (w3 >> 16u) & 31u;
      const uint32_t des_reg = w3 & 31u;
      const bool rel = ((w3 >> 15u) & 1u) != 0u;
      const int64_t bne_tgt = static_cast<int64_t>(start_idx + 2u) + sign_extend((w2 >> 5u) & 0x7FFFFu, 19u);
      const int64_t cb_tgt = static_cast<int64_t>(start_idx + 4u) + sign_extend((w4 >> 5u) & 0x7FFFFu, 19u);
      if (rs < 31u && rs != rn && rs != rt && (w4 & 31u) == rs &&
          cb_tgt == static_cast<int64_t>(start_idx) &&
          bne_tgt >= static_cast<int64_t>(start_idx + 5u) && bne_tgt <= static_cast<int64_t>(start_idx + 6u)) {
        const char* ut = neon_utype(bits);
        const char* succ = order_name(acq, rel);
        const char* fail = acq ? "__ATOMIC_ACQUIRE" : "__ATOMIC_RELAXED";
        if (!emit) {
          ctx.uses_uintptr = true;
          mark_mem_types(ctx, bits, false, false);
          if (rn == 31u) ctx.uses_sp = true;
          else ctx.mark_gpr_read(rn);
          if (exp_reg < 31u) ctx.mark_gpr_read(exp_reg);
          if (des_reg < 31u) ctx.mark_gpr_read(des_reg);
          ctx.mark_gpr_write(rt, bits == 64u);
          ctx.mark_gpr_write(rs, false);
        } else if (tb) {
          tb->record_line(base_addr + static_cast<uint64_t>(start_idx) * 4ULL);
          tb->put_str("    { ");
          tb->put_str(ut);
          tb->put_str(" __exp = (");
          tb->put_str(ut);
          tb->put_str(")");
          tb->put_reg_x(exp_reg);
          tb->put_str("; __atomic_compare_exchange_n((");
          tb->put_str(ut);
          tb->put_str(" *)(uintptr_t)");
          tb->put_reg_x_or_sp(rn);
          tb->put_str(", &__exp, (");
          tb->put_str(ut);
          tb->put_str(")");
          tb->put_reg_x(des_reg);
          tb->put_str(", 0, ");
          tb->put_str(succ);
          tb->put_str(", ");
          tb->put_str(fail);
          tb->put_str("); ");
          tb->put_reg_x(rt);
          tb->put_str(" = __exp; }\n");
          ctx.clear_adrp(rt);
        }
        *out_consumed = 5u;
        return true;
      }
    }
  }

  return false;
}

// Helpers for validating clang -O0 spilled jump-table bounds-check intervals.
static inline bool jt_is_branch_or_call(uint32_t w) {
  if ((w & 0x7C000000u) == 0x14000000u) return true;  // B / BL
  if ((w & 0xFF000010u) == 0x54000000u) return true;  // B.cond
  if ((w & 0x7E000000u) == 0x34000000u) return true;  // CBZ / CBNZ
  if ((w & 0x7E000000u) == 0x36000000u) return true;  // TBZ / TBNZ
  if ((w & 0xFE000000u) == 0xD6000000u) return true;  // BR / BLR / RET / PAC-branch
  if ((w & 0xFF000000u) == 0xD4000000u) return true;  // SVC / HVC / SMC / BRK / HLT
  return false;
}

static inline bool jt_writes_reg(uint32_t w, uint32_t reg) {
  // Pre/post-index writeback on LDR/STR (bits[11:10] == 01 or 11)
  if ((w & 0x3B200400u) == 0x38000400u && ((w >> 5u) & 31u) == reg) return true;
  // Pre/post-index writeback on LDP/STP (mode == 01 or 11)
  if ((w & 0x3A000000u) == 0x28000000u) {
    const uint32_t mode = (w >> 23u) & 3u;
    if ((mode == 1u || mode == 3u) && ((w >> 5u) & 31u) == reg) return true;
  }
  if (reg == 31u) {
    // Only non-flag-setting ADD/SUB (imm / ext) and non-ANDS logical-imm write SP (Rd=31).
    if ((w & 0x1F800000u) == 0x11000000u && ((w >> 29u) & 1u) == 0u && (w & 31u) == 31u) return true;
    if ((w & 0x1FE00000u) == 0x0B200000u && ((w >> 29u) & 1u) == 0u && (w & 31u) == 31u) return true;
    if ((w & 0x1F800000u) == 0x12000000u && ((w >> 29u) & 3u) != 3u && (w & 31u) == 31u) return true;
    return false;
  }
  // Data-processing immediate (ADD/SUB/ADDS/SUBS/ADR/ADRP/MOV*/BFM/EXTR/logical-imm)
  if ((w & 0x1C000000u) == 0x10000000u && (w & 31u) == reg) return true;
  // Data-processing register (exclude CCMP/CCMN which do not write GPR Rd)
  if ((w & 0x0E000000u) == 0x0A000000u && (w & 0x1FE00800u) != 0x1A400000u && (w & 31u) == reg) return true;
  // Non-SIMD loads (unsigned/unscaled/pre/post/reg-offset; exclude stores opc==0 and PRFM)
  if ((w & 0x3A000000u) == 0x38000000u && ((w >> 26u) & 1u) == 0u) {
    const uint32_t size_f = (w >> 30u) & 3u;
    const uint32_t opc = (w >> 22u) & 3u;
    if (opc != 0u && !(size_f == 3u && opc == 2u) && (w & 31u) == reg) return true;
  }
  // Load literal (non-SIMD)
  if ((w & 0x3B000000u) == 0x18000000u && ((w >> 26u) & 1u) == 0u && (w & 31u) == reg) return true;
  // LDP / LDNP (non-SIMD, L=1)
  if ((w & 0x3A400000u) == 0x28400000u && ((w >> 26u) & 1u) == 0u) {
    if ((w & 31u) == reg || ((w >> 10u) & 31u) == reg) return true;
  }
  // Load-exclusive / LDAR / LDAPR (L=1)
  if ((w & 0x3F400000u) == 0x08400000u && (w & 31u) == reg) return true;
  // Store-exclusive writes status register Rs (bits[20:16])
  if ((w & 0x3F400000u) == 0x08000000u && ((w >> 23u) & 1u) == 0u && ((w >> 16u) & 31u) == reg) return true;
  // FP-to-GPR moves/converts (FMOV/FCVT*) and MRS
  if ((w & 0x1F000000u) == 0x1E000000u && (w & 31u) == reg) return true;
  if ((w & 0xFFF00000u) == 0xD5300000u && (w & 31u) == reg) return true;
  return false;
}

static inline bool jt_may_overwrite_slot(uint32_t w, uint32_t base_reg, int64_t slot_off, uint32_t slot_width) {
  const int64_t slot_end = slot_off + static_cast<int64_t>(slot_width);
  auto overlaps = [&](int64_t st_off, uint32_t st_w) -> bool {
    return st_off < slot_end && slot_off < st_off + static_cast<int64_t>(st_w);
  };
  // Unsigned-offset STR/STRB/STRH (GPR and SIMD)
  if ((w & 0x3B000000u) == 0x39000000u) {
    const uint32_t v = (w >> 26u) & 1u;
    const uint32_t size_f = (w >> 30u) & 3u;
    const uint32_t opc = (w >> 22u) & 3u;
    const bool is_st = (v == 0u && opc == 0u) || (v == 1u && (opc == 0u || (size_f == 0u && opc == 2u)));
    if (is_st && ((w >> 5u) & 31u) == base_reg) {
      const uint32_t st_w = (v == 1u && size_f == 0u && opc == 2u) ? 16u : (1u << size_f);
      const int64_t st_off = static_cast<int64_t>(((w >> 10u) & 0xFFFu) * st_w);
      return overlaps(st_off, st_w);
    }
  }
  // Unscaled / pre-index / post-index STUR/STR (GPR and SIMD)
  if ((w & 0x3B200000u) == 0x38000000u) {
    const uint32_t v = (w >> 26u) & 1u;
    const uint32_t size_f = (w >> 30u) & 3u;
    const uint32_t opc = (w >> 22u) & 3u;
    const bool is_st = (v == 0u && opc == 0u) || (v == 1u && (opc == 0u || (size_f == 0u && opc == 2u)));
    if (is_st && ((w >> 5u) & 31u) == base_reg) {
      const uint32_t st_w = (v == 1u && size_f == 0u && opc == 2u) ? 16u : (1u << size_f);
      const uint32_t mode = (w >> 10u) & 3u;
      const int64_t st_off = (mode == 1u) ? 0LL : sign_extend((w >> 12u) & 0x1FFu, 9u);
      return overlaps(st_off, st_w);
    }
  }
  // Register-offset STR (GPR and SIMD) -> unknown offset, conservatively assume overlap
  if ((w & 0x3B200C00u) == 0x38200800u) {
    const uint32_t v = (w >> 26u) & 1u;
    const uint32_t size_f = (w >> 30u) & 3u;
    const uint32_t opc = (w >> 22u) & 3u;
    const bool is_st = (v == 0u && opc == 0u) || (v == 1u && (opc == 0u || (size_f == 0u && opc == 2u)));
    if (is_st && ((w >> 5u) & 31u) == base_reg) return true;
  }
  // STP / STNP (GPR and SIMD, L=0)
  if ((w & 0x3A400000u) == 0x28000000u && ((w >> 5u) & 31u) == base_reg) {
    const uint32_t v = (w >> 26u) & 1u;
    const uint32_t opc = (w >> 30u) & 3u;
    const uint32_t ew = (v == 0u) ? ((opc == 2u) ? 8u : 4u) : (4u << opc);
    const uint32_t mode = (w >> 23u) & 3u;
    const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
    const int64_t st_off = (mode == 1u) ? 0LL : (imm7 * static_cast<int64_t>(ew));
    return overlaps(st_off, 2u * ew);
  }
  // Store-exclusive / STLR (L=0) -> conservatively assume overlap if base matches
  if ((w & 0x3F400000u) == 0x08000000u && ((w >> 5u) & 31u) == base_reg) return true;
  return false;
}

static uint32_t scan_arm64_jumptables(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    uint8_t* is_label,
    uint8_t* has_back_edge,
    hex::Arena& work_arena,
    JumpTableInfo* out_jts,
    uint32_t max_jts) {
  uint32_t jt_count = 0u;
  constexpr uint32_t kMaxLookback = 32u;
  constexpr uint32_t kMaxCmpLookback = 4u;

  for (uint32_t i = 0u; i < word_count && jt_count < max_jts; ++i) {
    const uint32_t w = words[i];
    if (!((w & 0xFFFFFC1Fu) == 0xD61F0000u || (w & 0xFFFFF81Fu) == 0xD61F081Fu || (w & 0xFFFFF800u) == 0xD71F0800u)) {
      continue;
    }
    const uint8_t br_reg = static_cast<uint8_t>((w >> 5u) & 31u);
    const uint64_t br_pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
    JumpTableInfo& jt = out_jts[jt_count++];
    jt = JumpTableInfo{};
    jt.br_idx = i;
    jt.load_idx = 0xFFFFFFFFu;
    jt.br_reg = br_reg;
    jt.index_reg = 0xFFu;
    if (br_reg == 30u || br_reg == 31u) continue;

    bool has_rel_add = false;
    uint32_t add_idx = 0xFFFFFFFFu;
    uint8_t add_rn = 0xFFu;
    uint8_t add_rm = 0xFFu;
    uint32_t add_shift = 0u;
    bool add_is_ext = false;
    uint32_t add_option = 0u;

    bool has_load = false;
    uint32_t load_idx = 0xFFFFFFFFu;
    uint8_t load_rt = 0xFFu;
    uint8_t table_reg = 0xFFu;
    uint8_t index_reg = 0xFFu;
    bool index_is32 = false;
    uint8_t elem_width = 0u;
    bool elem_signed = false;
    uint8_t base_reg = 0xFFu;

    bool has_tbl_pending_add = false;
    uint64_t tbl_pending_imm = 0ULL;
    uint8_t tbl_adrp_reg = 0xFFu;
    bool has_table_va = false;
    uint64_t table_va = 0ULL;

    bool has_base_pending_add = false;
    uint64_t base_pending_imm = 0ULL;
    uint8_t base_adrp_reg = 0xFFu;
    bool has_base_va = false;
    uint64_t base_va = 0ULL;

    bool has_bounds = false;
    uint32_t entry_count = 0u;
    bool has_default = false;
    uint64_t default_target = 0ULL;
    bool crossed_ret = false;
    uint64_t ret_pc = 0ULL;

    for (uint32_t step = 1u; step <= kMaxLookback && step <= i; ++step) {
      const uint32_t idx = i - step;
      const uint32_t iw = words[idx];
      const uint64_t ipc = base_addr + static_cast<uint64_t>(idx) * 4ULL;
      if ((iw & 0xFFFFFC1Fu) == 0xD65F0000u || iw == 0xD65F0BFFu || iw == 0xD65F0FFFu) {
        if (crossed_ret || (!has_load && !has_rel_add)) break;
        crossed_ret = true;
        ret_pc = ipc;
        continue;
      }

      if (!crossed_ret) {
        // 1. Relative target ADD: add xTgt, xBase, xOff[, lsl/sxtw]
        if (!has_load && !has_rel_add) {
          if ((iw & 0x1F200000u) == 0x0B000000u && ((iw >> 30u) & 1u) == 0u &&
              ((iw >> 22u) & 3u) == 0u && (iw & 31u) == br_reg) {
            has_rel_add = true;
            add_idx = idx;
            add_rn = static_cast<uint8_t>((iw >> 5u) & 31u);
            add_rm = static_cast<uint8_t>((iw >> 16u) & 31u);
            add_shift = (iw >> 10u) & 0x3Fu;
            add_is_ext = false;
            add_option = 0u;
            base_reg = add_rn;
            base_adrp_reg = base_reg;
            continue;
          }
          if ((iw & 0x1FE00000u) == 0x0B200000u && ((iw >> 30u) & 1u) == 0u && (iw & 31u) == br_reg) {
            has_rel_add = true;
            add_idx = idx;
            add_rn = static_cast<uint8_t>((iw >> 5u) & 31u);
            add_rm = static_cast<uint8_t>((iw >> 16u) & 31u);
            add_shift = (iw >> 10u) & 7u;
            add_is_ext = true;
            add_option = (iw >> 13u) & 7u;
            base_reg = add_rn;
            base_adrp_reg = base_reg;
            continue;
          }
        }

        // 2. Indexed table load: ldr/ldrsw/ldrh/ldrsh/ldrb/ldrsb Rt, [Rn, Rm, ...]
        if (!has_load && (iw & 0x3B200C00u) == 0x38200800u && ((iw >> 26u) & 1u) == 0u) {
          const uint32_t size_f = (iw >> 30u) & 3u;
          const uint32_t opc = (iw >> 22u) & 3u;
          if (opc != 0u && !(size_f == 3u && opc == 2u)) {
            const uint8_t rt = static_cast<uint8_t>(iw & 31u);
            const bool rt_match = (rt == br_reg) || (has_rel_add && (rt == add_rn || rt == add_rm));
            if (rt_match) {
              has_load = true;
              load_idx = idx;
              load_rt = rt;
              table_reg = static_cast<uint8_t>((iw >> 5u) & 31u);
              index_reg = static_cast<uint8_t>((iw >> 16u) & 31u);
              const uint32_t opt = (iw >> 13u) & 7u;
              if (opt == 2u || opt == 6u) index_is32 = true;
              elem_width = static_cast<uint8_t>(1u << size_f);
              elem_signed = (opc >= 2u);
              tbl_adrp_reg = table_reg;
              if (has_rel_add) {
                base_reg = (rt == add_rn) ? add_rm : add_rn;
                base_adrp_reg = base_reg;
              }
              continue;
            }
          }
        }

        // 3a. Resolve table_va via (adrp + add_imm) or adrp or adr
        bool matched_addr = false;
        if (has_load && !has_table_va && tbl_adrp_reg < 31u) {
          if (!has_tbl_pending_add && (iw & 0x1F800000u) == 0x11000000u &&
              ((iw >> 30u) & 1u) == 0u && ((iw >> 29u) & 1u) == 0u && (iw & 31u) == tbl_adrp_reg) {
            const uint32_t sh = (iw >> 22u) & 1u;
            tbl_pending_imm = static_cast<uint64_t>((iw >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
            has_tbl_pending_add = true;
            tbl_adrp_reg = static_cast<uint8_t>((iw >> 5u) & 31u);
            matched_addr = true;
          } else if ((iw & 0x9F000000u) == 0x90000000u && (iw & 31u) == tbl_adrp_reg) {
            const uint64_t immhi = static_cast<uint64_t>((iw >> 5u) & 0x7FFFFu);
            const uint64_t immlo = static_cast<uint64_t>((iw >> 29u) & 3u);
            const int64_t delta = sign_extend((immhi << 2u) | immlo, 21u) << 12u;
            table_va = (ipc & ~0xFFFULL) + static_cast<uint64_t>(delta) + (has_tbl_pending_add ? tbl_pending_imm : 0ULL);
            has_table_va = true;
            matched_addr = true;
          } else if ((iw & 0x9F000000u) == 0x10000000u && (iw & 31u) == tbl_adrp_reg) {
            const uint64_t immhi = static_cast<uint64_t>((iw >> 5u) & 0x7FFFFu);
            const uint64_t immlo = static_cast<uint64_t>((iw >> 29u) & 3u);
            const int64_t delta = sign_extend((immhi << 2u) | immlo, 21u);
            table_va = ipc + static_cast<uint64_t>(delta) + (has_tbl_pending_add ? tbl_pending_imm : 0ULL);
            has_table_va = true;
            matched_addr = true;
          }
        }

        // 3b. Resolve base_va via (adrp + add_imm) or adrp or adr
        if (has_rel_add && !has_base_va && base_adrp_reg < 31u) {
          if (has_load && has_table_va && base_reg == table_reg) {
            base_va = table_va;
            has_base_va = true;
          } else if (!has_base_pending_add && (iw & 0x1F800000u) == 0x11000000u &&
                     ((iw >> 30u) & 1u) == 0u && ((iw >> 29u) & 1u) == 0u && (iw & 31u) == base_adrp_reg) {
            const uint32_t sh = (iw >> 22u) & 1u;
            base_pending_imm = static_cast<uint64_t>((iw >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
            has_base_pending_add = true;
            base_adrp_reg = static_cast<uint8_t>((iw >> 5u) & 31u);
            matched_addr = true;
          } else if ((iw & 0x9F000000u) == 0x90000000u && (iw & 31u) == base_adrp_reg) {
            const uint64_t immhi = static_cast<uint64_t>((iw >> 5u) & 0x7FFFFu);
            const uint64_t immlo = static_cast<uint64_t>((iw >> 29u) & 3u);
            const int64_t delta = sign_extend((immhi << 2u) | immlo, 21u) << 12u;
            base_va = (ipc & ~0xFFFULL) + static_cast<uint64_t>(delta) + (has_base_pending_add ? base_pending_imm : 0ULL);
            has_base_va = true;
            matched_addr = true;
          } else if ((iw & 0x9F000000u) == 0x10000000u && (iw & 31u) == base_adrp_reg) {
            const uint64_t immhi = static_cast<uint64_t>((iw >> 5u) & 0x7FFFFu);
            const uint64_t immlo = static_cast<uint64_t>((iw >> 29u) & 3u);
            const int64_t delta = sign_extend((immhi << 2u) | immlo, 21u);
            base_va = ipc + static_cast<uint64_t>(delta) + (has_base_pending_add ? base_pending_imm : 0ULL);
            has_base_va = true;
            matched_addr = true;
          }
        }
        if (matched_addr) continue;
      }

      // 4. Bounds check:
      //    (a) cmp w/xIdx, #imm; b.hi/b.hs default (forward bounds check)
      //    (b) cmp w/xIdx, #imm; b.ls/b.lo table_block (inverted bounds check, fallthrough is default/early-ret)
      if (!has_bounds && (iw & 0xFF000010u) == 0x54000000u) {
        const uint32_t cond = iw & 0xFu;
        const bool is_hi_hs = (!crossed_ret && (cond == 0x8u || cond == 0x2u));
        const bool is_ls_lo = (cond == 0x9u || cond == 0x3u);
        if (is_hi_hs || is_ls_lo) {
          const int64_t bdelta = sign_extend((iw >> 5u) & 0x7FFFFu, 19u) * 4LL;
          const uint64_t btgt = ipc + static_cast<uint64_t>(bdelta);
          bool valid_branch = true;
          if (is_ls_lo) {
            valid_branch = (btgt > ipc && btgt <= br_pc && (!crossed_ret || btgt > ret_pc));
          }
          if (valid_branch) {
            const bool is_inclusive = (cond == 0x8u || cond == 0x9u);
            const uint64_t def_tgt = is_ls_lo ? (ipc + 4ULL) : btgt;
            for (uint32_t k = 1u; k <= kMaxCmpLookback && k <= idx; ++k) {
              const uint32_t cw = words[idx - k];
              if ((cw & 0xFFFFFC1Fu) == 0xD65F0000u) break;
              if ((cw & 0x1F800000u) == 0x11000000u && ((cw >> 29u) & 3u) == 3u && (cw & 31u) == 31u) {
                const uint8_t cmp_rn = static_cast<uint8_t>((cw >> 5u) & 31u);
                const bool cmp_is64 = ((cw >> 31u) & 1u) != 0u;
                const uint32_t sh = (cw >> 22u) & 1u;
                const uint32_t imm = ((cw >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
                bool idx_matches = (!has_load || cmp_rn == index_reg);
                if (!idx_matches && has_load && index_reg < 31u && is_hi_hs && load_idx > idx + 1u) {
                  // Match clang -O0 spilled jump-table bounds check:
                  // `cmp_rn` stored to [sp/x29, #off] before `idx` and reloaded into `index_reg`
                  // after `idx` (before `load_idx`), with full interval safety guards.
                  const uint32_t cmp_idx = idx - k;
                  int64_t reload_off = 0;
                  uint32_t reload_base = 0xFFu;
                  uint32_t reload_width = 0u;
                  uint32_t reload_idx = 0u;
                  bool found_reload = false;
                  for (uint32_t rj = idx + 1u; rj < load_idx; ++rj) {
                    const uint32_t rw = words[rj];
                    if ((rw & 31u) == index_reg) {
                      const uint32_t rrn = (rw >> 5u) & 31u;
                      if (rrn == 31u || rrn == 29u) {
                        const uint32_t rsize = (rw >> 30u) & 3u;
                        const uint32_t ropc = (rw >> 22u) & 3u;
                        const bool valid_ld =
                            (rsize == 2u && (ropc == 1u || ropc == 2u)) ||
                            (rsize == 3u && ropc == 1u);
                        if (valid_ld && (rw & 0x3B000000u) == 0x39000000u && ((rw >> 26u) & 1u) == 0u) {
                          const uint32_t sc = 1u << rsize;
                          reload_off = static_cast<int64_t>(((rw >> 10u) & 0xFFFu) * sc);
                          reload_base = rrn;
                          reload_width = sc;
                          reload_idx = rj;
                          found_reload = true;
                          break;
                        } else if (valid_ld && (rw & 0x3B200C00u) == 0x38000000u && ((rw >> 26u) & 1u) == 0u) {
                          reload_off = sign_extend((rw >> 12u) & 0x1FFu, 9u);
                          reload_base = rrn;
                          reload_width = 1u << rsize;
                          reload_idx = rj;
                          found_reload = true;
                          break;
                        }
                      }
                    }
                  }
                  if (found_reload) {
                    bool post_reload_ok = true;
                    for (uint32_t pj = reload_idx + 1u; pj < load_idx; ++pj) {
                      const uint32_t pw = words[pj];
                      if (jt_is_branch_or_call(pw) || jt_writes_reg(pw, index_reg)) {
                        post_reload_ok = false;
                        break;
                      }
                    }
                    if (post_reload_ok) {
                      const uint32_t s_lo = (idx > 12u) ? (idx - 12u) : 0u;
                      for (uint32_t sj = idx; sj > s_lo; --sj) {
                        const uint32_t store_idx = sj - 1u;
                        const uint32_t sw = words[store_idx];
                        const uint32_t srn = (sw >> 5u) & 31u;
                        if (srn != reload_base) continue;
                        if ((sw & 31u) != cmp_rn) continue;
                        const uint32_t ssize = (sw >> 30u) & 3u;
                        const uint32_t store_width = (ssize == 3u) ? 8u : ((ssize == 2u) ? 4u : 0u);
                        if (store_width != reload_width) continue;
                        if (!cmp_is64 && store_width != 4u) continue;
                        int64_t soff = 0;
                        bool is_st = false;
                        if ((sw & 0x3B000000u) == 0x39000000u && ((sw >> 26u) & 1u) == 0u && ((sw >> 22u) & 3u) == 0u) {
                          soff = static_cast<int64_t>(((sw >> 10u) & 0xFFFu) * store_width);
                          is_st = true;
                        } else if ((sw & 0x3B200C00u) == 0x38000000u && ((sw >> 26u) & 1u) == 0u && ((sw >> 22u) & 3u) == 0u) {
                          soff = sign_extend((sw >> 12u) & 0x1FFu, 9u);
                          is_st = true;
                        }
                        if (!is_st || soff != reload_off) continue;

                        bool interval_ok = true;
                        // Ensure cmp_rn was not modified between cmp_idx and store_idx
                        const uint32_t cmp_lo = (cmp_idx < store_idx) ? cmp_idx : store_idx;
                        const uint32_t cmp_hi = (cmp_idx < store_idx) ? store_idx : cmp_idx;
                        for (uint32_t cj = cmp_lo + 1u; cj < cmp_hi; ++cj) {
                          const uint32_t cw2 = words[cj];
                          if (jt_writes_reg(cw2, cmp_rn) || jt_is_branch_or_call(cw2)) {
                            interval_ok = false;
                            break;
                          }
                        }
                        // Validate full (store_idx, reload_idx) interval:
                        // (b) no reload_base write, (c) no slot overwrite, (d) no branch/call (except idx),
                        // (e) no index_reg clobber.
                        for (uint32_t mj = store_idx + 1u; interval_ok && mj < reload_idx; ++mj) {
                          const uint32_t mw = words[mj];
                          if (jt_writes_reg(mw, reload_base) ||
                              jt_may_overwrite_slot(mw, reload_base, reload_off, reload_width) ||
                              (mj != idx && jt_is_branch_or_call(mw)) ||
                              jt_writes_reg(mw, index_reg)) {
                            interval_ok = false;
                          }
                        }
                        if (interval_ok) {
                          idx_matches = true;
                          break;
                        }
                      }
                    }
                  }
                }
                if (idx_matches) {
                  const uint32_t ec = is_inclusive ? (imm + 1u) : imm;
                  if (ec >= 2u) {
                    if (ec > kMaxJumpTableCases) {
                      g_general_loss_flags |= kLossUnsupportedInsn;
                      entry_count = kMaxJumpTableCases;
                    } else {
                      entry_count = ec;
                    }
                    has_bounds = true;
                    has_default = true;
                    default_target = def_tgt;
                    if (index_reg == 0xFFu) index_reg = cmp_rn;
                    if (((cw >> 31u) & 1u) == 0u) index_is32 = true;
                    break;
                  }
                }
              }
            }
          }
        }
      }
    }

    // P6-B W5: If table_reg or base_reg is a callee-saved register (x19..x28) and still unresolved
    // after kMaxLookback, scan backward to function start (0) to resolve LICM-hoisted adrp+add / adr.
    auto resolve_callee_saved_va = [&](uint8_t target_reg, uint64_t* out_va, bool* out_found) {
      if (*out_found || target_reg < 19u || target_reg > 28u) return;
      uint8_t cur_reg = target_reg;
      bool has_pending = false;
      uint64_t pending_imm = 0ULL;
      for (uint32_t idx = (i > kMaxLookback) ? (i - kMaxLookback) : 0u; ; ) {
        const uint32_t iw = words[idx];
        const uint64_t ipc = base_addr + static_cast<uint64_t>(idx) * 4ULL;
        if (!has_pending && (iw & 0x1F800000u) == 0x11000000u &&
            ((iw >> 30u) & 1u) == 0u && ((iw >> 29u) & 1u) == 0u && (iw & 31u) == cur_reg) {
          const uint32_t sh = (iw >> 22u) & 1u;
          pending_imm = static_cast<uint64_t>((iw >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
          has_pending = true;
          cur_reg = static_cast<uint8_t>((iw >> 5u) & 31u);
        } else if ((iw & 0x9F000000u) == 0x90000000u && (iw & 31u) == cur_reg) {
          const uint64_t immhi = static_cast<uint64_t>((iw >> 5u) & 0x7FFFFu);
          const uint64_t immlo = static_cast<uint64_t>((iw >> 29u) & 3u);
          const int64_t delta = sign_extend((immhi << 2u) | immlo, 21u) << 12u;
          *out_va = (ipc & ~0xFFFULL) + static_cast<uint64_t>(delta) + (has_pending ? pending_imm : 0ULL);
          *out_found = true;
          return;
        } else if ((iw & 0x9F000000u) == 0x10000000u && (iw & 31u) == cur_reg) {
          const uint64_t immhi = static_cast<uint64_t>((iw >> 5u) & 0x7FFFFu);
          const uint64_t immlo = static_cast<uint64_t>((iw >> 29u) & 3u);
          const int64_t delta = sign_extend((immhi << 2u) | immlo, 21u);
          *out_va = ipc + static_cast<uint64_t>(delta) + (has_pending ? pending_imm : 0ULL);
          *out_found = true;
          return;
        } else if ((iw & 0xFF000000u) == 0x58000000u && (iw & 31u) == cur_reg) {
          return;
        } else if (((iw & 0xFC000000u) == 0x94000000u || (iw & 0xFFFFFC1Fu) == 0xD63F0000u) && cur_reg < 19u) {
          return;  // call clobbers caller-saved register
        } else if ((iw & 31u) == cur_reg &&
                   (iw & 0x1C000000u) != 0x14000000u &&  // not branch
                   (iw & 0x3B000000u) != 0x39000000u &&  // handled below if load/store
                   (iw & 0x3E000000u) != 0x28000000u) {  // not stp/ldp
          // Any other data-processing instruction writing cur_reg clobbers it
          if ((iw & 0x1F000000u) == 0x0B000000u || (iw & 0x1F000000u) == 0x11000000u ||
              (iw & 0x1F000000u) == 0x12000000u || (iw & 0x1F000000u) == 0x13000000u ||
              (iw & 0x7F800000u) == 0x52800000u || (iw & 0x7F800000u) == 0x72800000u ||
              (iw & 0x1F000000u) == 0x0A000000u || (iw & 0x1F000000u) == 0x1A000000u) {
            return;
          }
        }
        if (cur_reg < 19u || cur_reg > 28u) return;
        if (idx == 0u) break;
        --idx;
      }
    };
    if (has_load && !has_table_va) resolve_callee_saved_va(table_reg, &table_va, &has_table_va);
    if (has_rel_add && !has_base_va) resolve_callee_saved_va(base_reg, &base_va, &has_base_va);

    if (has_rel_add && has_load && has_table_va && !has_base_va && base_reg == table_reg) {
      base_va = table_va;
      has_base_va = true;
    }

    // Attempt to resolve case targets for Pattern A, B, or C.
    uint64_t tmp_targets[kMaxJumpTableCases];
    uint32_t resolved_n = 0u;
    bool all_ok = false;
    bool is_func_table = false;

    if (has_rel_add && has_load && has_table_va && has_base_va && elem_width > 0u) {
      // Pattern A: relative offset table (1/2/4/8 byte entries)
      const uint32_t limit = has_bounds ? entry_count : 64u;
      const bool do_sext = elem_signed || (add_is_ext && add_option >= 4u);
      all_ok = true;
      for (uint32_t c = 0u; c < limit; ++c) {
        const uint64_t byte_off = static_cast<uint64_t>(c) * static_cast<uint64_t>(elem_width);
        if (byte_off > UINT64_MAX - table_va) { all_ok = false; break; }
        const uint64_t eva = table_va + byte_off;
        if (!has_bounds && c > 0u) {
          uint32_t eidx = 0u;
          if (is_internal_target(eva, base_addr, word_count, &eidx)) {
            const uint32_t ew = words[eidx];
            if (is_label[eidx] != 0u || ew == 0xD503201Fu || ew == 0x00000000u ||
                ew == 0xD503233Fu || ew == 0xD503237Fu || (ew & 0xFFC07FFFu) == 0xA9807BFDu) {
              all_ok = (resolved_n >= 2u);
              break;
            }
          }
        }
        int64_t sval = 0;
        uint64_t uval = 0ULL;
        bool ok = false;
        if (elem_width == 4u) {
          if (do_sext) { int32_t v = 0; ok = read_rodata_s32(eva, words, word_count, base_addr, &v); sval = v; }
          else { uint32_t v = 0u; ok = read_rodata_u32(eva, words, word_count, base_addr, &v); uval = v; }
        } else if (elem_width == 2u) {
          if (do_sext) { int16_t v = 0; ok = read_rodata_s16(eva, words, word_count, base_addr, &v); sval = v; }
          else { uint16_t v = 0u; ok = read_rodata_u16(eva, words, word_count, base_addr, &v); uval = v; }
        } else if (elem_width == 1u) {
          if (do_sext) { int8_t v = 0; ok = read_rodata_s8(eva, words, word_count, base_addr, &v); sval = v; }
          else { uint8_t v = 0u; ok = read_rodata_u8(eva, words, word_count, base_addr, &v); uval = v; }
        } else if (elem_width == 8u) {
          ok = read_rodata_u64(eva, words, word_count, base_addr, &uval);
          sval = static_cast<int64_t>(uval);
        }
        if (!ok) { all_ok = false; break; }
        const uint64_t delta = do_sext
            ? static_cast<uint64_t>(static_cast<uint64_t>(sval) << add_shift)
            : (uval << add_shift);
        const uint64_t tgt = base_va + delta;
        uint32_t tidx_chk = 0u;
        if (!is_internal_target(tgt, base_addr, word_count, &tidx_chk)) {
          if (!has_bounds && resolved_n >= 2u) { all_ok = true; break; }
          all_ok = false;
          break;
        }
        if (!has_bounds && c > 0u) {
          const uint32_t tw = words[tidx_chk];
          if (tidx_chk == 0u || tw == 0xD503233Fu || tw == 0xD503237Fu || (tw & 0xFFC07FFFu) == 0xA9807BFDu) {
            all_ok = (resolved_n >= 2u);
            break;
          }
        }
        tmp_targets[resolved_n++] = tgt;
      }
    } else if (!has_rel_add && has_load && elem_width == 8u && has_table_va) {
      // Pattern B: absolute 64-bit pointer table (internal jump labels OR external function-table tail-call dispatch)
      if (has_bounds) {
        bool read_ok = true;
        bool all_internal = true;
        bool all_external_code = true;
        for (uint32_t c = 0u; c < entry_count; ++c) {
          const uint64_t byte_off = static_cast<uint64_t>(c) * 8ULL;
          if (byte_off > UINT64_MAX - table_va) { read_ok = false; break; }
          const uint64_t eva = table_va + byte_off;
          uint64_t tgt = 0ULL;
          if (!read_rodata_u64(eva, words, word_count, base_addr, &tgt)) {
            read_ok = false;
            break;
          }
          tmp_targets[c] = tgt;
          const bool is_int = is_internal_target(tgt, base_addr, word_count, nullptr);
          if (!is_int) all_internal = false;
          const bool is_ext_code = (!is_int && tgt != 0ULL && (tgt & 3ULL) == 0ULL && (tgt >> 56u) == 0ULL);
          if (!is_ext_code) all_external_code = false;
        }
        if (read_ok && (all_internal || all_external_code)) {
          all_ok = true;
          resolved_n = entry_count;
          is_func_table = !all_internal && all_external_code;
        }
      } else {
        all_ok = true;
        for (uint32_t c = 0u; c < 64u; ++c) {
          const uint64_t byte_off = static_cast<uint64_t>(c) * 8ULL;
          if (byte_off > UINT64_MAX - table_va) {
            if (resolved_n >= 2u) { all_ok = true; break; }
            all_ok = false;
            break;
          }
          const uint64_t eva = table_va + byte_off;
          if (c > 0u) {
            uint32_t eidx = 0u;
            if (is_internal_target(eva, base_addr, word_count, &eidx)) {
              const uint32_t ew = words[eidx];
              if (is_label[eidx] != 0u || ew == 0xD503201Fu || ew == 0x00000000u ||
                  ew == 0xD503233Fu || ew == 0xD503237Fu || (ew & 0xFFC07FFFu) == 0xA9807BFDu) {
                all_ok = (resolved_n >= 2u);
                break;
              }
            }
          }
          uint64_t tgt = 0ULL;
          uint32_t tidx_chk = 0u;
          if (!read_rodata_u64(eva, words, word_count, base_addr, &tgt) ||
              !is_internal_target(tgt, base_addr, word_count, &tidx_chk)) {
            if (resolved_n >= 2u) { all_ok = true; break; }
            all_ok = false;
            break;
          }
          if (c > 0u) {
            const uint32_t tw = words[tidx_chk];
            if (tidx_chk == 0u || tw == 0xD503233Fu || tw == 0xD503237Fu || (tw & 0xFFC07FFFu) == 0xA9807BFDu) {
              all_ok = (resolved_n >= 2u);
              break;
            }
          }
          tmp_targets[resolved_n++] = tgt;
        }
      }
    } else if (has_rel_add && !has_load && has_base_va && has_bounds && add_shift >= 2u && add_shift <= 6u) {
      // Pattern C: computed inline dispatch (adr + add xTgt, xBase, xIdx, lsl #shift; br xTgt)
      if (index_reg == 0xFFu) index_reg = add_rm;
      const uint64_t stride = 1ULL << add_shift;
      all_ok = true;
      for (uint32_t c = 0u; c < entry_count; ++c) {
        const uint64_t tgt = base_va + static_cast<uint64_t>(c) * stride;
        if (!is_internal_target(tgt, base_addr, word_count, nullptr)) {
          all_ok = false;
          break;
        }
        tmp_targets[resolved_n++] = tgt;
      }
    }

    if (all_ok && resolved_n >= 2u && index_reg < 31u) {
      uint64_t* tgts = work_arena.alloc<uint64_t>(resolved_n);
      if (tgts) {
        for (uint32_t c = 0u; c < resolved_n; ++c) {
          tgts[c] = tmp_targets[c];
          uint32_t tidx = 0u;
          if (is_internal_target(tgts[c], base_addr, word_count, &tidx)) {
            is_label[tidx] = 1u;
            if (tidx <= i) has_back_edge[tidx] = 1u;
          }
        }
        jt.resolved = true;
        jt.is_func_table = is_func_table;
        jt.index_reg = index_reg;
        jt.index_is32 = index_is32;
        const uint32_t cap_idx = has_load ? load_idx : (has_rel_add ? add_idx : 0xFFFFFFFFu);
        jt.load_idx = cap_idx;
        if (cap_idx < i) {
          bool clobbered = has_load ? (load_rt == index_reg) : (br_reg == index_reg);
          for (uint32_t k = cap_idx + 1u; !clobbered && k < i; ++k) {
            const uint32_t kw = words[k];
            if ((kw & 0xFC000000u) == 0x94000000u ||
                (kw & 0xFFFFFC1Fu) == 0xD63F0000u ||
                (kw & 0xFFFFF81Fu) == 0xD63F081Fu ||
                (kw & 0xFFFFF800u) == 0xD73F0800u) {
              if (index_reg < 19u) clobbered = true;
              continue;
            }
            if ((kw & 0xFC000000u) == 0x14000000u ||
                (kw & 0xFF000010u) == 0x54000000u ||
                (kw & 0x7E000000u) == 0x34000000u ||
                (kw & 0x7E000000u) == 0x36000000u ||
                (kw & 0xFFFFFC1Fu) == 0xD65F0000u ||
                (kw & 0xFFFFF000u) == 0xD5032000u) {
              continue;
            }
            if (((kw & 0x3B000000u) == 0x39000000u || (kw & 0x3B200000u) == 0x38000000u || (kw & 0x3B200C00u) == 0x38200800u) &&
                ((kw >> 22u) & 3u) == 0u) {
              continue;
            }
            if ((kw & 0x3B000000u) == 0x28000000u) {
              if (((kw >> 22u) & 1u) != 0u &&
                  ((kw & 31u) == index_reg || (((kw >> 10u) & 31u) == index_reg))) {
                clobbered = true;
              }
              continue;
            }
            if ((kw & 31u) == index_reg) clobbered = true;
          }
          jt.index_clobbered = clobbered;
        }
        jt.case_count = resolved_n;
        jt.case_targets = tgts;
        uint32_t didx = 0u;
        if (has_default && is_internal_target(default_target, base_addr, word_count, &didx)) {
          jt.has_default_target = true;
          jt.default_target = default_target;
          is_label[didx] = 1u;
          if (didx <= i) has_back_edge[didx] = 1u;
        }
      }
    } else if (!has_rel_add && !has_table_va) {
      // No jump-table pattern: treat as external indirect tail call (vtable / GOT / funcptr).
      jt.is_indirect_tail = true;
    }
  }
  return jt_count;
}

// Detect compiler-emitted stack-protector prologue/epilogue canary checks.
static void detect_stack_canary_insns(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    uint8_t* skip_insn,
    hex::Arena& work_arena) {
  if (!skip_insn || word_count == 0u) return;
  __builtin_memset(skip_insn, 0, word_count);
  if (!words || word_count < 6u) return;

  static constexpr int64_t kUnvis = SpPromoState::kUnvisited;
  int64_t* sp_off = work_arena.alloc<int64_t>(word_count);
  uint8_t* cand_skip = work_arena.alloc<uint8_t>(word_count);
  if (!sp_off || !cand_skip) return;
  for (uint32_t i = 0u; i < word_count; ++i) sp_off[i] = kUnvis;
  __builtin_memset(cand_skip, 0, word_count);
  sp_off[0] = 0LL;

  for (uint32_t iter = 0u; iter < 64u; ++iter) {
    bool ch = false;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (sp_off[i] == kUnvis) continue;
      const uint32_t w = words[i];
      const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
      int64_t next_off = sp_off[i];
      if ((w & 0x1F800000u) == 0x11000000u && ((w >> 29u) & 1u) == 0u && (w & 31u) == 31u) {
        if (((w >> 5u) & 31u) != 31u) continue;
        const bool is_sub = ((w >> 30u) & 1u) != 0u;
        const uint32_t sh = (w >> 22u) & 1u;
        const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
        next_off += is_sub ? -imm : imm;
      } else if ((w & 0x3A000000u) == 0x28000000u && (((w >> 5u) & 31u) == 31u)) {
        const uint32_t mode = (w >> 23u) & 3u;
        if (mode == 1u || mode == 3u) {
          const uint32_t opc = (w >> 30u) & 3u;
          const bool is_fp = ((w >> 26u) & 1u) != 0u;
          const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
          const uint32_t scale = is_fp ? (4u << opc) : ((opc == 2u) ? 8u : 4u);
          next_off += imm7 * static_cast<int64_t>(scale);
        }
      } else if ((w & 0x3B200000u) == 0x38000000u && (w & 0x3B200C00u) != 0x38200800u && (((w >> 5u) & 31u) == 31u)) {
        const uint32_t idx_mode = (w >> 10u) & 3u;
        if (idx_mode == 1u || idx_mode == 3u) {
          next_off += sign_extend((w >> 12u) & 0x1FFu, 9u);
        }
      }
      auto prop = [&](uint32_t tidx) {
        if (tidx < word_count && sp_off[tidx] == kUnvis) {
          sp_off[tidx] = next_off;
          ch = true;
        }
      };
      const bool is_ret = ((w & 0xFFFFFC1Fu) == 0xD65F0000u || w == 0xD65F0BFFu || w == 0xD65F0FFFu);
      const bool is_brk = ((w & 0xFFE0001Fu) == 0xD4200000u || (w & 0xFFFF0000u) == 0x00000000u);
      const bool is_b = ((w & 0xFC000000u) == 0x14000000u);
      const bool is_br = ((w & 0xFFFFFC1Fu) == 0xD61F0000u || (w & 0xFFFFF81Fu) == 0xD61F081Fu || (w & 0xFFFFF800u) == 0xD71F0800u);
      if (is_ret || is_brk || is_br) continue;
      if (is_b) {
        const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend(w & 0x03FFFFFFu, 26u) * 4LL);
        uint32_t tidx = 0u;
        if (is_internal_target(tgt, base_addr, word_count, &tidx)) prop(tidx);
        continue;
      }
      if ((w & 0x7E000000u) == 0x34000000u || (w & 0xFF000010u) == 0x54000000u) {
        const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL);
        uint32_t tidx = 0u;
        if (is_internal_target(tgt, base_addr, word_count, &tidx)) prop(tidx);
      } else if ((w & 0x7E000000u) == 0x36000000u) {
        const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend((w >> 5u) & 0x3FFFu, 14u) * 4LL);
        uint32_t tidx = 0u;
        if (is_internal_target(tgt, base_addr, word_count, &tidx)) prop(tidx);
      }
      if (i + 1u < word_count) prop(i + 1u);
    }
    if (!ch) break;
  }

  auto is_branch_or_call = [](uint32_t w) -> bool {
    return (w & 0x7C000000u) == 0x14000000u ||
           (w & 0xFE000000u) == 0xD6000000u ||
           (w & 0x7E000000u) == 0x34000000u ||
           (w & 0x7E000000u) == 0x36000000u ||
           (w & 0xFF000010u) == 0x54000000u;
  };

  static constexpr uint64_t kTlsGuardId = 0xFFFFFFFFFFFFFFFEULL;
  auto match_guard_load = [&](uint32_t idx, uint32_t* out_reg, uint64_t* out_gid, uint32_t* out_end) -> bool {
    if (idx + 1u >= word_count) return false;
    const uint32_t w0 = words[idx];
    const uint32_t w1 = words[idx + 1u];
    if ((w0 & 0xFFFFFFE0u) == 0xD53BD040u && (w1 & 0xFFFFFC00u) == 0xF9401400u) {
      const uint32_t r0 = w0 & 31u;
      const uint32_t rn1 = (w1 >> 5u) & 31u;
      const uint32_t rd1 = w1 & 31u;
      if (r0 < 31u && rn1 == r0 && rd1 < 31u) {
        *out_reg = rd1;
        *out_gid = kTlsGuardId;
        *out_end = idx + 1u;
        return true;
      }
    }
    if ((w0 & 0x9F000000u) == 0x90000000u && (w1 & 0xFFC00000u) == 0xF9400000u) {
      const uint32_t rg = w0 & 31u;
      const uint32_t rn1 = (w1 >> 5u) & 31u;
      const uint32_t rd1 = w1 & 31u;
      if (rg < 31u && rn1 == rg && rd1 < 31u) {
        const uint64_t pc0 = base_addr + static_cast<uint64_t>(idx) * 4ULL;
        const int64_t immlo = (w0 >> 29u) & 3u;
        const int64_t immhi = sign_extend((w0 >> 5u) & 0x7FFFFu, 19u);
        const int64_t page_off = ((immhi << 2u) | immlo) << 12u;
        const uint64_t page = (pc0 & ~0xFFFULL) + static_cast<uint64_t>(page_off);
        const uint64_t lo12 = static_cast<uint64_t>((w1 >> 10u) & 0xFFFu) * 8ULL;
        const uint64_t va = page + lo12;
        if (g_rodata_ptr && va >= g_rodata_va && (va - g_rodata_va) < static_cast<uint64_t>(g_rodata_len)) return false;
        *out_reg = rd1;
        *out_gid = va;
        *out_end = idx + 1u;
        return true;
      }
    }
    return false;
  };

  auto decode_64_slot_access = [&](uint32_t idx, bool* out_is_load, bool* out_is_fp_base,
                                   int64_t* out_off, uint32_t* out_rt) -> bool {
    const uint32_t w = words[idx];
    const uint32_t rn = (w >> 5u) & 31u;
    if (rn != 31u && rn != 29u) return false;
    if ((w & 0xFF800000u) == 0xF9000000u) {
      const uint32_t opc = (w >> 22u) & 3u;
      if (opc > 1u) return false;
      const int64_t disp = static_cast<int64_t>((w >> 10u) & 0xFFFu) * 8LL;
      if (rn == 31u) {
        if (sp_off[idx] == kUnvis) return false;
        *out_is_fp_base = false;
        *out_off = sp_off[idx] + disp;
      } else {
        *out_is_fp_base = true;
        *out_off = disp;
      }
      *out_is_load = (opc == 1u);
      *out_rt = w & 31u;
      return *out_rt < 31u;
    }
    if ((w & 0xFF200C00u) == 0xF8000000u) {
      const uint32_t opc = (w >> 22u) & 3u;
      if (opc > 1u) return false;
      const int64_t disp = sign_extend((w >> 12u) & 0x1FFu, 9u);
      if (rn == 31u) {
        if (sp_off[idx] == kUnvis) return false;
        *out_is_fp_base = false;
        *out_off = sp_off[idx] + disp;
      } else {
        *out_is_fp_base = true;
        *out_off = disp;
      }
      *out_is_load = (opc == 1u);
      *out_rt = w & 31u;
      return *out_rt < 31u;
    }
    return false;
  };

  uint64_t guard_id = 0ULL;
  bool slot_is_fp = false;
  int64_t slot_off = 0LL;
  uint32_t prol_store_idx = word_count;
  for (uint32_t i = 0u; i + 2u < word_count; ++i) {
    if (is_branch_or_call(words[i])) break;
    uint32_t gd_reg = 31u, gd_end = 0u;
    uint64_t gid = 0ULL;
    if (!match_guard_load(i, &gd_reg, &gid, &gd_end)) continue;
    if (gd_end + 1u < word_count && !is_branch_or_call(words[gd_end + 1u])) {
      bool is_ld = false, is_fpb = false;
      int64_t off = 0LL;
      uint32_t rt = 31u;
      if (decode_64_slot_access(gd_end + 1u, &is_ld, &is_fpb, &off, &rt) &&
          !is_ld && rt == gd_reg) {
        guard_id = gid;
        slot_is_fp = is_fpb;
        slot_off = off;
        prol_store_idx = gd_end + 1u;
        cand_skip[i] = 1u;
        cand_skip[gd_end] = 1u;
        cand_skip[prol_store_idx] = 1u;
        break;
      }
    }
  }
  if (prol_store_idx == word_count) return;

  auto verify_fail_block = [&](uint32_t start, uint32_t limit, uint32_t* out_end_incl) -> bool {
    bool seen_bl = false;
    uint32_t k = start;
    for (; k < limit; ++k) {
      const uint32_t wk = words[k];
      if ((wk & 0xFC000000u) == 0x94000000u) {
        if (seen_bl) return false;
        seen_bl = true;
        cand_skip[k] = 1u;
        const bool next_is_trap = (k + 1u < limit) &&
            (((words[k + 1u] & 0xFFE0001Fu) == 0xD4200000u) ||
             ((words[k + 1u] & 0xFFFF0000u) == 0x00000000u));
        const bool next_is_ret = (k + 1u < limit) &&
            ((words[k + 1u] & 0xFFFFFC1Fu) == 0xD65F0000u || words[k + 1u] == 0xD65F0BFFu || words[k + 1u] == 0xD65F0FFFu);
        if (next_is_trap || next_is_ret) {
          cand_skip[k + 1u] = 1u;
          *out_end_incl = k + 1u;
          return true;
        }
        *out_end_incl = k;
        return true;
      }
      const bool is_sp_stp = ((wk & 0x3A000000u) == 0x28000000u) && (((wk >> 5u) & 31u) == 31u) && (((wk >> 22u) & 1u) == 0u);
      const bool is_sp_str = (((wk & 0x3B000000u) == 0x39000000u) || ((wk & 0x3B200000u) == 0x38000000u)) &&
                             (((wk >> 5u) & 31u) == 31u) &&
                             ((((wk >> 26u) & 1u) != 0u) ? (((wk >> 22u) & 1u) == 0u) : (((wk >> 22u) & 3u) == 0u));
      const bool is_hint = ((wk & 0xFFFFF01Fu) == 0xD503201Fu);
      if (!is_sp_stp && !is_sp_str && !is_hint) return false;
      cand_skip[k] = 1u;
    }
    return false;
  };

  uint32_t check_count = 0u;
  for (uint32_t i = prol_store_idx + 1u; i < word_count; ++i) {
    if (cand_skip[i]) continue;
    bool is_ld = false, is_fpb = false;
    int64_t off = 0LL;
    uint32_t reg_slot = 31u;
    if (!decode_64_slot_access(i, &is_ld, &is_fpb, &off, &reg_slot)) continue;
    if (is_fpb != slot_is_fp || off != slot_off) continue;
    if (!is_ld) return;

    if (i + 4u >= word_count) return;
    if (is_branch_or_call(words[i + 1u])) return;
    uint32_t reg_guard = 31u, gd_end = 0u;
    uint64_t gid = 0ULL;
    if (!match_guard_load(i + 1u, &reg_guard, &gid, &gd_end) || gid != guard_id) return;
    if (gd_end + 2u >= word_count) return;

    const uint32_t cmp_idx = gd_end + 1u;
    const uint32_t wcmp = words[cmp_idx];
    const bool is_subs = ((wcmp & 0xFFE0FC00u) == 0xEB000000u);
    const bool is_eor = ((wcmp & 0xFFE0FC00u) == 0xCA000000u);
    if (!is_subs && !is_eor) return;
    const uint32_t crn = (wcmp >> 5u) & 31u;
    const uint32_t crm = (wcmp >> 16u) & 31u;
    const uint32_t crd = wcmp & 31u;
    if (!((crn == reg_slot && crm == reg_guard) || (crn == reg_guard && crm == reg_slot))) return;

    const uint32_t br_idx = cmp_idx + 1u;
    const uint32_t wbr = words[br_idx];
    uint32_t fail_target_idx = word_count;
    bool fallthrough_fail = false;
    uint32_t ok_target_idx = word_count;

    if ((wbr & 0xFF000010u) == 0x54000000u && is_subs && crd == 31u) {
      const uint32_t cond = wbr & 0xFu;
      const uint64_t pc_br = base_addr + static_cast<uint64_t>(br_idx) * 4ULL;
      const uint64_t tgt = pc_br + static_cast<uint64_t>(sign_extend((wbr >> 5u) & 0x7FFFFu, 19u) * 4LL);
      uint32_t tidx = 0u;
      if (!is_internal_target(tgt, base_addr, word_count, &tidx)) return;
      if (cond == 0x1u) fail_target_idx = tidx;
      else if (cond == 0x0u) { fallthrough_fail = true; ok_target_idx = tidx; }
      else return;
    } else if ((wbr & 0xFE000000u) == 0xB4000000u && crd < 31u && (wbr & 31u) == crd) {
      const bool is_nz = ((wbr >> 24u) & 1u) != 0u;
      const uint64_t pc_br = base_addr + static_cast<uint64_t>(br_idx) * 4ULL;
      const uint64_t tgt = pc_br + static_cast<uint64_t>(sign_extend((wbr >> 5u) & 0x7FFFFu, 19u) * 4LL);
      uint32_t tidx = 0u;
      if (!is_internal_target(tgt, base_addr, word_count, &tidx)) return;
      if (is_nz) fail_target_idx = tidx;
      else { fallthrough_fail = true; ok_target_idx = tidx; }
    } else {
      return;
    }

    cand_skip[i] = 1u;
    cand_skip[i + 1u] = 1u;
    cand_skip[gd_end] = 1u;
    cand_skip[cmp_idx] = 1u;
    cand_skip[br_idx] = 1u;

    if (fallthrough_fail) {
      if (ok_target_idx <= br_idx + 1u) return;
      uint32_t fail_end = 0u;
      if (!verify_fail_block(br_idx + 1u, ok_target_idx, &fail_end) || fail_end + 1u != ok_target_idx) return;
    } else {
      for (uint32_t b = 0u; b < word_count; ++b) {
        if (cand_skip[b]) continue;
        const uint32_t wb = words[b];
        const uint64_t bpc = base_addr + static_cast<uint64_t>(b) * 4ULL;
        uint64_t btgt = 0ULL;
        bool has_b = false;
        if ((wb & 0xFC000000u) == 0x14000000u) { btgt = bpc + static_cast<uint64_t>(sign_extend(wb & 0x03FFFFFFu, 26u) * 4LL); has_b = true; }
        else if ((wb & 0x7E000000u) == 0x34000000u || (wb & 0xFF000010u) == 0x54000000u) { btgt = bpc + static_cast<uint64_t>(sign_extend((wb >> 5u) & 0x7FFFFu, 19u) * 4LL); has_b = true; }
        else if ((wb & 0x7E000000u) == 0x36000000u) { btgt = bpc + static_cast<uint64_t>(sign_extend((wb >> 5u) & 0x3FFFu, 14u) * 4LL); has_b = true; }
        uint32_t tidx = 0u;
        if (has_b && is_internal_target(btgt, base_addr, word_count, &tidx) && tidx == fail_target_idx) return;
      }
      uint32_t fail_end = 0u;
      if (!verify_fail_block(fail_target_idx, word_count, &fail_end)) return;
    }
    ++check_count;
  }

  if (check_count > 0u) {
    hex::mem_copy(skip_insn, cand_skip, word_count);
  }
}

static void analyze_sp_promotion(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const JumpTableInfo* jts,
    uint32_t jt_count,
    uint8_t* skip_insn,
    AnalysisCtx& ctx,
    hex::Arena& work_arena,
    SpPromoState* out) {
  __builtin_memset(out, 0, sizeof(SpPromoState));
  if (!ctx.uses_sp || word_count == 0u) return;

  static constexpr int64_t kUnvisited = SpPromoState::kUnvisited;
  int64_t* sp_off = work_arena.alloc<int64_t>(word_count);
  if (!sp_off) return;
  for (uint32_t i = 0u; i < word_count; ++i) sp_off[i] = kUnvisited;
  sp_off[0] = 0LL;

  // Step 1: Forward constant SP-delta propagation across the CFG with GPR SP-copy tracking.
  static constexpr int32_t kGprUnvis = 0x7FFFFFFF;
  static constexpr int32_t kGprBad = 0x7FFFFFFE;
  int32_t* gpr_sp = (word_count <= 4096u) ? work_arena.alloc<int32_t>(word_count * 31u) : nullptr;
  uint8_t* elide_sp_restore = work_arena.alloc<uint8_t>(word_count);
  if (elide_sp_restore) __builtin_memset(elide_sp_restore, 0, word_count);
  if (gpr_sp) {
    for (uint32_t k = 0u; k < word_count * 31u; ++k) gpr_sp[k] = kGprUnvis;
    for (uint32_t r = 0u; r < 31u; ++r) gpr_sp[r] = kGprBad;
  }

  bool converged = false;
  bool has_dyn_sp_sub_to_gpr = false;
  bool sp_stays_constant = false;
  for (uint32_t iter = 0u; iter < 128u; ++iter) {
    bool changed = false;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (sp_off[i] == kUnvisited) continue;
      int32_t cur_gpr[31];
      if (gpr_sp) {
        const int32_t* row = gpr_sp + i * 31u;
        for (uint32_t r = 0u; r < 31u; ++r) cur_gpr[r] = row[r];
      }
      if (skip_insn && skip_insn[i] != 0u) {
        if (i + 1u < word_count) {
          if (sp_off[i + 1u] == kUnvisited) {
            sp_off[i + 1u] = sp_off[i];
            changed = true;
          }
          if (gpr_sp) {
            int32_t* nrow = gpr_sp + (i + 1u) * 31u;
            for (uint32_t r = 0u; r < 31u; ++r) {
              if (nrow[r] == kGprUnvis) { nrow[r] = cur_gpr[r]; changed = true; }
              else if (nrow[r] != cur_gpr[r] && nrow[r] != kGprBad) { nrow[r] = kGprBad; changed = true; }
            }
          }
        }
        continue;
      }
      const uint32_t w = words[i];
      const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
      int64_t next_off = sp_off[i];

      const bool is_bl = ((w & 0xFC000000u) == 0x94000000u);
      const bool is_blr = ((w & 0xFFFFFC1Fu) == 0xD63F0000u || (w & 0xFFFFF81Fu) == 0xD63F081Fu || (w & 0xFFFFF800u) == 0xD73F0800u);
      if (is_bl || is_blr) {
        if (gpr_sp) {
          for (uint32_t r = 0u; r < 19u; ++r) cur_gpr[r] = kGprBad;
        }
      } else if ((w & 0x1F800000u) == 0x11000000u) {
        const bool is_sub = ((w >> 30u) & 1u) != 0u;
        const bool sets_flags = ((w >> 29u) & 1u) != 0u;
        const bool is64 = ((w >> 31u) & 1u) != 0u;
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rd = w & 31u;
        const uint32_t sh = (w >> 22u) & 1u;
        const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
        if (!sets_flags && rd == 31u) {
          if (rn != 31u) {
            if (is64 && gpr_sp && cur_gpr[rn] != kGprUnvis && cur_gpr[rn] != kGprBad) {
              const int64_t restored = static_cast<int64_t>(cur_gpr[rn]) + (is_sub ? -imm : imm);
              if (!is_sub && imm == 0LL && elide_sp_restore && sp_off[i] == restored) {
                elide_sp_restore[i] = 1u;
              }
              next_off = restored;
            } else {
              out->has_dynamic_sp = true;
              goto check_alloca_split;
            }
          } else {
            next_off += is_sub ? -imm : imm;
          }
        } else if (rd < 31u && gpr_sp) {
          if (is64 && !sets_flags && rn == 31u && !is_sub) {
            const int64_t v = next_off + imm;
            cur_gpr[rd] = (v >= -16777216LL && v <= 16777216LL) ? static_cast<int32_t>(v) : kGprBad;
          } else if (is64 && !sets_flags && rn < 31u && cur_gpr[rn] != kGprUnvis && cur_gpr[rn] != kGprBad) {
            const int64_t v = static_cast<int64_t>(cur_gpr[rn]) + (is_sub ? -imm : imm);
            cur_gpr[rd] = (v >= -16777216LL && v <= 16777216LL) ? static_cast<int32_t>(v) : kGprBad;
          } else {
            cur_gpr[rd] = kGprBad;
          }
        }
      } else if ((w & 0xFF800000u) == 0xB2000000u) {
        // 64-bit ORR (immediate): Rn=31 is XZR (NEVER SP!). Only match tracked 16B-aligned GPR xN with imm < 16.
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rd = w & 31u;
        if (rd == 31u) {
          out->has_dynamic_sp = true;
          return;
        }
        if (gpr_sp) {
          uint64_t bimm = 0ULL;
          if (rn < 31u && cur_gpr[rn] != kGprUnvis && cur_gpr[rn] != kGprBad &&
              (cur_gpr[rn] & 15) == 0 &&
              decode_bitmask_imm((w >> 22u) & 1u, (w >> 10u) & 0x3Fu, (w >> 16u) & 0x3Fu, true, &bimm) &&
              bimm < 16ULL) {
            const int64_t v = static_cast<int64_t>(cur_gpr[rn]) + static_cast<int64_t>(bimm);
            cur_gpr[rd] = (v >= -16777216LL && v <= 16777216LL) ? static_cast<int32_t>(v) : kGprBad;
          } else {
            cur_gpr[rd] = kGprBad;
          }
        }
      } else if ((w & 0xFFE0FFE0u) == 0xAA0003E0u) {
        // MOV xD, xM (ORR xD, xzr, xM)
        const uint32_t rm = (w >> 16u) & 31u;
        const uint32_t rd = w & 31u;
        if (gpr_sp && rd < 31u) {
          cur_gpr[rd] = (rm < 31u) ? cur_gpr[rm] : kGprBad;
        }
      } else if ((w & 0x1F800000u) == 0x12000000u && ((w >> 29u) & 3u) != 3u && (w & 31u) == 31u) {
        out->has_dynamic_sp = true;
        return;  // logical imm writing sp
      } else if ((w & 0x1FE00000u) == 0x0B200000u && (((w >> 5u) & 31u) == 31u || (((w >> 29u) & 1u) == 0u && (w & 31u) == 31u))) {
        const bool is_sub = ((w >> 30u) & 1u) != 0u;
        const bool sets_flags = ((w >> 29u) & 1u) != 0u;
        const uint32_t rm = (w >> 16u) & 31u;
        const uint32_t option = (w >> 13u) & 7u;
        const uint32_t imm3 = (w >> 10u) & 7u;
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rd = w & 31u;
        uint64_t cval = 0ULL;
        if (!sets_flags && rn == 31u && rd == 31u && (option == 2u || option == 3u) && imm3 == 0u &&
            resolve_const_reg_before(words, i, rm, &cval, ctx.is_label) && cval <= 0x100000ULL) {
          next_off += is_sub ? -static_cast<int64_t>(cval) : static_cast<int64_t>(cval);
        } else {
          if (!sets_flags && is_sub && rn == 31u && rd < 31u) {
            has_dyn_sp_sub_to_gpr = true;
            if (gpr_sp) cur_gpr[rd] = kGprBad;
          } else if (sets_flags && is_sub && rn == 31u && rd == 31u) {
            has_dyn_sp_sub_to_gpr = true;
          } else if (frame_util::is_dynamic_sp_mutation(w)) {
            out->has_dynamic_sp = true;
            goto check_alloca_split;
          } else {
            return;  // extended reg add/sub touching sp
          }
        }
      } else if ((w & 0x3A000000u) == 0x28000000u) {
        const uint32_t mode = (w >> 23u) & 3u;
        const uint32_t rn = (w >> 5u) & 31u;
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const bool is_load = ((w >> 22u) & 1u) != 0u;
        if (rn == 31u && (mode == 1u || mode == 3u)) {
          const uint32_t opc = (w >> 30u) & 3u;
          const bool valid_pair = (opc != 3u) && (is_fp || opc != 1u || is_load);
          if (valid_pair) {
            const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
            uint32_t scale = is_fp ? (4u << opc) : ((opc == 2u) ? 8u : 4u);
            next_off += imm7 * static_cast<int64_t>(scale);
          }
        }
        if (gpr_sp) {
          if (!is_fp && is_load) {
            const uint32_t rt1 = w & 31u, rt2 = (w >> 10u) & 31u;
            if (rt1 < 31u) cur_gpr[rt1] = kGprBad;
            if (rt2 < 31u) cur_gpr[rt2] = kGprBad;
          }
          if (rn < 31u && (mode == 1u || mode == 3u)) cur_gpr[rn] = kGprBad;
        }
      } else if ((w & 0x3B200000u) == 0x38000000u && (w & 0x3B200C00u) != 0x38200800u) {
        const uint32_t idx_mode = (w >> 10u) & 3u;
        const uint32_t rn = (w >> 5u) & 31u;
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const uint32_t opc = (w >> 22u) & 3u;
        if (rn == 31u && (idx_mode == 1u || idx_mode == 3u)) {
          const uint32_t size_f = (w >> 30u) & 3u;
          const bool valid_ldst = is_fp
              ? !(size_f != 0u && (opc & 2u) != 0u)
              : (!(size_f >= 2u && opc == 3u) && !(size_f == 3u && opc == 2u));
          if (valid_ldst) {
            next_off += sign_extend((w >> 12u) & 0x1FFu, 9u);
          }
        }
        if (gpr_sp) {
          if (!is_fp && opc != 0u && (w & 31u) < 31u) cur_gpr[w & 31u] = kGprBad;
          if (rn < 31u && (idx_mode == 1u || idx_mode == 3u)) cur_gpr[rn] = kGprBad;
        }
      } else if ((w & 0xBF800000u) == 0x0D800000u && (((w >> 5u) & 31u) == 31u)) {
        return;  // LD1/ST1 single-structure post-index mutating SP
      } else if (gpr_sp) {
        const bool is_branch_or_cmp = ((w & 0x1C000000u) == 0x14000000u) ||
                                      ((w & 0x3B000000u) == 0x39000000u && ((w >> 22u) & 3u) == 0u) ||
                                      ((w & 0x3B200C00u) == 0x38200800u && ((w >> 22u) & 3u) == 0u);
        if (!is_branch_or_cmp && (w & 31u) < 31u) {
          cur_gpr[w & 31u] = kGprBad;
        }
      }
      if (next_off < -16777216LL || next_off > 16777216LL) return;

      auto prop = [&](uint32_t tgt_idx) -> bool {
        if (tgt_idx >= word_count) return true;
        if (gpr_sp) {
          int32_t* trow = gpr_sp + tgt_idx * 31u;
          for (uint32_t r = 0u; r < 31u; ++r) {
            if (trow[r] == kGprUnvis) { trow[r] = cur_gpr[r]; changed = true; }
            else if (trow[r] != cur_gpr[r] && trow[r] != kGprBad) { trow[r] = kGprBad; changed = true; }
          }
        }
        if (sp_off[tgt_idx] == kUnvisited) {
          sp_off[tgt_idx] = next_off;
          changed = true;
          return true;
        }
        return sp_off[tgt_idx] == next_off;
      };

      const bool is_ret = ((w & 0xFFFFFC1Fu) == 0xD65F0000u || w == 0xD65F0BFFu || w == 0xD65F0FFFu);
      const bool is_brk = ((w & 0xFFE0001Fu) == 0xD4200000u || (w & 0xFFFF0000u) == 0x00000000u);
      const bool is_b = ((w & 0xFC000000u) == 0x14000000u);
      const bool is_br = ((w & 0xFFFFFC1Fu) == 0xD61F0000u || (w & 0xFFFFF81Fu) == 0xD61F081Fu || (w & 0xFFFFF800u) == 0xD71F0800u);
      if (is_ret || is_brk) continue;
      if (is_b) {
        const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend(w & 0x03FFFFFFu, 26u) * 4LL);
        uint32_t tidx = 0u;
        if (is_internal_target(tgt, base_addr, word_count, &tidx) && !prop(tidx)) { out->has_dynamic_sp = true; goto check_alloca_split; }
        continue;
      }
      if (is_br) {
        for (uint32_t j = 0u; j < jt_count; ++j) {
          if (jts[j].br_idx == i && jts[j].resolved) {
            for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
              uint32_t tidx = 0u;
              if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx) && !prop(tidx)) { out->has_dynamic_sp = true; goto check_alloca_split; }
            }
            if (jts[j].has_default_target) {
              uint32_t didx = 0u;
              if (is_internal_target(jts[j].default_target, base_addr, word_count, &didx) && !prop(didx)) { out->has_dynamic_sp = true; goto check_alloca_split; }
            }
          }
        }
        continue;
      }
      if ((w & 0x7E000000u) == 0x34000000u || (w & 0xFF000010u) == 0x54000000u) {
        const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL);
        uint32_t tidx = 0u;
        if (is_internal_target(tgt, base_addr, word_count, &tidx) && !prop(tidx)) { out->has_dynamic_sp = true; goto check_alloca_split; }
      } else if ((w & 0x7E000000u) == 0x36000000u) {
        const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend((w >> 5u) & 0x3FFFu, 14u) * 4LL);
        uint32_t tidx = 0u;
        if (is_internal_target(tgt, base_addr, word_count, &tidx) && !prop(tidx)) { out->has_dynamic_sp = true; goto check_alloca_split; }
      }
      if (i + 1u < word_count && !prop(i + 1u)) { out->has_dynamic_sp = true; goto check_alloca_split; }
    }
    if (!changed) {
      converged = true;
      break;
    }
  }
  // Elide dead `MOV xR, sp` paired with a verified no-op `MOV sp, xR` restore when `xR` is unused elsewhere.
  if (converged && !out->has_dynamic_sp && !has_dyn_sp_sub_to_gpr && elide_sp_restore) {
    auto insn_touches_gpr = [](uint32_t w, uint32_t reg, bool* out_writes, bool* out_reads) {
      *out_writes = false;
      *out_reads = false;
      // BL / BLR clobbers caller-saved x0..x18 and may read x0..x7
      if ((w & 0xFC000000u) == 0x94000000u ||
          (w & 0xFFFFFC1Fu) == 0xD63F0000u || (w & 0xFFFFF81Fu) == 0xD63F081Fu || (w & 0xFFFFF800u) == 0xD73F0800u) {
        if (reg < 19u) *out_writes = true;
        if (reg < 8u || (((w & 0xFC000000u) != 0x94000000u) && ((w >> 5u) & 31u) == reg)) *out_reads = true;
        return;
      }
      // Branches / CBZ / TBZ
      if ((w & 0xFC000000u) == 0x14000000u || (w & 0xFF000010u) == 0x54000000u) return;
      if ((w & 0x7E000000u) == 0x34000000u || (w & 0x7E000000u) == 0x36000000u) {
        if ((w & 31u) == reg) *out_reads = true;
        return;
      }
      if (w == 0xD65F03C0u) {
        if (reg == 0u) *out_reads = true;
        return;
      }
      // STP/LDP
      if ((w & 0x3A000000u) == 0x28000000u) {
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const bool is_load = ((w >> 22u) & 1u) != 0u;
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rt1 = w & 31u;
        const uint32_t rt2 = (w >> 10u) & 31u;
        if (rn == reg) { *out_reads = true; if (((w >> 23u) & 3u) != 2u) *out_writes = true; }
        if (!is_fp && (rt1 == reg || rt2 == reg)) {
          if (is_load) *out_writes = true; else *out_reads = true;
        }
        return;
      }
      // LDR/STR unsigned imm / unscaled / pre-post / reg-offset
      if ((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u || (w & 0x3B200C00u) == 0x38200800u) {
        const bool is_uoff = ((w & 0x3B000000u) == 0x39000000u);
        const bool is_regoff = (!is_uoff && (w & 0x3B200C00u) == 0x38200800u);
        const uint32_t idx_mode = (!is_uoff && !is_regoff) ? ((w >> 10u) & 3u) : 0u;
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const uint32_t opc = (w >> 22u) & 3u;
        const bool is_load = is_fp ? ((opc & 1u) != 0u) : (opc != 0u);
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rt = w & 31u;
        if (rn == reg) {
          *out_reads = true;
          if (!is_uoff && !is_regoff && (idx_mode == 1u || idx_mode == 3u)) *out_writes = true;
        }
        if (is_regoff && ((w >> 16u) & 31u) == reg) *out_reads = true;
        if (!is_fp && rt == reg) {
          if (is_load) *out_writes = true; else *out_reads = true;
        }
        return;
      }
      // ADD/SUB imm
      if ((w & 0x1F800000u) == 0x11000000u) {
        if (((w >> 5u) & 31u) == reg) *out_reads = true;
        if ((w & 31u) == reg && ((w >> 29u) & 1u) == 0u) *out_writes = true;
        else if ((w & 31u) == reg && (w & 31u) < 31u) *out_writes = true;
        return;
      }
      // MOVZ/MOVN/MOVK, ADR/ADRP
      if ((w & 0x1F800000u) == 0x12800000u || (w & 0x1F000000u) == 0x10000000u) {
        if ((w & 31u) == reg) {
          *out_writes = true;
          if ((w & 0x1F800000u) == 0x12800000u && ((w >> 29u) & 3u) == 3u) *out_reads = true;
        }
        return;
      }
      // Conservative fallback: treat Rn/Rm/Ra as read, and Rd/Rt as BOTH written and read (safe for STXR/CAS/SWP/etc.)
      if (((w >> 5u) & 31u) == reg || ((w >> 16u) & 31u) == reg || ((w >> 10u) & 31u) == reg) *out_reads = true;
      if ((w & 31u) == reg) { *out_writes = true; *out_reads = true; }
    };
    for (uint32_t j = 0u; j < word_count; ++j) {
      if (elide_sp_restore[j] == 0u) continue;
      const uint32_t wj = words[j];
      if ((wj & 0xFFFFFC1Fu) != 0x9100001Fu) continue;
      const uint32_t xr = (wj >> 5u) & 31u;
      if (xr >= 31u || xr == 29u) continue;
      uint32_t save_idx = word_count;
      for (int64_t bi = static_cast<int64_t>(j) - 1LL; bi >= 0LL; --bi) {
        const uint32_t ui = static_cast<uint32_t>(bi);
        if (ctx.is_label && ctx.is_label[ui + 1u]) break;
        const uint32_t wb = words[ui];
        // Stop at any control-flow boundary (B/BL/B.cond/CBZ/TBZ/RET/BR/BLR) to stay within same basic block
        if ((wb & 0x7C000000u) == 0x14000000u || (wb & 0xFF000010u) == 0x54000000u ||
            (wb & 0x7E000000u) == 0x34000000u || (wb & 0x7E000000u) == 0x36000000u ||
            (wb & 0xFE000000u) == 0xD6000000u) break;
        if ((wb & 0xFFFFFFE0u) == 0x910003E0u && (wb & 31u) == xr) {
          if (sp_off[ui] == sp_off[j]) save_idx = ui;
          break;
        }
        if (sp_off[ui] != sp_off[j]) break;
        bool wr = false, rd = false;
        insn_touches_gpr(wb, xr, &wr, &rd);
        if (wr || rd) break;
      }
      if (save_idx >= word_count) continue;
      bool dead_after = false;
      for (uint32_t fi = j + 1u; fi < word_count; ++fi) {
        if (ctx.is_label && ctx.is_label[fi]) break;
        const uint32_t wf = words[fi];
        if ((wf & 0xFC000000u) == 0x14000000u || (wf & 0xFF000010u) == 0x54000000u ||
            (wf & 0x7E000000u) == 0x34000000u || (wf & 0x7E000000u) == 0x36000000u) break;
        if (wf == 0xD65F03C0u) {
          if (xr != 0u) dead_after = true;
          break;
        }
        bool wr = false, rd = false;
        insn_touches_gpr(wf, xr, &wr, &rd);
        if (rd) break;
        if (wr) { dead_after = true; break; }
      }
      if (dead_after) {
        elide_sp_restore[save_idx] = 1u;
      }
    }
  }
  out->elide_sp_restore = elide_sp_restore;
  if (!converged || has_dyn_sp_sub_to_gpr) {
    sp_stays_constant = converged && !out->has_dynamic_sp;
    if (!sp_stays_constant) out->has_dynamic_sp = true;
  check_alloca_split:
    // Dynamic SP split-promotion (VLA / alloca / stack-clash-protection):
    int64_t x29_off = 0LL;
    bool found_x29_init = false;
    uint32_t dyn_sub_count = 0u;
    bool dyn_bad = false;
    uint32_t init_idx = word_count;
    uint8_t* local_skip = work_arena.alloc<uint8_t>(word_count);
    if (!local_skip) return;
    __builtin_memset(local_skip, 0, word_count);

    // 1. Scan for x29 init (shrink-wrap safe: do NOT stop at first early ret/branch).
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (skip_insn && skip_insn[i] != 0u) continue;
      const uint32_t w = words[i];
      if ((w & 0xFF8003FFu) == 0x910003FDu) {  // add x29, sp, #imm (mov x29, sp)
        if (sp_off[i] == kUnvisited) { dyn_bad = true; break; }
        const uint32_t sh = (w >> 22u) & 1u;
        const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
        const int64_t cand_off = sp_off[i] + imm;
        if (!found_x29_init) {
          x29_off = cand_off;
          found_x29_init = true;
          init_idx = i;
        } else if (x29_off != cand_off) {
          dyn_bad = true;
          break;
        }
      }
    }

    // 2. Detect GCC -fstack-clash-protection probe loops (4 KiB #0x1000 & 64 KiB #0x10000) even without mov x29, sp.
    if (!dyn_bad) {
      for (uint32_t i = 0u; i + 4u < word_count && out->probe_alloca_count < SpPromoState::kMaxProbeAllocas; ++i) {
        if ((skip_insn && skip_insn[i] != 0u) || local_skip[i] != 0u) continue;
        const uint32_t w0 = words[i];
        if ((w0 & 0xFFE00000u) != 0xCB200000u) continue;
        const uint32_t rn0 = (w0 >> 5u) & 31u;
        const uint32_t x_tgt = w0 & 31u;
        const uint32_t x_hi = (w0 >> 16u) & 31u;
        if (rn0 != 31u || x_tgt >= 31u || x_hi >= 31u) continue;
        uint32_t probe_sub_idx = word_count;
        uint32_t probe_bne_idx = word_count;
        for (uint32_t k = i + 1u; k < word_count && k <= i + 14u; ++k) {
          const uint32_t wk = words[k];
          if ((wk & 0xFFC003FFu) == 0xD14003FFu) {
            const uint32_t imm12 = (wk >> 10u) & 0xFFFu;
            if (imm12 == 1u || imm12 == 16u) {
              probe_sub_idx = k;
              break;
            }
          }
        }
        if (probe_sub_idx >= word_count || probe_sub_idx + 2u >= word_count) continue;
        bool saw_probe_str = false;
        bool saw_cmp_tgt = false;
        // Check for pre-loop `cmp sp, x_tgt` as well (while-loop form in GCC O0/O1/Os)
        for (uint32_t k = i + 1u; k < probe_sub_idx; ++k) {
          if ((words[k] & 0xFFE003FFu) == 0xEB2003FFu && ((words[k] >> 16u) & 31u) == x_tgt) {
            saw_cmp_tgt = true;
          }
        }
        for (uint32_t k = probe_sub_idx + 1u; k < word_count && k <= probe_sub_idx + 6u; ++k) {
          const uint32_t wk = words[k];
          if ((wk & 0xFFC003FFu) == 0xF90003FFu || (wk & 0xFFE00FFFu) == 0xF80003FFu) {
            saw_probe_str = true;
          } else if ((wk & 0xFFE003FFu) == 0xEB2003FFu && ((wk >> 16u) & 31u) == x_tgt) {
            saw_cmp_tgt = true;
          } else if (((wk & 0xFF00001Fu) == 0x54000001u || (wk & 0xFC000000u) == 0x14000000u) && saw_cmp_tgt) {
            const int64_t delta = ((wk & 0xFC000000u) == 0x14000000u)
                ? sign_extend(wk & 0x03FFFFFFu, 26u)
                : sign_extend((wk >> 5u) & 0x7FFFFu, 19u);
            const int64_t tgt_k = static_cast<int64_t>(k) + delta;
            if (tgt_k >= static_cast<int64_t>(i + 1u) && tgt_k <= static_cast<int64_t>(probe_sub_idx)) {
              probe_bne_idx = k;
              break;
            }
          }
        }
        if (!saw_probe_str || !saw_cmp_tgt || probe_bne_idx >= word_count) continue;
        uint32_t rem_reg = 31u;
        uint32_t total_reg = 31u;
        bool has_rem = false;
        uint32_t end_skip = probe_bne_idx;
        for (uint32_t k = probe_bne_idx + 1u; k < word_count && k <= probe_bne_idx + 8u; ++k) {
          const uint32_t wk = words[k];
          // Optional `and x_rem, reg_total, #0xFFFF` (64-bit or 32-bit logical AND imm)
          if (((wk & 0xFF800000u) == 0x92000000u || (wk & 0xFF800000u) == 0x12000000u) && !has_rem) {
            const bool is64_and = ((wk >> 31u) & 1u) != 0u;
            uint64_t bimm = 0ULL;
            if (decode_bitmask_imm(is64_and ? ((wk >> 22u) & 1u) : 0u, (wk >> 10u) & 0x3Fu, (wk >> 16u) & 0x3Fu, is64_and, &bimm) &&
                (bimm == 0xFFFFULL || bimm == 0xFFFull)) {
              rem_reg = wk & 31u;
              total_reg = (wk >> 5u) & 31u;
              end_skip = k;
              continue;
            }
          }
          if ((wk & 0x7F000000u) == 0x34000000u && !has_rem) {
            rem_reg = wk & 31u;
            end_skip = k;
            continue;
          }
          if ((wk & 0xFFE003FFu) == 0xCB2003FFu) {
            const uint32_t rm = (wk >> 16u) & 31u;
            if (!has_rem && (rem_reg == 31u || rem_reg == rm)) {
              rem_reg = rm;
              has_rem = true;
              end_skip = k;
              // Skip post-remainder probe stores: `str xzr, [sp]` and optional `[and xR, total, #0xFFFF]; cmp xR, #0x400; b.lo; str xzr, [sp, #0x400]`
              uint32_t pk = k + 1u;
              while (pk < word_count && pk <= k + 8u) {
                const uint32_t pw = words[pk];
                if ((pw & 0xFFC003FFu) == 0xF90003FFu || (pw & 0xFFE00FFFu) == 0xF80003FFu) {
                  end_skip = pk;
                  ++pk;
                  continue;
                }
                if ((pw & 0xFF800000u) == 0x92000000u && pk + 3u < word_count &&
                    (words[pk + 1u] & 0xFFFFFC1Fu) == 0xF110001Fu &&
                    (words[pk + 2u] & 0xFF000010u) == 0x54000000u &&
                    (words[pk + 3u] & 0xFFC003FFu) == 0xF90003FFu) {
                  end_skip = pk + 3u;
                  pk += 4u;
                  continue;
                }
                if ((pw & 0xFFFFFC1Fu) == 0xF110001Fu && pk + 2u < word_count &&
                    (words[pk + 1u] & 0xFF000010u) == 0x54000000u &&
                    (words[pk + 2u] & 0xFFC003FFu) == 0xF90003FFu) {
                  end_skip = pk + 2u;
                  pk += 3u;
                  continue;
                }
                // Out-of-line probe block: `CMP xR, #0x400; B.{hs,hi,ge,gt} <cold>` where `<cold>` is strictly
                // `STR xzr, [sp, #imm]; B <pk + 2>`.
                if ((pw & 0xFFFFFC1Fu) == 0xF110001Fu && pk + 1u < word_count &&
                    (words[pk + 1u] & 0xFF000010u) == 0x54000000u) {
                  const uint32_t wbr = words[pk + 1u];
                  const uint32_t bcond = wbr & 0xFu;
                  if (bcond == 2u || bcond == 8u || bcond == 10u || bcond == 12u) {
                    const int64_t tgt = static_cast<int64_t>(pk + 1u) + sign_extend((wbr >> 5u) & 0x7FFFFu, 19u);
                    if (tgt >= 0LL && static_cast<uint64_t>(tgt + 1LL) < word_count) {
                      const uint32_t ti = static_cast<uint32_t>(tgt);
                      const uint32_t wt0 = words[ti];
                      const uint32_t wt1 = words[ti + 1u];
                      const bool is_probe_st = ((wt0 & 0xFFC003FFu) == 0xF90003FFu) || ((wt0 & 0xFFE00FFFu) == 0xF80003FFu);
                      if (is_probe_st && (wt1 & 0xFC000000u) == 0x14000000u) {
                        const int64_t ret_tgt = static_cast<int64_t>(ti + 1u) + sign_extend(wt1 & 0x03FFFFFFu, 26u);
                        if (ret_tgt == static_cast<int64_t>(pk + 2u)) {
                          local_skip[ti] = 1u;
                          local_skip[ti + 1u] = 1u;
                          end_skip = pk + 1u;
                          pk += 2u;
                          continue;
                        }
                      }
                    }
                  }
                }
                break;
              }
              break;
            }
          }
          if (!has_rem && ((wk & 0xFFC003FFu) == 0xF90003FFu || (wk & 0xFFE00FFFu) == 0xF80003FFu)) {
            end_skip = k;
            continue;
          }
          break;
        }
        // Prefer un-clobbered `total_reg` (full size before `& 0xFFFF`) when available; otherwise fall back to `x_hi + rem_reg`.
        if (total_reg < 31u) {
          out->probe_allocas[out->probe_alloca_count++] = SpPromoState::ProbeAlloca{i, total_reg, 31u, false};
        } else {
          if (x_tgt == x_hi) continue;
          out->probe_allocas[out->probe_alloca_count++] = SpPromoState::ProbeAlloca{i, x_hi, rem_reg, has_rem};
        }
        for (uint32_t k = i + 1u; k <= end_skip; ++k) local_skip[k] = 1u;
        ++dyn_sub_count;
      }
    }

    // Instruction-aware register read/clobber helpers for check_alloca_split (Step 2.5 + x29_clean).
    auto insn_clobbers_reg = [](uint32_t w, uint32_t reg) -> bool {
      if ((w & 0xFC000000u) == 0x94000000u ||
          (w & 0xFFFFFC1Fu) == 0xD63F0000u || (w & 0xFFFFF81Fu) == 0xD63F081Fu || (w & 0xFFFFF800u) == 0xD73F0800u) {
        return reg < 19u || reg == 30u;
      }
      if ((w & 0x1C000000u) == 0x14000000u) return false;
      if ((w & 0x3A000000u) == 0x28000000u) {
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const bool is_load = ((w >> 22u) & 1u) != 0u;
        if (((w >> 5u) & 31u) == reg && ((w >> 23u) & 3u) != 2u) return true;
        return !is_fp && is_load && ((w & 31u) == reg || ((w >> 10u) & 31u) == reg);
      }
      if ((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u || (w & 0x3B200C00u) == 0x38200800u) {
        const bool is_uoff = ((w & 0x3B000000u) == 0x39000000u);
        const bool is_regoff = (!is_uoff && (w & 0x3B200C00u) == 0x38200800u);
        const uint32_t idx_mode = (!is_uoff && !is_regoff) ? ((w >> 10u) & 3u) : 0u;
        if (!is_uoff && !is_regoff && (idx_mode == 1u || idx_mode == 3u) && ((w >> 5u) & 31u) == reg) return true;
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const uint32_t opc = (w >> 22u) & 3u;
        const bool is_load = is_fp ? ((opc & 1u) != 0u) : (opc != 0u);
        return !is_fp && is_load && (w & 31u) == reg;
      }
      if ((w & 0xFFFFF01Fu) == 0xD503201Fu) return false;  // NOP / system hints
      // Pure FP/SIMD data-processing ops (except UMOV/SMOV/FMOV/FCVT to GPR) do not write GPRs
      if ((w & 0x1E000000u) == 0x0E000000u) {
        const bool is_simd_to_gpr = ((w & 0xBFE0FC00u) == 0x0E002C00u) ||  // SMOV
                                    ((w & 0xBFE0FC00u) == 0x0E003C00u) ||  // UMOV
                                    ((w & 0x5F200000u) == 0x1E200000u);    // FP-int convert / FMOV
        return is_simd_to_gpr && (w & 31u) == reg;
      }
      if (((w & 0x1F800000u) == 0x11000000u || (w & 0x1F200000u) == 0x0B000000u || (w & 0x1FE00000u) == 0x0B200000u) &&
          (w & 31u) == 31u) return false;
      return (w & 31u) == reg;
    };
    auto insn_reads_reg = [](uint32_t w, uint32_t reg) -> bool {
      if (reg == 31u) {
        // SP reads: ADD/SUB imm, ADD/SUB ext reg, LDP/STP, LDR/STR, atomics/SIMD LD/ST on Rn=31
        if ((w & 0x1F800000u) == 0x11000000u || (w & 0x1FE00000u) == 0x0B200000u) {
          return ((w >> 5u) & 31u) == 31u;
        }
        if ((w & 0x3A000000u) == 0x28000000u ||
            (w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u || (w & 0x3B200C00u) == 0x38200800u) {
          return ((w >> 5u) & 31u) == 31u;
        }
        if (((w & 0x3F000000u) == 0x08000000u || (w & 0x3FA07C00u) == 0x08A07C00u ||
             (w & 0x3F208C00u) == 0x38200000u || (w & 0x3F20FC00u) == 0x38208000u ||
             (w & 0xBFBF0000u) == 0x0C000000u || (w & 0xBFA00000u) == 0x0C800000u ||
             (w & 0xBF9F0000u) == 0x0D000000u || (w & 0xBF800000u) == 0x0D800000u) &&
            (((w >> 5u) & 31u) == 31u)) {
          return true;
        }
        return false;
      }
      // BL / BLR: reads argument regs x0..x7 and BLR target Rn
      if ((w & 0xFC000000u) == 0x94000000u ||
          (w & 0xFFFFFC1Fu) == 0xD63F0000u || (w & 0xFFFFF81Fu) == 0xD63F081Fu || (w & 0xFFFFF800u) == 0xD73F0800u) {
        return reg < 8u || (((w & 0xFC000000u) != 0x94000000u) && ((w >> 5u) & 31u) == reg);
      }
      // B / B.cond / NOP / system hints
      if ((w & 0xFC000000u) == 0x14000000u || (w & 0xFF000010u) == 0x54000000u ||
          (w & 0xFFFFF01Fu) == 0xD503201Fu) return false;
      // CBZ / CBNZ / TBZ / TBNZ
      if ((w & 0x7E000000u) == 0x34000000u || (w & 0x7E000000u) == 0x36000000u) return (w & 31u) == reg;
      // RET / BR
      if ((w & 0xFFFFFC1Fu) == 0xD65F0000u) return reg == 0u || ((w >> 5u) & 31u) == reg;
      if ((w & 0xFFFFFC1Fu) == 0xD61F0000u) return ((w >> 5u) & 31u) == reg;
      // LDP / STP
      if ((w & 0x3A000000u) == 0x28000000u) {
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const bool is_load = ((w >> 22u) & 1u) != 0u;
        if (((w >> 5u) & 31u) == reg) return true;
        return !is_fp && !is_load && ((w & 31u) == reg || ((w >> 10u) & 31u) == reg);
      }
      // LDR / STR
      if ((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u || (w & 0x3B200C00u) == 0x38200800u) {
        const bool is_uoff = ((w & 0x3B000000u) == 0x39000000u);
        const bool is_regoff = (!is_uoff && (w & 0x3B200C00u) == 0x38200800u);
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const uint32_t opc = (w >> 22u) & 3u;
        const bool is_load = is_fp ? ((opc & 1u) != 0u) : (opc != 0u);
        if (((w >> 5u) & 31u) == reg) return true;
        if (is_regoff && ((w >> 16u) & 31u) == reg) return true;
        return !is_fp && !is_load && (w & 31u) == reg;
      }
      // ADD / SUB imm, Logical imm (AND/ORR/EOR/ANDS imm): ONLY read Rn (bits 21:10 are immediates, NOT regs!)
      if ((w & 0x1F800000u) == 0x11000000u || (w & 0x1F800000u) == 0x12000000u) return ((w >> 5u) & 31u) == reg;
      // Bitfield (SBFM/BFM/UBFM): reads Rn (plus Rd only for BFM opc==1); bits 21:10 are immr/imms!
      if ((w & 0x1F800000u) == 0x13000000u) {
        if (((w >> 5u) & 31u) == reg) return true;
        return ((w >> 29u) & 3u) == 1u && (w & 31u) == reg;
      }
      // EXTR: reads Rn and Rm
      if ((w & 0x1F800000u) == 0x13800000u) return ((w >> 5u) & 31u) == reg || ((w >> 16u) & 31u) == reg;
      // MOVZ / MOVN / MOVK, ADR / ADRP
      if ((w & 0x1F800000u) == 0x12800000u || (w & 0x1F000000u) == 0x10000000u) {
        return (w & 0x1F800000u) == 0x12800000u && ((w >> 29u) & 3u) == 3u && (w & 31u) == reg;
      }
      // ADD/SUB shifted/extended reg, Logical shifted reg, CSEL/CSINC/CSINV/CSNEG: read Rn and Rm only
      if ((w & 0x1F200000u) == 0x0B000000u || (w & 0x1FE00000u) == 0x0B200000u ||
          (w & 0x1F000000u) == 0x0A000000u || (w & 0x1FE00000u) == 0x1A800000u) {
        return ((w >> 5u) & 31u) == reg || ((w >> 16u) & 31u) == reg;
      }
      // Pure FP/SIMD data-processing ops: only DUP/INS/FMOV/SCVTF/UCVTF from GPR read Rn
      if ((w & 0x1E000000u) == 0x0E000000u) {
        const bool is_gpr_to_simd = ((w & 0xBFE0FC00u) == 0x0E000C00u) ||  // DUP vD, xN
                                    ((w & 0xFFE0FC00u) == 0x4E001C00u) ||  // INS vD, xN
                                    ((w & 0x5F200000u) == 0x1E200000u);    // FMOV / SCVTF / UCVTF
        return is_gpr_to_simd && ((w >> 5u) & 31u) == reg;
      }
      // Conservative fallback (covers MADD/MSUB, atomics/STXR, etc.)
      return ((w >> 5u) & 31u) == reg || ((w >> 16u) & 31u) == reg ||
             ((w >> 10u) & 31u) == reg || (w & 31u) == reg;
    };

    // 2.5. Detect Clang 3-instruction dynamic VLA/alloca (`MOV xBase, sp` -> `SUB[S] xD, xBase, xM` -> `MOV sp, xD`)
    //      and register-saved VLA scope SP restores (`MOV xS, sp` or `MOV xT, sp; MOV xS, xT` ... `MOV sp, xS`).
    if (!dyn_bad) {
      for (uint32_t i = 0u; i < word_count; ++i) {
        if ((skip_insn && skip_insn[i] != 0u) || local_skip[i] != 0u) continue;
        const uint32_t w = words[i];
        if ((w & 0xFFFFFC1Fu) != 0x9100001Fu) continue;  // MOV sp, xD
        const uint32_t xd = (w >> 5u) & 31u;
        if (xd >= 31u || xd == 29u) continue;
        // Case A: search backward for `SUB[S] xD, xBase, xM` (shifted or extended) then `MOV xBase, sp`
        uint32_t sub_idx = word_count;
        uint32_t xbase = 31u;
        for (int64_t bi = static_cast<int64_t>(i) - 1LL; bi >= 0LL && static_cast<uint32_t>(i - static_cast<uint32_t>(bi)) <= 16u; --bi) {
          const uint32_t ui = static_cast<uint32_t>(bi);
          if (ctx.is_label && ctx.is_label[ui + 1u]) break;
          const uint32_t ws = words[ui];
          if ((ws & 0x1C000000u) == 0x14000000u || (ws & 0xFC000000u) == 0x94000000u) break;
          const bool is_sub_shf = ((ws & 0xDF200000u) == 0xCB000000u);
          const bool is_sub_ext = ((ws & 0xDFE00000u) == 0xCB200000u);
          if ((is_sub_shf || is_sub_ext) && (ws & 31u) == xd) {
            const uint32_t rn = (ws >> 5u) & 31u;
            const uint32_t xm = (ws >> 16u) & 31u;
            const bool sets_flags = ((ws >> 29u) & 1u) != 0u;
            // If SUBS (S=1), verify NZCV is clobbered (or function returns) before any NZCV consumer.
            bool flags_ok = !sets_flags;
            if (sets_flags) {
              uint32_t fcur = ui + 1u;
              for (uint32_t step = 0u; step < 24u && fcur < word_count; ++step) {
                const uint32_t fw = words[fcur];
                if ((fw & 0xFF000010u) == 0x54000000u || (fw & 0x1FE00000u) == 0x1A800000u ||
                    (fw & 0x3FE00410u) == 0x3A400000u || (fw & 0x1FE0FC00u) == 0x1A000000u ||
                    (fw & 0x5F200C00u) == 0x1E200C00u || (fw & 0x5F200C10u) == 0x1E200400u ||
                    (fw & 0xFFFFFFE0u) == 0xD53B4200u) {
                  break;
                }
                if ((fw & 0x3F800000u) == 0x31000000u || (fw & 0x3F200000u) == 0x2B000000u ||
                    (fw & 0x3FE00000u) == 0x2B200000u || (fw & 0x7F800000u) == 0x72000000u ||
                    (fw & 0x7F200000u) == 0x6A000000u || (fw & 0xFF20FC1Fu) == 0x1E202000u ||
                    (fw & 0xFC000000u) == 0x94000000u || (fw & 0xFFFFFC1Fu) == 0xD63F0000u ||
                    (fw & 0xFFFFFC1Fu) == 0xD65F0000u) {
                  flags_ok = true;
                  break;
                }
                if ((fw & 0xFC000000u) == 0x14000000u) {
                  const int64_t ftgt = static_cast<int64_t>(fcur) + sign_extend(fw & 0x03FFFFFFu, 26u);
                  if (ftgt < 0LL || static_cast<uint64_t>(ftgt) >= word_count) break;
                  fcur = static_cast<uint32_t>(ftgt);
                  continue;
                }
                if ((fw & 0x7E000000u) == 0x34000000u || (fw & 0x7E000000u) == 0x36000000u ||
                    (fw & 0xFFFFFC1Fu) == 0xD61F0000u) {
                  break;
                }
                ++fcur;
              }
            }
            if (flags_ok && rn < 31u && xm < 31u && xm != rn) {
              sub_idx = ui;
              xbase = rn;
            }
            break;
          }
          // Reject if any instruction between sub_idx and i clobbers xD or reads/modifies sp
          if (insn_clobbers_reg(ws, xd) || insn_reads_reg(ws, 31u)) break;
        }
        if (sub_idx < word_count && xbase < 31u && out->reg_alloca_count < SpPromoState::kMaxRegAllocas) {
          uint32_t mov_idx = word_count;
          for (int64_t bi = static_cast<int64_t>(sub_idx) - 1LL; bi >= 0LL && static_cast<uint32_t>(sub_idx - static_cast<uint32_t>(bi)) <= 16u; --bi) {
            const uint32_t ui = static_cast<uint32_t>(bi);
            if (ctx.is_label && ctx.is_label[ui + 1u]) break;
            const uint32_t wm = words[ui];
            if ((wm & 0x1C000000u) == 0x14000000u || (wm & 0xFC000000u) == 0x94000000u) break;
            if ((wm & 0xFFFFFFE0u) == 0x910003E0u && (wm & 31u) == xbase) {
              mov_idx = ui;
              break;
            }
            // Reject if any instruction between mov_idx and sub_idx clobbers OR reads xBase
            if (insn_clobbers_reg(wm, xbase) || insn_reads_reg(wm, xbase)) break;
          }
          // If xBase != xD, verify xBase is dead after sub_idx (overwritten in same basic block before read, or never read in remaining function)
          bool xbase_dead = (xbase == xd);
          if (!xbase_dead && mov_idx < word_count) {
            bool read_after = false;
            bool left_bb = false;
            for (uint32_t fi = sub_idx + 1u; fi < word_count; ++fi) {
              const uint32_t wf = words[fi];
              if (ctx.is_label && ctx.is_label[fi]) left_bb = true;
              if (insn_reads_reg(wf, xbase)) { read_after = true; break; }
              if (!left_bb && insn_clobbers_reg(wf, xbase)) break;
              if ((wf & 0xFC000000u) == 0x14000000u || (wf & 0xFF000010u) == 0x54000000u ||
                  (wf & 0x7E000000u) == 0x34000000u || (wf & 0x7E000000u) == 0x36000000u ||
                  (wf & 0xFFFFFC1Fu) == 0xD61F0000u || (wf & 0xFFFFFC1Fu) == 0xD65F0000u) {
                left_bb = true;
              }
            }
            xbase_dead = !read_after;
          }
          if (mov_idx < word_count && xbase_dead) {
            out->reg_allocas[out->reg_alloca_count++] = SpPromoState::RegAlloca{sub_idx, xd};
            local_skip[mov_idx] = 1u;
            local_skip[i] = 1u;
            ++dyn_sub_count;
            continue;
          }
        }
        // Case B: register-saved VLA scope SP restore (`MOV xS, sp; ...; MOV sp, xS`
        //         or 2-insn `MOV xT, sp; MOV xS, xT; ...; MOV sp, xS` where xT is dead after).
        // Strictly require xS is never clobbered AND never read by any instruction other than `MOV sp, xS`.
        uint32_t save_idx = word_count;
        uint32_t save_idx2 = word_count;
        uint32_t save_cnt = 0u;
        bool unsafe_xs = false;
        for (uint32_t k = 0u; k < word_count; ++k) {
          if (k == i) continue;
          const uint32_t wk = words[k];
          if ((wk & 0xFFFFFFE0u) == 0x910003E0u && (wk & 31u) == xd) {
            if (k < i) { save_idx = k; ++save_cnt; } else { unsafe_xs = true; break; }
            continue;
          }
          // 2-insn GCC O0 save: `MOV xT, sp` at k-1 followed by `MOV xS, xT` (ORR xS, xzr, xT) at k
          if (k > 0u && k < i && (wk & 0xFFE0FFE0u) == 0xAA0003E0u && (wk & 31u) == xd &&
              local_skip[k - 1u] == 0u) {
            const uint32_t xt = (wk >> 16u) & 31u;
            if (xt < 31u && xt != xd && (words[k - 1u] & 0xFFFFFFE0u) == 0x910003E0u && (words[k - 1u] & 31u) == xt &&
                (!ctx.is_label || !ctx.is_label[k])) {
              // Ensure xT is overwritten immediately at k+1 without being read (and not a BL/BLR which may read x8)
              if (k + 1u < word_count && (!ctx.is_label || !ctx.is_label[k + 1u])) {
                const uint32_t wn = words[k + 1u];
                const bool next_is_call = (wn & 0xFC000000u) == 0x94000000u ||
                                          (wn & 0xFFFFFC1Fu) == 0xD63F0000u || (wn & 0xFFFFF81Fu) == 0xD63F081Fu ||
                                          (wn & 0xFFFFF800u) == 0xD73F0800u;
                if (!next_is_call && insn_clobbers_reg(wn, xt) && !insn_reads_reg(wn, xt)) {
                  save_idx = k - 1u;
                  save_idx2 = k;
                  ++save_cnt;
                  continue;
                }
              }
            }
          }
          if (insn_reads_reg(wk, xd)) { unsafe_xs = true; break; }
          if (insn_clobbers_reg(wk, xd)) {
            if (save_cnt > 0u && k < i) {
              unsafe_xs = true;
              break;
            }
            if (k > i) {
              // Allow clobbers strictly after `MOV sp, xS` only if no branch (including indirect BR) jumps back to <= i.
              for (uint32_t bi = k; bi < word_count; ++bi) {
                const uint32_t wb = words[bi];
                if ((wb & 0xFFFFFC1Fu) == 0xD61F0000u) {
                  unsafe_xs = true;
                  break;
                }
                int64_t btgt = -1LL;
                if ((wb & 0xFC000000u) == 0x14000000u) {
                  btgt = static_cast<int64_t>(bi) + sign_extend(wb & 0x03FFFFFFu, 26u);
                } else if ((wb & 0xFF000010u) == 0x54000000u || (wb & 0x7E000000u) == 0x34000000u) {
                  btgt = static_cast<int64_t>(bi) + sign_extend((wb >> 5u) & 0x7FFFFu, 19u);
                } else if ((wb & 0x7E000000u) == 0x36000000u) {
                  btgt = static_cast<int64_t>(bi) + sign_extend((wb >> 5u) & 0x3FFFu, 14u);
                }
                if (btgt >= 0LL && btgt <= static_cast<int64_t>(i)) {
                  unsafe_xs = true;
                  break;
                }
              }
              if (unsafe_xs) break;
            }
          }
        }
        if (!unsafe_xs && save_cnt == 1u && save_idx < i) {
          local_skip[save_idx] = 1u;
          if (save_idx2 < word_count) local_skip[save_idx2] = 1u;
          local_skip[i] = 1u;
        }
      }
    }

    // 3. Count remaining dynamic SP mutations and detect non-shared Clang O0 VLA SP save/restore slots.
    bool sp_read_after_dyn = false;
    bool seen_dyn_sub = false;
    if (!dyn_bad) {
      for (uint32_t i = 0u; i < word_count; ++i) {
        if ((skip_insn && skip_insn[i] != 0u) || local_skip[i] != 0u) continue;
        const uint32_t w = words[i];
        bool is_probe_emit = false;
        for (uint32_t pi = 0u; pi < out->probe_alloca_count; ++pi) {
          if (out->probe_allocas[pi].emit_idx == i) { is_probe_emit = true; break; }
        }
        for (uint32_t ri = 0u; ri < out->reg_alloca_count && !is_probe_emit; ++ri) {
          if (out->reg_allocas[ri].emit_idx == i) { is_probe_emit = true; break; }
        }
        if (is_probe_emit) { seen_dyn_sub = true; continue; }
        const bool is_ext_sub_sp = ((w & 0xFFE00000u) == 0xCB200000u) && (((w >> 5u) & 31u) == 31u);
        if (frame_util::is_dynamic_sp_mutation(w) || is_ext_sub_sp) {
          const bool is_sub = ((w >> 30u) & 1u) != 0u;
          const uint32_t rn = (w >> 5u) & 31u;
          if (!is_sub || rn != 31u) { dyn_bad = true; break; }
          ++dyn_sub_count;
          seen_dyn_sub = true;
          continue;
        }
        if (seen_dyn_sub && insn_reads_reg(w, 31u)) {
          const bool is_epil_ldp = ((w & 0x3A000000u) == 0x28000000u) && (((w >> 22u) & 1u) != 0u);
          const bool is_epil_add = ((w & 0xFF8003FFu) == 0x910003FFu);
          if (!is_epil_ldp && !is_epil_add) sp_read_after_dyn = true;
        }
        if (found_x29_init && (w & 0xFFFFFFE0u) == 0x910003E0u && (w & 31u) < 31u && (w & 31u) != 29u && i + 1u < word_count) {
          const uint32_t xs = w & 31u;
          const uint32_t wn = words[i + 1u];
          int64_t soff = 0LL;
          bool matched_st = false;
          if ((wn & 0xFFE00C00u) == 0xF8000000u && ((wn >> 5u) & 31u) == 29u && (wn & 31u) == xs) {
            soff = x29_off + sign_extend((wn >> 12u) & 0x1FFu, 9u);
            matched_st = true;
          } else if ((wn & 0xFFC00000u) == 0xF9000000u && ((wn >> 5u) & 31u) == 29u && (wn & 31u) == xs) {
            soff = x29_off + static_cast<int64_t>((wn >> 10u) & 0xFFFu) * 8LL;
            matched_st = true;
          }
          if (matched_st) {
            uint32_t other_uses = 0u;
            uint32_t restore_cnt = 0u;
            for (uint32_t k = 0u; k < word_count; ++k) {
              if (k == i + 1u) continue;
              const uint32_t wk = words[k];
              int64_t koff = 0LL;
              bool is_ld = false, is_acc = false;
              if (((wk & 0xFFE00C00u) == 0xF8400000u || (wk & 0xFFE00C00u) == 0xF8000000u) && ((wk >> 5u) & 31u) == 29u) {
                koff = x29_off + sign_extend((wk >> 12u) & 0x1FFu, 9u);
                is_ld = ((wk & 0xFFE00C00u) == 0xF8400000u);
                is_acc = true;
              } else if (((wk & 0xFFC00000u) == 0xF9400000u || (wk & 0xFFC00000u) == 0xF9000000u) && ((wk >> 5u) & 31u) == 29u) {
                koff = x29_off + static_cast<int64_t>((wk >> 10u) & 0xFFFu) * 8LL;
                is_ld = ((wk & 0xFFC00000u) == 0xF9400000u);
                is_acc = true;
              }
              if (is_acc && koff == soff) {
                if (is_ld && k + 1u < word_count &&
                    (words[k + 1u] & 0xFFFFFC1Fu) == 0x9100001Fu &&
                    ((words[k + 1u] >> 5u) & 31u) == (wk & 31u)) {
                  ++restore_cnt;
                } else {
                  ++other_uses;
                }
              }
            }
            if (other_uses == 0u && restore_cnt > 0u) {
              local_skip[i] = 1u;
              local_skip[i + 1u] = 1u;
              for (uint32_t k = 0u; k + 1u < word_count; ++k) {
                const uint32_t wk = words[k];
                int64_t koff = 0LL;
                bool is_ld = false;
                if ((wk & 0xFFE00C00u) == 0xF8400000u && ((wk >> 5u) & 31u) == 29u) {
                  koff = x29_off + sign_extend((wk >> 12u) & 0x1FFu, 9u);
                  is_ld = true;
                } else if ((wk & 0xFFC00000u) == 0xF9400000u && ((wk >> 5u) & 31u) == 29u) {
                  koff = x29_off + static_cast<int64_t>((wk >> 10u) & 0xFFFu) * 8LL;
                  is_ld = true;
                }
                if (is_ld && koff == soff &&
                    (words[k + 1u] & 0xFFFFFC1Fu) == 0x9100001Fu &&
                    ((words[k + 1u] >> 5u) & 31u) == (wk & 31u)) {
                  local_skip[k] = 1u;
                  local_skip[k + 1u] = 1u;
                }
              }
            }
          }
        }
      }
    }

    if (!dyn_bad && dyn_sub_count > 0u) {
      bool x29_clean = true;
      int64_t a_min_off = 0LL;
      auto add_a_slot = [&](int64_t canon_off, uint8_t width, bool is_fp, bool is_load) -> bool {
        if (canon_off < a_min_off) a_min_off = canon_off;
        for (uint32_t s = 0u; s < out->slot_count; ++s) {
          if (out->slots[s].canon_off == canon_off) {
            if (out->slots[s].width != width || out->slots[s].is_fp != is_fp) out->slots[s].conflicted = true;
            if (!is_load) out->slots[s].written = true;
            return true;
          }
        }
        if (out->slot_count >= kMaxSpSlots) return false;
        out->slots[out->slot_count++] = SpSlot{canon_off, 0u, width, is_fp, false, !is_load, false, false, false, 0xFFu, 0u};
        return true;
      };
      for (uint32_t i = 0u; i < word_count && x29_clean; ++i) {
        if ((skip_insn && skip_insn[i] != 0u) || local_skip[i] != 0u) continue;
        const uint32_t w = words[i];
        if (found_x29_init && (i == init_idx || (w & 0xFF8003FFu) == 0x910003FDu)) continue;
        if (found_x29_init && (w & 0xFFFFFFFFu) == 0x910003BFu) continue;
        if ((w & 0xFFFFFC1Fu) == 0x9100001Fu && ((w >> 5u) & 31u) < 31u) {
          const uint32_t src_r = (w >> 5u) & 31u;
          if (i > 0u && ((words[i - 1u] & 0xFFE00000u) == 0xCB200000u) &&
              (((words[i - 1u] >> 5u) & 31u) == 31u) && (words[i - 1u] & 31u) == src_r) {
            local_skip[i] = 1u;
            continue;
          }
        }
        if (sp_off[i] == kUnvisited && insn_reads_reg(w, 31u)) {
          const bool is_dyn = frame_util::is_dynamic_sp_mutation(w) ||
                              (((w & 0xFFE00000u) == 0xCB200000u) && (((w >> 5u) & 31u) == 31u));
          const bool is_and_sp = ((w & 0xFF8003FFu) == 0x920003FFu);
          const bool is_ldp_sp = ((w & 0x3A000000u) == 0x28000000u) && (((w >> 22u) & 1u) != 0u);
          const bool is_add_sp_imm = ((w & 0xFF8003FFu) == 0x910003FFu);
          const bool is_add_xbuf_sp = ((w & 0xFF8003E0u) == 0x910003E0u) && ((w & 31u) < 31u);
          if (!is_dyn && !is_and_sp && !is_ldp_sp && !is_add_sp_imm && !is_add_xbuf_sp) { x29_clean = false; break; }
        }
        const bool is_stp_ldp = ((w & 0x3A000000u) == 0x28000000u);
        const bool is_uoff_ldr = ((w & 0x3B400000u) == 0x39400000u) || ((w & 0x3B400000u) == 0x39000000u);
        const bool is_unsc_ldr = ((w & 0x3B200C00u) == 0x38000000u);
        if (is_stp_ldp && (((w >> 5u) & 31u) == 29u || ((w >> 5u) & 31u) == 31u)) {
          const uint32_t rn = (w >> 5u) & 31u;
          const uint32_t mode = (w >> 23u) & 3u;
          if (rn == 29u && (!found_x29_init || mode != 2u)) { x29_clean = false; break; }
          if (rn == 31u && sp_off[i] == kUnvisited) continue;
          const uint32_t opc = (w >> 30u) & 3u;
          const bool is_fp = ((w >> 26u) & 1u) != 0u;
          const bool is_load = ((w >> 22u) & 1u) != 0u;
          const uint32_t scale = is_fp ? (4u << opc) : ((opc == 2u) ? 8u : 4u);
          const uint32_t bits = scale * 8u;
          const int64_t disp = sign_extend((w >> 15u) & 0x7Fu, 7u) * static_cast<int64_t>(scale);
          const int64_t base = (rn == 29u) ? x29_off : (sp_off[i] + ((mode == 3u) ? disp : 0LL));
          const int64_t eff0 = (rn == 29u || mode == 0u || mode == 2u) ? disp : 0LL;
          const uint32_t rt1 = w & 31u, rt2 = (w >> 10u) & 31u;
          if (rn == 31u && !is_fp && bits == 64u && ((rt1 == 29u && rt2 == 30u) || (rt1 == 30u && rt2 == 29u))) continue;
          if (!add_a_slot(base + eff0, static_cast<uint8_t>(bits >> 3u), is_fp, is_load) ||
              !add_a_slot(base + eff0 + static_cast<int64_t>(scale), static_cast<uint8_t>(bits >> 3u), is_fp, is_load)) {
            x29_clean = false; break;
          }
          continue;
        }
        if ((is_uoff_ldr || is_unsc_ldr) && (((w >> 5u) & 31u) == 29u || ((w >> 5u) & 31u) == 31u)) {
          const uint32_t rn = (w >> 5u) & 31u;
          if (rn == 29u && !found_x29_init) { x29_clean = false; break; }
          if (rn == 31u && sp_off[i] == kUnvisited) { x29_clean = false; break; }
          const uint32_t size_f = (w >> 30u) & 3u;
          const bool is_fp = ((w >> 26u) & 1u) != 0u;
          const uint32_t opc = (w >> 22u) & 3u;
          const uint32_t bits = is_fp ? (8u << (size_f | ((opc & 2u) << 1u))) : (8u << size_f);
          const int64_t disp = is_uoff_ldr
              ? (static_cast<int64_t>((w >> 10u) & 0xFFFu) * static_cast<int64_t>(bits >> 3u))
              : sign_extend((w >> 12u) & 0x1FFu, 9u);
          const bool is_load = is_fp ? ((opc & 1u) != 0u) : (opc != 0u);
          const int64_t base = (rn == 29u) ? x29_off : sp_off[i];
          if (!add_a_slot(base + disp, static_cast<uint8_t>(bits >> 3u), is_fp, is_load)) {
            x29_clean = false; break;
          }
          continue;
        }
        if (found_x29_init && i > init_idx && (insn_reads_reg(w, 29u) || insn_clobbers_reg(w, 29u))) {
          x29_clean = false; break;
        }
      }
      if (x29_clean) {
        bool any_conf = false;
        for (uint32_t s = 0u; s < out->slot_count; ++s) {
          for (uint32_t t = s + 1u; t < out->slot_count; ++t) {
            const int64_t a0 = out->slots[s].canon_off;
            const int64_t a1 = a0 + static_cast<int64_t>(out->slots[s].width);
            const int64_t b0 = out->slots[t].canon_off;
            const int64_t b1 = b0 + static_cast<int64_t>(out->slots[t].width);
            if (a0 < b1 && b0 < a1) { any_conf = true; break; }
          }
          if (out->slots[s].conflicted || any_conf) { any_conf = true; break; }
        }
        if (!any_conf) {
          for (uint32_t s = 0u; s < out->slot_count; ++s) {
            out->slots[s].slot_id = static_cast<uint32_t>(out->slots[s].canon_off - a_min_off);
            if (!out->slots[s].is_fp) {
              if (out->slots[s].width == 1u) ctx.uses_uint8 = true;
              else if (out->slots[s].width == 2u) ctx.uses_uint16 = true;
              else if (out->slots[s].width == 4u) ctx.uses_uint32 = true;
            } else if (out->slots[s].width == 16u) {
              ctx.uses_uint128 = true;
            }
          }
          if (skip_insn) {
            for (uint32_t k = 0u; k < word_count; ++k) {
              if (local_skip[k] != 0u) skip_insn[k] = 1u;
            }
          }
          ctx.uses_uintptr = true;
          out->active = true;
          out->alloca_split_active = true;
          out->x29_fixed_valid = found_x29_init;
          out->sp_used_after_alloca = sp_read_after_dyn && !sp_stays_constant;
          out->omit_x29_sp_mov = found_x29_init;
          out->x29_canon_off = x29_off;
          out->min_sp_off = a_min_off;
          out->insn_sp_off = sp_off;
          return;
        }
      }
      out->slot_count = 0u;
      out->probe_alloca_count = 0u;
      out->reg_alloca_count = 0u;
    }
    return;
  }

  // Step 2: Check for SP escape and collect all fixed [sp, #imm] / [x29, #imm] accesses.
  bool has_x29_sp_mov = false;
  bool x29_fixed_cand = false;
  bool x29_fixed_broken = false;
  bool x29_has_unpromoted_use = false;
  int64_t x29_fixed_off = 0LL;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (sp_off[i] == kUnvisited || (skip_insn && skip_insn[i] != 0u)) continue;
    const uint32_t w = words[i];
    if ((w & 0xFF8003FFu) == 0x910003FDu) {
      const uint32_t sh = (w >> 22u) & 1u;
      const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
      const int64_t off = sp_off[i] + imm;
      if (!x29_fixed_cand) { x29_fixed_cand = true; x29_fixed_off = off; }
      else if (x29_fixed_off != off) { x29_fixed_broken = true; }
      continue;
    }
    if ((w & 0x3A000000u) == 0x28000000u && (((w >> 5u) & 31u) == 31u)) continue;
    if (((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u) &&
        (((w >> 5u) & 31u) == 31u) && ((w & 31u) == 29u)) continue;
    const bool is_br_or_st = ((w & 0x1C000000u) == 0x14000000u) ||
                             ((w & 0x3A000000u) == 0x28000000u && ((w >> 22u) & 1u) == 0u) ||
                             ((w & 0x3B000000u) == 0x39000000u && ((w >> 22u) & 3u) == 0u) ||
                             ((w & 0x3B200000u) == 0x38000000u && ((w >> 22u) & 3u) == 0u);
    if (!is_br_or_st && (w & 31u) == 29u) { x29_fixed_broken = true; }
  }
  const bool use_x29_fixed = x29_fixed_cand && !x29_fixed_broken;
  bool sp_escaped = false;
  bool unpromoted_sp_access = false;
  bool has_sp_escape = false;
  int64_t min_escape_off = 0LL;
  uint32_t escaped_sp_regs = 0u;
  int64_t min_off = 0LL;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (sp_off[i] != kUnvisited && sp_off[i] < min_off) min_off = sp_off[i];
  }

  // Pre-scan live-in positive [sp + off] loads (canon_off >= 0, 8-byte aligned, read before any store)
  // so AAPCS64 incoming stack arguments (a9, a10, ...) are detected even if SP later escapes.
  {
    uint32_t written_pos_mask = 0u;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (sp_off[i] == kUnvisited) continue;
      const uint32_t w = words[i];
      if ((w & 0x3A000000u) == 0x28000000u && (((w >> 5u) & 31u) == 31u)) {
        const uint32_t opc = (w >> 30u) & 3u;
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const uint32_t mode = (w >> 23u) & 3u;
        const bool is_load = ((w >> 22u) & 1u) != 0u;
        const bool valid_pair = (opc != 3u) && (is_fp || opc != 1u || (is_load && mode != 0u));
        if (!valid_pair) continue;
        const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
        const uint32_t scale = is_fp ? (4u << opc) : ((opc == 2u) ? 8u : 4u);
        const int64_t disp = imm7 * static_cast<int64_t>(scale);
        const int64_t base = sp_off[i] + ((mode == 3u) ? disp : 0LL);
        const int64_t eff0 = (mode == 0u || mode == 2u) ? disp : 0LL;
        const int64_t offs[2] = {base + eff0, base + eff0 + static_cast<int64_t>(scale)};
        const int sub_words = (scale == 16u) ? 2 : 1;
        for (int k = 0; k < 2; ++k) {
          for (int sw = 0; sw < sub_words; ++sw) {
            const int64_t o = offs[k] + static_cast<int64_t>(sw) * 8LL;
            if (o >= 0LL && (o & 7LL) == 0LL && o < static_cast<int64_t>(SpPromoState::kMaxStackArgs * 8u)) {
              const uint32_t bit = 1u << static_cast<uint32_t>(o >> 3u);
              if (!is_load) written_pos_mask |= bit;
              else if ((written_pos_mask & bit) == 0u) out->live_in_stack_arg_mask |= bit;
            }
          }
        }
      } else if (((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u) && (((w >> 5u) & 31u) == 31u)) {
        const uint32_t size_f = (w >> 30u) & 3u;
        const bool is_fp = ((w >> 26u) & 1u) != 0u;
        const uint32_t opc = (w >> 22u) & 3u;
        const bool is_uoff = ((w & 0x3B000000u) == 0x39000000u);
        if (!is_uoff && (w & 0x3B200C00u) == 0x38200800u) continue;
        const uint32_t idx_mode = is_uoff ? 0u : ((w >> 10u) & 3u);
        if (!is_fp && size_f == 3u && opc == 2u) continue;  // PRFM
        const bool valid_ldst = is_fp
            ? ((is_uoff || idx_mode != 2u) && !(size_f != 0u && (opc & 2u) != 0u))
            : ((is_uoff || idx_mode != 2u) && !(size_f >= 2u && opc == 3u));
        if (!valid_ldst) continue;
        const bool is_load = is_fp ? ((opc & 1u) != 0u) : (opc != 0u);
        const uint32_t scale = (is_fp && size_f == 0u && (opc & 2u) != 0u) ? 16u : (1u << size_f);
        const int64_t disp = is_uoff ? static_cast<int64_t>(((w >> 10u) & 0xFFFu) * scale)
                                     : sign_extend((w >> 12u) & 0x1FFu, 9u);
        const int64_t base = sp_off[i] + ((idx_mode == 3u) ? disp : 0LL);
        const int64_t eff = (idx_mode == 1u || idx_mode == 3u) ? 0LL : disp;
        const int64_t off = base + eff;
        const int sub_words = (scale == 16u) ? 2 : 1;
        for (int sw = 0; sw < sub_words; ++sw) {
          const int64_t o = off + static_cast<int64_t>(sw) * 8LL;
          if (o >= 0LL && (o & 7LL) == 0LL && o < static_cast<int64_t>(SpPromoState::kMaxStackArgs * 8u)) {
            const uint32_t bit = 1u << static_cast<uint32_t>(o >> 3u);
            if (!is_load) written_pos_mask |= bit;
            else if ((written_pos_mask & bit) == 0u) out->live_in_stack_arg_mask |= bit;
          }
        }
      }
    }
    if (out->live_in_stack_arg_mask != 0u) {
      for (uint32_t s = 0u; s < SpPromoState::kMaxStackArgs; ++s) {
        if ((out->live_in_stack_arg_mask & (1u << s)) != 0u) out->stack_arg_count = s + 1u;
      }
    }
  }

  struct SpUnpromotedRange {
    int64_t off;
    uint8_t width;
  };
  const uint32_t max_unpromoted = word_count * 2u;
  SpUnpromotedRange* unpromoted_ranges = work_arena.alloc<SpUnpromotedRange>(max_unpromoted);
  if (!unpromoted_ranges) return;
  uint32_t unpromoted_count = 0u;
  auto record_unpromoted = [&](int64_t canon_off, uint8_t width) -> bool {
    unpromoted_sp_access = true;
    if (canon_off < min_off) min_off = canon_off;
    if (unpromoted_count >= max_unpromoted) return false;
    unpromoted_ranges[unpromoted_count++] = SpUnpromotedRange{canon_off, width};
    return true;
  };

  auto is_callee_saved_reg = [&](uint32_t reg, bool is_fp) -> bool {
    if (is_fp) return reg >= 8u && reg <= 15u;
    if (ctx.is_swift_abi && (reg == 20u || reg == 21u || reg == 22u)) return false;
    return reg >= 19u && reg <= 30u;
  };
  uint32_t prologue_end = 0u;
  while (prologue_end < word_count) {
    if (skip_insn && skip_insn[prologue_end] != 0u) { ++prologue_end; continue; }
    const uint32_t pw = words[prologue_end];
    const bool is_sp_addsub = ((pw & 0x1F800000u) == 0x11000000u) && (((pw >> 29u) & 1u) == 0u) &&
                              ((((pw >> 5u) & 31u) == 31u && (pw & 31u) == 31u) ||
                               (((pw >> 5u) & 31u) == 31u && (pw & 31u) == 29u && ((pw >> 30u) & 1u) == 0u));
    const bool is_sp_stp = ((pw & 0x3A000000u) == 0x28000000u) && (((pw >> 5u) & 31u) == 31u) && (((pw >> 22u) & 1u) == 0u);
    const bool is_sp_str = (((pw & 0x3B000000u) == 0x39000000u) || ((pw & 0x3B200000u) == 0x38000000u)) &&
                           (((pw >> 5u) & 31u) == 31u) &&
                           ((((pw >> 26u) & 1u) != 0u) ? (((pw >> 22u) & 1u) == 0u) : (((pw >> 22u) & 3u) == 0u));
    const bool is_hint_nop = ((pw & 0xFFFFF01Fu) == 0xD503201Fu);
    if (!is_sp_addsub && !is_sp_stp && !is_sp_str && !is_hint_nop) break;
    ++prologue_end;
  }
  auto is_epilogue_reload = [&](uint32_t insn_idx) -> bool {
    const uint32_t limit = (insn_idx + 24u < word_count) ? (insn_idx + 24u) : word_count;
    for (uint32_t k = insn_idx + 1u; k < limit; ++k) {
      if (skip_insn && skip_insn[k] != 0u) continue;
      const uint32_t kw = words[k];
      const bool is_ret = ((kw & 0xFFFFFC1Fu) == 0xD65F0000u || kw == 0xD65F0BFFu || kw == 0xD65F0FFFu);
      if (is_ret) return true;
      const bool is_b = ((kw & 0xFC000000u) == 0x14000000u);
      if (is_b) {
        const uint64_t kpc = base_addr + static_cast<uint64_t>(k) * 4ULL;
        const uint64_t tgt = kpc + static_cast<uint64_t>(sign_extend(kw & 0x03FFFFFFu, 26u) * 4LL);
        uint32_t tidx = 0u;
        return !is_internal_target(tgt, base_addr, word_count, &tidx);
      }
      const bool is_sp_pop = ((kw & 0x1F800000u) == 0x11000000u) && (((kw >> 29u) & 1u) == 0u) &&
                             (((kw >> 5u) & 31u) == 31u) && ((kw & 31u) == 31u);
      const bool is_sp_ldp = ((kw & 0x3A000000u) == 0x28000000u) && (((kw >> 5u) & 31u) == 31u) && (((kw >> 22u) & 1u) != 0u);
      const bool is_sp_ldr = (((kw & 0x3B000000u) == 0x39000000u) || ((kw & 0x3B200000u) == 0x38000000u)) &&
                             (((kw >> 5u) & 31u) == 31u) &&
                             ((((kw >> 26u) & 1u) != 0u) ? (((kw >> 22u) & 1u) != 0u) : (((kw >> 22u) & 3u) != 0u));
      const bool is_hint_nop = ((kw & 0xFFFFF01Fu) == 0xD503201Fu);
      if (!is_sp_pop && !is_sp_ldp && !is_sp_ldr && !is_hint_nop) return false;
    }
    return false;
  };

  auto record_slot = [&](int64_t canon_off, uint8_t width, bool is_fp, bool is_load, uint32_t rt_reg, uint32_t insn_idx) -> bool {
    if (canon_off < min_off) min_off = canon_off;
    if (is_fp && width == 16u && canon_off >= 0LL) {
      return record_unpromoted(canon_off, width);
    }
    const bool eligible_arg = (canon_off >= 0LL && (canon_off & 7LL) == 0LL &&
                               canon_off < static_cast<int64_t>(SpPromoState::kMaxStackArgs * 8u));
    auto update_spill = [&](SpSlot& sl) {
      if (sl.spill_bad) return;
      if (canon_off >= 0LL || width != 8u || !is_callee_saved_reg(rt_reg, is_fp)) {
        sl.spill_bad = true;
        return;
      }
      if (sl.spill_reg != 0xFFu && sl.spill_reg != static_cast<uint8_t>(rt_reg)) {
        sl.spill_bad = true;
        return;
      }
      if (!is_load) {
        if (insn_idx >= prologue_end || sl.spill_store_count >= 1u) {
          sl.spill_bad = true;
          return;
        }
        sl.spill_reg = static_cast<uint8_t>(rt_reg);
        sl.spill_store_count = static_cast<uint8_t>(sl.spill_store_count + 1u);
      } else {
        if (!is_epilogue_reload(insn_idx)) {
          sl.spill_bad = true;
          return;
        }
        sl.spill_reg = static_cast<uint8_t>(rt_reg);
      }
    };
    for (uint32_t s = 0u; s < out->slot_count; ++s) {
      if (out->slots[s].canon_off == canon_off) {
        if (out->slots[s].width != width || out->slots[s].is_fp != is_fp) {
          out->slots[s].conflicted = true;
        }
        if (!is_load) out->slots[s].written = true;
        else if (eligible_arg && !out->slots[s].written) out->slots[s].live_in_arg = true;
        update_spill(out->slots[s]);
        return true;
      }
    }
    if (out->slot_count < kMaxSpSlots) {
      const bool live_arg = is_load && eligible_arg;
      SpSlot& sl = out->slots[out->slot_count++];
      sl = SpSlot{canon_off, 0u, width, is_fp, false, !is_load, live_arg, false, false, 0xFFu, 0u};
      update_spill(sl);
      return true;
    }
    return record_unpromoted(canon_off, width);
  };

  for (uint32_t i = 0u; i < word_count; ++i) {
    if (skip_insn && skip_insn[i] != 0u) continue;
    const uint32_t w = words[i];
    if (sp_off[i] == kUnvisited) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const bool addsub_sp = ((w & 0x1F800000u) == 0x11000000u) &&
                             (rn == 31u || (((w >> 29u) & 1u) == 0u && rd == 31u));
      const bool logimm_sp = ((w & 0x1F800000u) == 0x12000000u) &&
                             (((w >> 29u) & 3u) != 3u) && (rd == 31u);
      const bool extreg_sp = ((w & 0x1FE00000u) == 0x0B200000u) &&
                             (rn == 31u || (((w >> 29u) & 1u) == 0u && rd == 31u));
      const bool ldstp_sp = ((w & 0x3A000000u) == 0x28000000u) && (rn == 31u);
      const bool ldst_sp = (((w & 0x3B000000u) == 0x39000000u) ||
                            ((w & 0x3B200000u) == 0x38000000u) ||
                            ((w & 0x3B200C00u) == 0x38200800u)) && (rn == 31u);
      const bool atom_simd_sp = (((w & 0x3F000000u) == 0x08000000u) ||
                                 ((w & 0x3FA07C00u) == 0x08A07C00u) ||
                                 ((w & 0x3F208C00u) == 0x38200000u) ||
                                 ((w & 0x3F20FC00u) == 0x38208000u) ||
                                 ((w & 0xBFBF0000u) == 0x0C000000u) ||
                                 ((w & 0xBFA00000u) == 0x0C800000u) ||
                                 ((w & 0xBF9F0000u) == 0x0D000000u) ||
                                 ((w & 0xBF800000u) == 0x0D800000u)) && (rn == 31u);
      if (addsub_sp || logimm_sp || extreg_sp || ldstp_sp || ldst_sp || atom_simd_sp) {
        return;
      }
      continue;
    }
    // ADD / SUB imm touching SP
    if ((w & 0x1F800000u) == 0x11000000u) {
      const bool is_sub = ((w >> 30u) & 1u) != 0u;
      const bool sets_flags = ((w >> 29u) & 1u) != 0u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rn == 31u) {
        if (!sets_flags && rd == 31u) continue;  // constant sp adjust
        if (!sets_flags && !is_sub && rd == 29u) {
          has_x29_sp_mov = true;
          continue;
        }
        if (!sets_flags && !is_sub && rd < 31u) {
          if (elide_sp_restore && elide_sp_restore[i] != 0u) continue;
          // Record escape anchor (ADD xD, sp, #imm) instead of bailing entire frame;
          // slots strictly below min_escape_off remain eligible for partial SP promotion.
          const uint32_t sh = (w >> 22u) & 1u;
          const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
          const int64_t esc_off = sp_off[i] + imm;
          if (!has_sp_escape || esc_off < min_escape_off) min_escape_off = esc_off;
          has_sp_escape = true;
          escaped_sp_regs |= (1u << rd);
          unpromoted_sp_access = true;
          continue;
        }
        sp_escaped = true; unpromoted_sp_access = true; continue;  // sp address escapes; keep scanning for callee-saved spills
      }
      if (use_x29_fixed && rn == 29u && !sets_flags && !is_sub && rd < 31u) {
        const uint32_t sh = (w >> 22u) & 1u;
        const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
        const int64_t esc_off = x29_fixed_off + imm;
        if (!has_sp_escape || esc_off < min_escape_off) min_escape_off = esc_off;
        has_sp_escape = true;
        escaped_sp_regs |= (1u << rd);
        unpromoted_sp_access = true;
        x29_has_unpromoted_use = true;
        continue;
      }
      continue;
    }
    // LDP / STP
    if ((w & 0x3A000000u) == 0x28000000u) {
      const uint32_t rn = (w >> 5u) & 31u;
      if (rn != 31u && !(use_x29_fixed && rn == 29u && ((w >> 23u) & 3u) == 2u)) continue;
      const uint32_t opc = (w >> 30u) & 3u;
      const bool is_fp = ((w >> 26u) & 1u) != 0u;
      const uint32_t mode = (w >> 23u) & 3u;
      const bool is_load = ((w >> 22u) & 1u) != 0u;
      const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
      uint32_t scale = 4u, bits = 32u;
      bool valid = true;
      if (is_fp) {
        if (opc == 0u) { scale = 4u; bits = 32u; }
        else if (opc == 1u) { scale = 8u; bits = 64u; }
        else if (opc == 2u) { scale = 16u; bits = 128u; }
        else valid = false;
      } else {
        if (opc == 2u) { scale = 8u; bits = 64u; }
        else if (opc == 0u) { scale = 4u; bits = 32u; }
        else if (opc == 1u && is_load && mode != 0u) { scale = 4u; bits = 32u; }
        else valid = false;
      }
      const uint32_t rt = w & 31u;
      const uint32_t rt2 = (w >> 10u) & 31u;
      if (!valid || (bits > 64u && !(is_fp && bits == 128u))) {
        unpromoted_sp_access = true;
        continue;
      }
      const int64_t disp = imm7 * static_cast<int64_t>(scale);
      const int64_t base = (rn == 29u) ? x29_fixed_off : (sp_off[i] + ((mode == 3u) ? disp : 0LL));
      const int64_t eff0 = (mode == 0u || mode == 2u) ? disp : 0LL;
      const int64_t eff1 = eff0 + static_cast<int64_t>(scale);
      const bool is_q128 = (is_fp && bits == 128u);
      const bool raw_q_sub_pair = (is_fp && bits <= 64u &&
          (((ctx.q_used & (1u << rt)) != 0u) || ((ctx.q_used & (1u << rt2)) != 0u)));
      if ((bits > 64u && !is_q128) || raw_q_sub_pair) {
        if (!record_unpromoted(base + eff0, static_cast<uint8_t>(bits >> 3u))) return;
        if (!record_unpromoted(base + eff1, static_cast<uint8_t>(bits >> 3u))) return;
        continue;
      }
      if (!record_slot(base + eff0, static_cast<uint8_t>(bits >> 3u), is_fp, is_load, rt, i)) return;
      if (!record_slot(base + eff1, static_cast<uint8_t>(bits >> 3u), is_fp, is_load, rt2, i)) return;
      continue;
    }
    // LDR / STR
    if ((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u || (w & 0x3B200C00u) == 0x38200800u) {
      const uint32_t rn = (w >> 5u) & 31u;
      const bool is_uoff_or_unsc = ((w & 0x3B000000u) == 0x39000000u) ||
                                   (((w & 0x3B200C00u) != 0x38200800u) && (((w >> 10u) & 3u) == 0u));
      if (rn != 31u && !(use_x29_fixed && rn == 29u && is_uoff_or_unsc)) continue;
      const uint32_t size_f = (w >> 30u) & 3u;
      const bool is_fp = ((w >> 26u) & 1u) != 0u;
      const uint32_t opc = (w >> 22u) & 3u;
      const uint32_t rt = w & 31u;
      const bool is_uoff = ((w & 0x3B000000u) == 0x39000000u);
      const bool is_regoff = (!is_uoff && (w & 0x3B200C00u) == 0x38200800u);
      const uint32_t idx_mode = (!is_uoff && !is_regoff) ? ((w >> 10u) & 3u) : 0u;
      if (is_regoff && ((w >> 14u) & 1u) == 0u) { unpromoted_sp_access = true; continue; }
      if (!is_fp && size_f >= 2u && opc == 3u) { unpromoted_sp_access = true; continue; }
      if (!is_fp && size_f == 3u && opc == 2u) {
        if (is_uoff || is_regoff || idx_mode == 0u) continue;  // valid PRFM / PRFUM
        unpromoted_sp_access = true;
        continue;
      }
      if (is_regoff) { sp_escaped = true; unpromoted_sp_access = true; continue; }
      uint32_t bits = 64u, scale = 8u;
      bool fp_unpromotable = false;
      if (is_fp) {
        if ((!is_uoff && idx_mode == 2u) || (size_f != 0u && (opc & 2u) != 0u)) {
          unpromoted_sp_access = true;
          continue;
        }
        if (size_f == 0u && (opc & 2u) != 0u) {
          bits = 128u;
          scale = 16u;
          fp_unpromotable = false;
        } else if (size_f == 0u || size_f == 1u) {
          bits = 8u << size_f;
          scale = 1u << size_f;
          fp_unpromotable = true;
        } else {
          bits = (size_f == 2u) ? 32u : 64u;
          scale = (size_f == 2u) ? 4u : 8u;
          fp_unpromotable = ((ctx.q_used & (1u << rt)) != 0u);
        }
      } else {
        bits = 8u << size_f;
        scale = 1u << size_f;
      }
      const int64_t disp = is_uoff
          ? static_cast<int64_t>(((w >> 10u) & 0xFFFu) * scale)
          : sign_extend((w >> 12u) & 0x1FFu, 9u);
      const int64_t base = (rn == 29u) ? x29_fixed_off : (sp_off[i] + ((idx_mode == 3u) ? disp : 0LL));
      const int64_t eff = (idx_mode == 1u || idx_mode == 3u) ? 0LL : disp;
      if (fp_unpromotable) {
        if (!record_unpromoted(base + eff, static_cast<uint8_t>(bits >> 3u))) return;
        continue;
      }
      const bool is_load = is_fp ? ((opc & 1u) != 0u) : (opc != 0u);
      if (!record_slot(base + eff, static_cast<uint8_t>(bits >> 3u), is_fp, is_load, rt, i)) return;
      continue;
    }
    // Atomics or SIMD LD/ST touching SP -> SP escapes
    if (((w & 0x3F000000u) == 0x08000000u || (w & 0x3FA07C00u) == 0x08A07C00u ||
         (w & 0x3F208C00u) == 0x38200000u || (w & 0x3F20FC00u) == 0x38208000u ||
         (w & 0xBFBF0000u) == 0x0C000000u || (w & 0xBFA00000u) == 0x0C800000u ||
         (w & 0xBF9F0000u) == 0x0D000000u || (w & 0xBF800000u) == 0x0D800000u) && (((w >> 5u) & 31u) == 31u)) {
      sp_escaped = true;
      unpromoted_sp_access = true;
      continue;
    }
  }

  // If SP escaped via ADD xD, sp, #imm, conservatively bail partial promotion if any escaped reg
  // (or 1-hop copy) is used with SUB, negative-displacement load/store, or register-offset load/store
  // that could alias stack slots below min_escape_off.
  if (has_sp_escape && escaped_sp_regs != 0u) {
    // 1-pass propagation for simple reg copies (MOV xD, xS / ADD xD, xS, #imm)
    for (uint32_t i = 0u; i < word_count; ++i) {
      const uint32_t w = words[i];
      // ORR xD, xzr, xM (MOV xD, xM)
      if ((w & 0xFFE0FFE0u) == 0xAA0003E0u) {
        const uint32_t rm = (w >> 16u) & 31u;
        const uint32_t rd = w & 31u;
        if (rm < 31u && rd < 31u && (escaped_sp_regs & (1u << rm)) != 0u) {
          escaped_sp_regs |= (1u << rd);
        }
      } else if ((w & 0xFF800000u) == 0x91000000u) {
        // ADD xD, xN, #imm (64-bit, non-flag)
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rd = w & 31u;
        if (rn < 31u && rd < 31u && (escaped_sp_regs & (1u << rn)) != 0u) {
          escaped_sp_regs |= (1u << rd);
        }
      }
    }
    for (uint32_t i = 0u; i < word_count; ++i) {
      const uint32_t w = words[i];
      // SUB / SUBS imm, shifted reg, extended reg with rn in escaped_sp_regs
      const bool is_sub_imm = ((w & 0x5F800000u) == 0x51000000u);
      const bool is_sub_sreg = ((w & 0x5F200000u) == 0x4B000000u);
      const bool is_sub_ereg = ((w & 0x5FE00000u) == 0x4B200000u);
      if (is_sub_imm || is_sub_sreg || is_sub_ereg) {
        const uint32_t rn = (w >> 5u) & 31u;
        if (rn < 31u && (escaped_sp_regs & (1u << rn)) != 0u) return;
      }
      // LDP / STP with negative imm7 on rn in escaped_sp_regs
      if ((w & 0x3A000000u) == 0x28000000u) {
        const uint32_t rn = (w >> 5u) & 31u;
        if (rn < 31u && (escaped_sp_regs & (1u << rn)) != 0u) {
          const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
          if (imm7 < 0LL) return;
        }
      }
      // LDR / STR unscaled/pre/post with negative imm9, or register-offset (possibly signed) on rn in escaped_sp_regs
      if ((w & 0x3B200C00u) == 0x38200800u) {
        const uint32_t rn = (w >> 5u) & 31u;
        if (rn < 31u && (escaped_sp_regs & (1u << rn)) != 0u) return;
      } else if ((w & 0x3B200000u) == 0x38000000u) {
        const uint32_t rn = (w >> 5u) & 31u;
        if (rn < 31u && (escaped_sp_regs & (1u << rn)) != 0u) {
          const int64_t imm9 = sign_extend((w >> 12u) & 0x1FFu, 9u);
          if (imm9 < 0LL) return;
        }
      }
    }
  }

  // If mov x29, sp was present, check whether x29 is ever read outside prologue stp/ldp on sp.
  if (has_x29_sp_mov) {
    bool x29_read_non_save = false;
    AnalysisCtx* tmp_ctx = work_arena.alloc<AnalysisCtx>(1u);
    if (!tmp_ctx) return;
    for (uint32_t i = 0u; i < word_count; ++i) {
      const uint32_t w = words[i];
      // Allow prologue/epilogue stp/ldp and single str/ldr x29 on sp
      if ((w & 0x3A000000u) == 0x28000000u && (((w >> 5u) & 31u) == 31u)) continue;
      if (((w & 0x3B000000u) == 0x39000000u || (w & 0x3B200000u) == 0x38000000u) &&
          (((w >> 5u) & 31u) == 31u) && ((w & 31u) == 29u)) continue;
      if ((w & 0x1F800000u) == 0x11000000u && ((w >> 5u) & 31u) == 31u && (w & 31u) == 29u &&
          ((w >> 30u) & 1u) == 0u && ((w >> 29u) & 1u) == 0u) continue;
      __builtin_memset(tmp_ctx, 0, offsetof(AnalysisCtx, globals));
      tmp_ctx->global_count = 0u;
      tmp_ctx->callee_count = 0u;
      CmpState tcmp{};
      process_insn(w, base_addr + static_cast<uint64_t>(i) * 4ULL, base_addr, word_count, *tmp_ctx, tcmp, false, nullptr);
      if ((tmp_ctx->gpr_read_before_write & (1u << 29u)) != 0u) {
        x29_read_non_save = true;
        break;
      }
    }
    if (use_x29_fixed) {
      out->x29_fixed_valid = true;
      out->x29_canon_off = x29_fixed_off;
      if (!x29_has_unpromoted_use && !x29_read_non_save) {
        out->omit_x29_sp_mov = true;
      }
    } else if (x29_read_non_save) {
      sp_escaped = true;
      unpromoted_sp_access = true;
    } else {
      out->omit_x29_sp_mov = true;
    }
  }

  if (out->slot_count == 0u) return;

  // Sort slots by canon_off and detect overlapping byte ranges.
  for (uint32_t i = 1u; i < out->slot_count; ++i) {
    const SpSlot key = out->slots[i];
    uint32_t j = i;
    while (j > 0u && out->slots[j - 1u].canon_off > key.canon_off) {
      out->slots[j] = out->slots[j - 1u];
      --j;
    }
    out->slots[j] = key;
  }
  uint32_t promoted_count = 0u;
  uint32_t conflicted_count = 0u;
  for (uint32_t i = 0u; i < out->slot_count; ++i) {
    for (uint32_t j = i + 1u; j < out->slot_count; ++j) {
      if (out->slots[i].canon_off + static_cast<int64_t>(out->slots[i].width) > out->slots[j].canon_off) {
        out->slots[i].conflicted = true;
        out->slots[j].conflicted = true;
      }
    }
    if (!out->slots[i].conflicted) {
      const int64_t s_lo = out->slots[i].canon_off;
      const int64_t s_hi = s_lo + static_cast<int64_t>(out->slots[i].width);
      for (uint32_t u = 0u; u < unpromoted_count; ++u) {
        const int64_t u_lo = unpromoted_ranges[u].off;
        const int64_t u_hi = u_lo + static_cast<int64_t>(unpromoted_ranges[u].width);
        if (s_lo < u_hi && u_lo < s_hi) {
          out->slots[i].conflicted = true;
          break;
        }
      }
    }
    out->slots[i].slot_id = static_cast<uint32_t>(out->slots[i].canon_off - min_off);
    if (!out->slots[i].conflicted && !out->slots[i].live_in_arg &&
        out->slots[i].written && !out->slots[i].spill_bad &&
        out->slots[i].spill_store_count == 1u && out->slots[i].spill_reg != 0xFFu) {
      out->slots[i].is_callee_save_spill = true;
    }
    if (!out->slots[i].conflicted && !out->slots[i].is_callee_save_spill &&
        has_sp_escape && (out->slots[i].canon_off + static_cast<int64_t>(out->slots[i].width)) > min_escape_off) {
      out->slots[i].conflicted = true;
    }
    if (sp_escaped && !out->slots[i].is_callee_save_spill) {
      out->slots[i].conflicted = true;
    }
    if (out->slots[i].conflicted) {
      ++conflicted_count;
    } else {
      ++promoted_count;
      if (!out->slots[i].is_callee_save_spill && !out->slots[i].is_fp) {
        if (out->slots[i].width == 1u) ctx.uses_uint8 = true;
        else if (out->slots[i].width == 2u) ctx.uses_uint16 = true;
        else if (out->slots[i].width == 4u) ctx.uses_uint32 = true;
      } else if (!out->slots[i].is_callee_save_spill && out->slots[i].width == 16u) {
        ctx.uses_uint128 = true;
      } else if (!out->slots[i].is_callee_save_spill && out->slots[i].live_in_arg) {
        ctx.uses_fp_bitcast = true;
        if (out->slots[i].width == 4u) ctx.uses_uint32 = true;
        else ctx.uses_uint64_t = true;
      }
    }
  }
  // Escaped-only constant stack frame promotion: when SP is constant across the CFG,
  // all direct slots (if any) are promoted (e.g. callee-saved spills), unpromoted_count == 0,
  // stack_arg_count == 0, and every remaining SP use is strictly an in-frame `add xD, sp, #imm`.
  if (converged && !out->has_dynamic_sp && unpromoted_sp_access && has_sp_escape &&
      conflicted_count == 0u && unpromoted_count == 0u && out->stack_arg_count == 0u &&
      !x29_has_unpromoted_use) {
    int64_t frame_min_sp = 0LL;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (sp_off[i] != kUnvisited && sp_off[i] < frame_min_sp) frame_min_sp = sp_off[i];
    }
    const int64_t frame_bytes = -frame_min_sp;
    if (frame_bytes >= 16LL && frame_bytes <= 65536LL) {
      bool all_escapes_in_frame = true;
      for (uint32_t i = 0u; i < word_count && all_escapes_in_frame; ++i) {
        if (sp_off[i] == kUnvisited || (skip_insn && skip_insn[i] != 0u)) continue;
        const uint32_t w = words[i];
        // Check any instruction referencing rn == 31 that isn't a constant SP add/sub or promoted slot access
        if ((w & 0x1F800000u) == 0x11000000u) {
          const bool is64 = ((w >> 31u) & 1u) != 0u;
          const bool is_sub = ((w >> 30u) & 1u) != 0u;
          const bool sets_flags = ((w >> 29u) & 1u) != 0u;
          const uint32_t rn = (w >> 5u) & 31u;
          const uint32_t rd = w & 31u;
          if (rn == 31u && rd < 31u) {
            if (!is64 || is_sub || sets_flags) { all_escapes_in_frame = false; break; }
            if (rd == 29u && out->omit_x29_sp_mov) continue;
            const uint32_t sh = (w >> 22u) & 1u;
            const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
            const int64_t rel = sp_off[i] + imm - frame_min_sp;
            if (rel < 0LL || rel >= frame_bytes) { all_escapes_in_frame = false; break; }
          }
        } else if ((w & 0x1F200000u) == 0x0B200000u && (((w >> 5u) & 31u) == 31u)) {
          all_escapes_in_frame = false;
        }
      }
      if (all_escapes_in_frame) {
        out->active = true;
        out->escaped_const_frame = true;
        out->escaped_frame_size = static_cast<uint32_t>(frame_bytes);
        out->min_sp_off = frame_min_sp;
        out->insn_sp_off = sp_off;
        out->all_sp_promoted = true;
        ctx.uses_sp = false;
        ctx.uses_uint8 = true;
        ctx.uses_uintptr = true;
        return;
      }
    }
  }

  if (promoted_count == 0u) return;

  out->active = true;
  out->min_sp_off = min_off;
  out->insn_sp_off = sp_off;
  out->all_sp_promoted = (!unpromoted_sp_access && conflicted_count == 0u);
  if (out->all_sp_promoted) {
    ctx.uses_sp = false;
  }
}


// -----------------------------------------------------------------------------
// Readability Pass Helpers: Strict Magic Constant Division Recovery,
// Idempotent Double-Cast Reduction, and Safe Single-Use Temp Register Folding
// -----------------------------------------------------------------------------

struct U128Pair {
  uint64_t hi;
  uint64_t lo;
};

static U128Pair mul_u64_u64(uint64_t a, uint64_t b) {
  const uint64_t a_lo = a & 0xFFFFFFFFULL;
  const uint64_t a_hi = a >> 32u;
  const uint64_t b_lo = b & 0xFFFFFFFFULL;
  const uint64_t b_hi = b >> 32u;
  const uint64_t p0 = a_lo * b_lo;
  const uint64_t p1 = a_lo * b_hi;
  const uint64_t p2 = a_hi * b_lo;
  const uint64_t p3 = a_hi * b_hi;
  const uint64_t mid = (p0 >> 32u) + (p1 & 0xFFFFFFFFULL) + (p2 & 0xFFFFFFFFULL);
  const uint64_t lo = (p0 & 0xFFFFFFFFULL) | (mid << 32u);
  const uint64_t hi = p3 + (p1 >> 32u) + (p2 >> 32u) + (mid >> 32u);
  return U128Pair{hi, lo};
}

static uint64_t u128_shr_to_u64(U128Pair v, uint32_t shift) {
  if (shift == 0u) return v.lo;
  if (shift < 64u) return (v.lo >> shift) | (v.hi << (64u - shift));
  if (shift < 128u) return v.hi >> (shift - 64u);
  return 0ULL;
}

// Computes ceil(2^shift / m) for 32 <= shift <= 127 and m > 0, returning false if quotient >= 2^64.
static bool ceil_pow2_div_u64(uint32_t shift, uint64_t m, uint64_t* out_q) {
  if (m == 0ULL || shift < 32u || shift >= 128u) return false;
  // Represent numerator N = 2^shift + (m - 1) as 129-bit? Easier: compute floor(2^shift / m) and remainder r;
  // if r > 0, add 1.
  uint64_t q_hi = 0ULL, q_lo = 0ULL;
  uint64_t rem = 0ULL;
  // Bitwise long division of 2^shift by m (bits from `shift` down to 0)
  for (int bit = static_cast<int>(shift); bit >= 0; --bit) {
    const uint64_t in_bit = (bit == static_cast<int>(shift)) ? 1ULL : 0ULL;
    const bool carry = (rem >> 63u) != 0ULL;
    rem = (rem << 1u) | in_bit;
    uint64_t qbit = 0ULL;
    if (carry || rem >= m) {
      rem -= m;
      qbit = 1ULL;
    }
    if (bit >= 64) {
      if (qbit) q_hi |= (1ULL << (bit - 64));
    } else {
      if (qbit) q_lo |= (1ULL << bit);
    }
  }
  if (q_hi != 0ULL) return false;
  if (rem != 0ULL) {
    if (q_lo == 0xFFFFFFFFFFFFFFFFULL) return false;
    q_lo += 1ULL;
  }
  *out_q = q_lo;
  return true;
}

static bool verify_magic_udiv(uint64_t magic, uint32_t shift, uint32_t bits, uint64_t* out_divisor) {
  if (magic == 0ULL || shift < bits || shift >= 2u * bits) return false;
  uint64_t d = 0ULL;
  if (!ceil_pow2_div_u64(shift, magic, &d)) return false;
  const uint64_t umax = (bits == 32u) ? 0xFFFFFFFFULL : 0xFFFFFFFFFFFFFFFFULL;
  if (d < 2ULL || d > umax) return false;
  const uint64_t rem = umax % d;
  const uint64_t x_hi = (rem == d - 1ULL) ? umax : (umax - rem - 1ULL);
  const uint64_t probes[7] = {0ULL, 1ULL, d - 1ULL, d, d + 1ULL, x_hi, umax};
  for (uint32_t k = 0u; k < 7u; ++k) {
    const uint64_t x = probes[k];
    if (x > umax) continue;
    const uint64_t q_magic = u128_shr_to_u64(mul_u64_u64(magic, x), shift);
    if (q_magic != (x / d)) return false;
  }
  *out_divisor = d;
  return true;
}

static bool verify_magic_sdiv(uint64_t m_eff, uint32_t shift, uint32_t bits, uint64_t* out_divisor) {
  if (m_eff == 0ULL || shift < bits || shift >= 2u * bits) return false;
  uint64_t d_u = 0ULL;
  if (!ceil_pow2_div_u64(shift, m_eff, &d_u)) return false;
  const uint64_t smax_u = (bits == 32u) ? 0x7FFFFFFFULL : 0x7FFFFFFFFFFFFFFFULL;
  if (d_u < 2ULL || d_u > smax_u) return false;
  const int64_t d = static_cast<int64_t>(d_u);
  const int64_t smax = static_cast<int64_t>(smax_u);
  const int64_t smin = (bits == 32u) ? (-2147483648LL) : (-9223372036854775807LL - 1LL);

  auto check_x = [&](int64_t x) -> bool {
    if (x < smin || x > smax) return true;
    int64_t q = 0;
    if (x >= 0) {
      const uint64_t mag_q = u128_shr_to_u64(mul_u64_u64(m_eff, static_cast<uint64_t>(x)), shift);
      q = static_cast<int64_t>(mag_q);
    } else {
      // For negative x, m_eff * x = -(m_eff * |x|).
      // Arithmetic shift right by `shift`: floor(-P / 2^shift) = -ceil(P / 2^shift).
      // Adding 1 for negative sign correction gives: 1 - ceil(P / 2^shift).
      // If P is an exact multiple of 2^shift: - (P >> shift) + 1; else -( (P >> shift) + 1 ) + 1 = -(P >> shift).
      const uint64_t abs_x = (x == (-9223372036854775807LL - 1LL))
          ? 0x8000000000000000ULL
          : static_cast<uint64_t>(-x);
      const U128Pair prod = mul_u64_u64(m_eff, abs_x);
      const uint64_t q_abs = u128_shr_to_u64(prod, shift);
      bool has_low_bits = false;
      if (shift < 64u) {
        has_low_bits = (prod.lo & ((1ULL << shift) - 1ULL)) != 0ULL;
      } else if (shift == 64u) {
        has_low_bits = prod.lo != 0ULL;
      } else {
        has_low_bits = (prod.lo != 0ULL) || ((prod.hi & ((1ULL << (shift - 64u)) - 1ULL)) != 0ULL);
      }
      const int64_t floor_neg = has_low_bits ? (-static_cast<int64_t>(q_abs) - 1LL) : (-static_cast<int64_t>(q_abs));
      q = floor_neg + 1LL;
    }
    return q == (x / d);
  };

  const uint64_t rem_pos = smax_u % d_u;
  const int64_t x_pos_hi = (rem_pos == d_u - 1ULL)
      ? smax
      : static_cast<int64_t>(smax_u - rem_pos - 1ULL);
  const uint64_t smin_mag = smax_u + 1ULL;
  const uint64_t rem_neg = smin_mag % d_u;
  const int64_t x_neg_lo = (rem_neg == d_u - 1ULL)
      ? smin
      : (smin + static_cast<int64_t>(rem_neg) + 1LL);

  const int64_t probes[13] = {
    0, 1, -1, d - 1, d, d + 1, -(d - 1), -d, -(d + 1),
    x_pos_hi, smax, x_neg_lo, smin
  };
  for (uint32_t k = 0u; k < 13u; ++k) {
    if (!check_x(probes[k])) return false;
  }
  *out_divisor = d_u;
  return true;
}

static bool decode_mov_const_seq(const uint32_t* words, uint32_t word_count, uint32_t start,
                                 const uint8_t* is_label, bool has_pending_cmp, uint32_t pending_consumer,
                                 uint32_t* out_rd, bool* out_is64, uint64_t* out_val, uint32_t* out_next) {
  if (start >= word_count) return false;
  const uint32_t w = words[start];
  const uint32_t opc = (w >> 29u) & 3u;
  if ((w & 0x1F800000u) != 0x12800000u || (opc != 0u && opc != 2u)) return false;
  const uint32_t rd = w & 31u;
  const bool is64 = ((w >> 31u) & 1u) != 0u;
  const uint32_t hw = (w >> 21u) & 3u;
  if (rd >= 31u || (!is64 && hw >= 2u)) return false;
  const uint64_t imm16 = static_cast<uint64_t>((w >> 5u) & 0xFFFFu);
  uint64_t val = imm16 << (hw * 16u);
  if (opc == 0u) val = ~val;
  if (!is64) val &= 0xFFFFFFFFULL;
  uint32_t j = start + 1u;
  while (j < word_count && is_label[j] == 0u && (!has_pending_cmp || j != pending_consumer)) {
    const uint32_t wj = words[j];
    if ((wj & 0x1F800000u) != 0x12800000u || ((wj >> 29u) & 3u) != 3u) break;
    if ((wj & 31u) != rd) break;
    if ((((wj >> 31u) & 1u) != 0u) != is64) break;
    const uint32_t hw_j = (wj >> 21u) & 3u;
    if (!is64 && hw_j >= 2u) break;
    const uint64_t imm16_j = static_cast<uint64_t>((wj >> 5u) & 0xFFFFu);
    const uint32_t shift_j = hw_j * 16u;
    val = (val & ~(0xFFFFULL << shift_j)) | (imm16_j << shift_j);
    if (!is64) val &= 0xFFFFFFFFULL;
    ++j;
  }
  *out_rd = rd;
  *out_is64 = is64;
  *out_val = val;
  *out_next = j;
  return true;
}

static bool reg_is_redefined_before_use_or_dead(const uint32_t* words, uint32_t word_count,
                                                uint32_t start, uint32_t reg) {
  uint32_t k = start;
  uint32_t jumps = 0u;
  for (uint32_t step = 0u; step < 24u && k < word_count; ++step, ++k) {
    const uint32_t w = words[k];
    if (w == 0xD65F03C0u) return (reg >= 2u && reg <= 17u);
    if (w == 0xD503201Fu) continue; // NOP
    // Unconditional B #imm26: follow internal target up to 2 hops
    if ((w & 0xFC000000u) == 0x14000000u) {
      if (jumps >= 2u) return false;
      const int64_t delta = sign_extend(w & 0x03FFFFFFu, 26u);
      const int64_t target = static_cast<int64_t>(k) + delta;
      if (target < 0 || target >= static_cast<int64_t>(word_count)) return false;
      k = static_cast<uint32_t>(target) - 1u;
      ++jumps;
      continue;
    }
    // BL: caller-clobbered scratch regs x9..x18 are dead across call
    if ((w & 0xFC000000u) == 0x94000000u) {
      return (reg >= 9u && reg <= 18u);
    }
    // Conditional branches / indirect branch: stop conservatively
    if ((w & 0xFF000010u) == 0x54000000u || (w & 0x7E000000u) == 0x34000000u ||
        (w & 0x7E000000u) == 0x36000000u || (w & 0xFE1FFC1Fu) == 0xD61F0000u) {
      return false;
    }
    // MOVZ / MOVN (no source register)
    const uint32_t opc = (w >> 29u) & 3u;
    if ((w & 0x1F800000u) == 0x12800000u && (opc == 0u || opc == 2u)) {
      if ((w & 31u) == reg) return true;
      continue;
    }
    // ADR / ADRP (no source register)
    if ((w & 0x1F000000u) == 0x10000000u) {
      if ((w & 31u) == reg) return true;
      continue;
    }
    // ADD/ADDS/SUB/SUBS (immediate)
    if ((w & 0x1F800000u) == 0x11000000u) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const bool sets_flags = ((w >> 29u) & 1u) != 0u;
      if (rn < 31u && rn == reg) return false;
      if ((!sets_flags || rd < 31u) && rd == reg) return true;
      continue;
    }
    // ADD/ADDS/SUB/SUBS (shifted register) or logical (shifted register)
    if ((w & 0x1F200000u) == 0x0B000000u || (w & 0x1F000000u) == 0x0A000000u) {
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if ((rn < 31u && rn == reg) || (rm < 31u && rm == reg)) return false;
      if (rd < 31u && rd == reg) return true;
      continue;
    }
    // LDP / STP (GPR, signed offset / pre / post)
    if ((w & 0x3E000000u) == 0x28000000u) {
      const uint32_t pair_opc = (w >> 30u) & 3u;
      const uint32_t mode = (w >> 23u) & 7u;
      const bool is_load = ((w >> 22u) & 1u) != 0u;
      if (pair_opc != 3u && mode >= 1u && mode <= 3u) {
        const uint32_t rn = (w >> 5u) & 31u;
        const uint32_t rt1 = w & 31u;
        const uint32_t rt2 = (w >> 10u) & 31u;
        if (rn < 31u && rn == reg) return false;
        if (is_load) {
          if (rt1 == reg || rt2 == reg) return true;
        } else {
          if (rt1 == reg || rt2 == reg) return false;
        }
        continue;
      }
    }
    // LDP / STP (SIMD/FP, does not read/write GPR other than base Rn)
    if ((w & 0x3E000000u) == 0x2C000000u) {
      const uint32_t mode = (w >> 23u) & 7u;
      const uint32_t rn = (w >> 5u) & 31u;
      if (mode >= 1u && mode <= 3u) {
        if (rn < 31u && rn == reg) return false;
        continue;
      }
    }
    // LDR / STR / PRFM (unsigned offset, GPR only: bit 26 V == 0)
    if ((w & 0x3F000000u) == 0x39000000u) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rt = w & 31u;
      const uint32_t l_size = (w >> 30u) & 3u;
      const uint32_t l_opc = (w >> 22u) & 3u;
      if (rn < 31u && rn == reg) return false;
      if (l_opc == 2u && l_size == 3u) continue; // PRFM: rt is prefetch hint, not a GPR
      if (l_opc == 3u && l_size >= 2u) return false; // unallocated
      if (l_opc == 0u) { // STR/STRB/STRH
        if (rt < 31u && rt == reg) return false;
      } else { // LDR/LDRB/LDRH/LDRSW/LDRSB/LDRSH
        if (rt < 31u && rt == reg) return true;
      }
      continue;
    }
    // LDR / STR (pre/post-index, GPR only: bit 26 V == 0)
    if ((w & 0x3F200400u) == 0x38000400u) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rt = w & 31u;
      const uint32_t l_size = (w >> 30u) & 3u;
      const uint32_t l_opc = (w >> 22u) & 3u;
      if (rn < 31u && rn == reg) return false;
      if ((l_opc == 2u && l_size == 3u) || (l_opc == 3u && l_size >= 2u)) return false; // unallocated
      if (l_opc == 0u) {
        if (rt < 31u && rt == reg) return false;
      } else {
        if (rt < 31u && rt == reg) return true;
      }
      continue;
    }
    // LDR / STR (unsigned offset or pre/post-index, SIMD/FP: bit 26 V == 1)
    if ((w & 0x3F000000u) == 0x3D000000u || (w & 0x3F200400u) == 0x3C000400u) {
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t l_size = (w >> 30u) & 3u;
      const uint32_t l_opc = (w >> 22u) & 3u;
      if (rn < 31u && rn == reg) return false;
      if (l_opc >= 2u && l_size != 0u) return false; // unallocated SIMD/FP encoding
      continue; // rt is SIMD/FP register, never a GPR
    }
    return false;
  }
  return false;
}

static bool try_emit_magic_div_seq(const uint32_t* words, uint32_t word_count, uint32_t start,
                                   uint64_t base_addr, const uint8_t* is_label,
                                   bool has_pending_cmp, uint32_t pending_consumer,
                                   AnalysisCtx& ctx, TextBuf& tb, uint32_t* out_last_idx) {
  uint32_t magic_reg = 31u;
  bool magic_is64 = false;
  uint64_t magic_val = 0ULL;
  uint32_t pos = start;
  if (!decode_mov_const_seq(words, word_count, start, is_label, has_pending_cmp, pending_consumer,
                            &magic_reg, &magic_is64, &magic_val, &pos)) {
    return false;
  }
  if (pos >= word_count || is_label[pos] != 0u || (has_pending_cmp && pos == pending_consumer)) {
    return false;
  }

  // Decode high multiply: SMULL, UMULL, SMULH, UMULH
  const uint32_t wm = words[pos];
  bool is_64 = false;
  bool is_unsigned = false;
  uint32_t prod_reg = 31u;
  uint32_t rn = 31u;
  uint32_t rm = 31u;
  if ((wm & 0xFFE0FC00u) == 0x9B207C00u) {
    is_64 = false; is_unsigned = false;
    rm = (wm >> 16u) & 31u; rn = (wm >> 5u) & 31u; prod_reg = wm & 31u;
  } else if ((wm & 0xFFE0FC00u) == 0x9BA07C00u) {
    is_64 = false; is_unsigned = true;
    rm = (wm >> 16u) & 31u; rn = (wm >> 5u) & 31u; prod_reg = wm & 31u;
  } else if ((wm & 0xFFE0FC00u) == 0x9B407C00u) {
    is_64 = true; is_unsigned = false;
    rm = (wm >> 16u) & 31u; rn = (wm >> 5u) & 31u; prod_reg = wm & 31u;
  } else if ((wm & 0xFFE0FC00u) == 0x9BC07C00u) {
    is_64 = true; is_unsigned = true;
    rm = (wm >> 16u) & 31u; rn = (wm >> 5u) & 31u; prod_reg = wm & 31u;
  } else {
    return false;
  }
  if (prod_reg >= 31u || rn >= 31u || rm >= 31u) return false;
  if (rn != magic_reg && rm != magic_reg) return false;
  const uint32_t div_reg = (rn == magic_reg) ? rm : rn;
  if (div_reg == magic_reg) return false;
  ++pos;

  auto can_step = [&](uint32_t idx) -> bool {
    return idx < word_count && is_label[idx] == 0u && (!has_pending_cmp || idx != pending_consumer);
  };

  uint32_t cur_reg = prod_reg;
  uint32_t total_shift = is_64 ? 64u : 0u;
  bool has_overflow_add = false;
  uint32_t intermediate_def_mask = (1u << prod_reg);

  // Optional 32-bit shift >> 32 (or >> s >= 32)
  // For 32-bit signed division, LSR #sh is only semantically equivalent to ASR #sh
  // on the low 32 bits when sh == 32; sh > 32 MUST use ASR.
  if (!is_64 && can_step(pos)) {
    const uint32_t ws = words[pos];
    const bool is_lsr64 = (ws & 0xFFC0FC00u) == 0xD340FC00u;
    const bool is_asr64 = (ws & 0xFFC0FC00u) == 0x9340FC00u;
    if (((ws >> 5u) & 31u) == cur_reg) {
      const uint32_t sh = (ws >> 16u) & 63u;
      const bool shift_ok = is_unsigned
          ? (is_lsr64 && sh >= 32u)
          : ((is_asr64 && sh >= 32u) || (is_lsr64 && sh == 32u));
      if (shift_ok) {
        cur_reg = ws & 31u;
        if (cur_reg >= 31u) return false;
        intermediate_def_mask |= (1u << cur_reg);
        total_shift = sh;
        ++pos;
      }
    }
  }

  // Optional overflow-correction ADD (signed division where magic >= 2^(W-1), e.g. / 7)
  if (!is_unsigned && (intermediate_def_mask & (1u << div_reg)) == 0u && can_step(pos)) {
    const uint32_t wa = words[pos];
    if (!is_64) {
      if (total_shift == 32u && (wa & 0xFFE0FC00u) == 0x0B000000u) {
        const uint32_t am = (wa >> 16u) & 31u;
        const uint32_t an = (wa >> 5u) & 31u;
        const uint32_t ad = wa & 31u;
        if (ad < 31u && ((an == cur_reg && am == div_reg) || (an == div_reg && am == cur_reg))) {
          cur_reg = ad;
          intermediate_def_mask |= (1u << cur_reg);
          has_overflow_add = true;
          ++pos;
        }
      } else if (total_shift == 0u && (wa & 0xFFE0FC00u) == 0x8B808000u) {
        const uint32_t am = (wa >> 16u) & 31u;
        const uint32_t an = (wa >> 5u) & 31u;
        const uint32_t ad = wa & 31u;
        if (ad < 31u && an == div_reg && am == cur_reg) {
          cur_reg = ad;
          intermediate_def_mask |= (1u << cur_reg);
          total_shift = 32u;
          has_overflow_add = true;
          ++pos;
        }
      }
    } else {
      if ((wa & 0xFFE0FC00u) == 0x8B000000u) {
        const uint32_t am = (wa >> 16u) & 31u;
        const uint32_t an = (wa >> 5u) & 31u;
        const uint32_t ad = wa & 31u;
        if (ad < 31u && ((an == cur_reg && am == div_reg) || (an == div_reg && am == cur_reg))) {
          cur_reg = ad;
          intermediate_def_mask |= (1u << cur_reg);
          has_overflow_add = true;
          ++pos;
        }
      }
    }
  }

  // Optional secondary right shift (ASR for signed, LSR for unsigned)
  if (can_step(pos)) {
    const uint32_t ws2 = words[pos];
    if (!is_64 && total_shift == 32u) {
      const bool ok_op = is_unsigned ? ((ws2 & 0xFFC0FC00u) == 0x53007C00u)
                                     : ((ws2 & 0xFFC0FC00u) == 0x13007C00u);
      if (ok_op && ((ws2 >> 5u) & 31u) == cur_reg) {
        const uint32_t sh = (ws2 >> 16u) & 31u;
        const uint32_t sd = ws2 & 31u;
        if (sd < 31u && sh > 0u) {
          cur_reg = sd;
          intermediate_def_mask |= (1u << cur_reg);
          total_shift += sh;
          ++pos;
        }
      }
    } else if (is_64) {
      const bool ok_op = is_unsigned ? ((ws2 & 0xFFC0FC00u) == 0xD340FC00u)
                                     : ((ws2 & 0xFFC0FC00u) == 0x9340FC00u);
      if (ok_op && ((ws2 >> 5u) & 31u) == cur_reg) {
        const uint32_t sh = (ws2 >> 16u) & 63u;
        const uint32_t sd = ws2 & 31u;
        if (sd < 31u && sh > 0u) {
          cur_reg = sd;
          intermediate_def_mask |= (1u << cur_reg);
          total_shift += sh;
          ++pos;
        }
      }
    }
  }

  const uint32_t bits = is_64 ? 64u : 32u;
  if (total_shift < bits || total_shift >= 2u * bits) return false;

  uint32_t final_rd = cur_reg;
  uint32_t last_idx = pos - 1u;

  if (!is_unsigned) {
    // Signed division REQUIRES exact negative-dividend rounding correction
    if (!can_step(pos)) return false;
    const uint32_t wc = words[pos];
    bool matched_round = false;
    const uint32_t sign_sh = is_64 ? 63u : 31u;
    const uint32_t sf_bit = is_64 ? 0x80000000u : 0x00000000u;
    const bool div_reg_alive = (intermediate_def_mask & (1u << div_reg)) == 0u;
    const auto is_valid_sign_src = [&](uint32_t r) {
      return r == cur_reg || (div_reg_alive && r == div_reg);
    };

    // Pattern A/B: ADD Rd, Rq, (Rq|Rdiv), LSR #(W-1)
    if ((wc & 0xFFE0FC00u) == (sf_bit | 0x0B400000u | (sign_sh << 10u))) {
      const uint32_t cm = (wc >> 16u) & 31u;
      const uint32_t cn = (wc >> 5u) & 31u;
      const uint32_t cd = wc & 31u;
      if (cd < 31u && cn == cur_reg && is_valid_sign_src(cm)) {
        final_rd = cd;
        last_idx = pos;
        matched_round = true;
      }
    }
    // Pattern C: SUB Rd, Rq, Rdiv, ASR #(W-1)
    if (!matched_round && (wc & 0xFFE0FC00u) == (sf_bit | 0x4B800000u | (sign_sh << 10u))) {
      const uint32_t cm = (wc >> 16u) & 31u;
      const uint32_t cn = (wc >> 5u) & 31u;
      const uint32_t cd = wc & 31u;
      if (cd < 31u && cn == cur_reg && is_valid_sign_src(cm)) {
        final_rd = cd;
        last_idx = pos;
        matched_round = true;
      }
    }
    // Pattern D/E: 2-instruction sign extract (LSR/ASR #(W-1)) + ADD/SUB
    if (!matched_round && can_step(pos + 1u)) {
      const bool is_lsr_sign = is_64 ? ((wc & 0xFFC0FC00u) == 0xD340FC00u && ((wc >> 16u) & 63u) == 63u)
                                     : ((wc & 0xFFC0FC00u) == 0x53007C00u && ((wc >> 16u) & 31u) == 31u);
      const bool is_asr_sign = is_64 ? ((wc & 0xFFC0FC00u) == 0x9340FC00u && ((wc >> 16u) & 63u) == 63u)
                                     : ((wc & 0xFFC0FC00u) == 0x13007C00u && ((wc >> 16u) & 31u) == 31u);
      const uint32_t sn = (wc >> 5u) & 31u;
      const uint32_t sd = wc & 31u;
      if ((is_lsr_sign || is_asr_sign) && sd < 31u && sd != cur_reg && is_valid_sign_src(sn)) {
        const uint32_t wc2 = words[pos + 1u];
        const uint32_t c2m = (wc2 >> 16u) & 31u;
        const uint32_t c2n = (wc2 >> 5u) & 31u;
        const uint32_t c2d = wc2 & 31u;
        if (is_lsr_sign && (wc2 & 0xFFE0FC00u) == (sf_bit | 0x0B000000u) && c2d < 31u &&
            ((c2n == cur_reg && c2m == sd) || (c2n == sd && c2m == cur_reg))) {
          intermediate_def_mask |= (1u << sd);
          final_rd = c2d;
          last_idx = pos + 1u;
          matched_round = true;
        } else if (is_asr_sign && (wc2 & 0xFFE0FC00u) == (sf_bit | 0x4B000000u) && c2d < 31u &&
                   c2n == cur_reg && c2m == sd) {
          intermediate_def_mask |= (1u << sd);
          final_rd = c2d;
          last_idx = pos + 1u;
          matched_round = true;
        }
      }
    }
    if (!matched_round) return false;
  }

  // Exact mathematical verification of (magic, shift, width, signedness, overflow_add)
  uint64_t divisor = 0ULL;
  if (is_unsigned) {
    const uint64_t m_u = is_64 ? magic_val : (magic_val & 0xFFFFFFFFULL);
    if (!verify_magic_udiv(m_u, total_shift, bits, &divisor)) return false;
  } else {
    uint64_t m_eff = 0ULL;
    if (!is_64) {
      const uint32_t m32 = static_cast<uint32_t>(magic_val & 0xFFFFFFFFULL);
      const bool msb_set = (m32 & 0x80000000u) != 0u;
      if (has_overflow_add != msb_set) return false;
      m_eff = static_cast<uint64_t>(m32);
    } else {
      const bool msb_set = (magic_val & 0x8000000000000000ULL) != 0ULL;
      if (has_overflow_add != msb_set) return false;
      m_eff = magic_val;
    }
    if (!verify_magic_sdiv(m_eff, total_shift, bits, &divisor)) return false;
  }

  // Abort folding if any intermediate defined register (other than final_rd) may be live after last_idx.
  intermediate_def_mask &= ~(1u << final_rd);
  for (uint32_t r = 0u; r < 31u; ++r) {
    if ((intermediate_def_mask & (1u << r)) != 0u) {
      if (!reg_is_redefined_before_use_or_dead(words, word_count, last_idx + 1u, r)) {
        return false;
      }
    }
  }

  const uint64_t pc = base_addr + static_cast<uint64_t>(start) * 4ULL;
  if (magic_reg != final_rd && !reg_is_redefined_before_use_or_dead(words, word_count, last_idx + 1u, magic_reg)) {
    tb.record_line(pc);
    tb.put_str("    ");
    tb.put_reg_x(magic_reg);
    tb.put_str(" = ");
    tb.put_imm(magic_val);
    tb.put_str(";\n");
    ctx.clear_adrp(magic_reg);
  }

  tb.record_line(base_addr + static_cast<uint64_t>(last_idx) * 4ULL);
  tb.put_str("    ");
  tb.put_reg_x(final_rd);
  if (!is_64 && !is_unsigned) {
    tb.put_str(" = (uint64)(uint32_t)((int32_t)");
    tb.put_reg_x(div_reg);
    tb.put_str(" / ");
    tb.put_u64_dec(divisor);
    tb.put_str(");\n");
  } else if (!is_64 && is_unsigned) {
    tb.put_str(" = (uint64)((uint32_t)");
    tb.put_reg_x(div_reg);
    tb.put_str(" / ");
    tb.put_u64_dec(divisor);
    tb.put_str("U);\n");
  } else if (is_64 && !is_unsigned) {
    tb.put_str(" = (uint64)((int64_t)");
    tb.put_reg_x(div_reg);
    tb.put_str(" / ");
    tb.put_u64_dec(divisor);
    tb.put_str("LL);\n");
  } else {
    tb.put_str(" = (");
    tb.put_reg_x(div_reg);
    tb.put_str(" / ");
    tb.put_u64_dec(divisor);
    tb.put_str("ULL);\n");
  }
  ctx.clear_adrp(final_rd);
  *out_last_idx = last_idx;
  return true;
}

static void simplify_idempotent_casts_in_body(TextBuf& tb, uint32_t body_start_off) {
  if (tb.overflow || body_start_off >= tb.len) return;
  static const struct { const char* from; uint32_t from_len; const char* to; uint32_t to_len; } kPairs[] = {
    {"(uint64)(uint64)", 16u, "(uint64)", 8u},
    {"(uint64_t)(uint64_t)", 20u, "(uint64_t)", 10u},
    {"(int64_t)(int64_t)", 18u, "(int64_t)", 9u},
    {"(uint32_t)(uint32_t)", 20u, "(uint32_t)", 10u},
    {"(int32_t)(int32_t)", 18u, "(int32_t)", 9u},
    {"(uint64)(uint64_t)", 18u, "(uint64)", 8u},
    {"(uint64_t)(uint64)", 18u, "(uint64_t)", 10u},
    {"(uint32_t)(uint32)", 18u, "(uint32_t)", 10u},
    {"(uint32)(uint32_t)", 18u, "(uint32)", 8u},
  };
  bool any = true;
  uint32_t rounds = 0u;
  while (any && rounds < 4u) {
    any = false;
    ++rounds;
    for (uint32_t k = 0u; k < sizeof(kPairs) / sizeof(kPairs[0]); ++k) {
      const char* pat = kPairs[k].from;
      const uint32_t plen = kPairs[k].from_len;
      const char* rep = kPairs[k].to;
      const uint32_t rlen = kPairs[k].to_len;
      uint32_t read_pos = body_start_off;
      uint32_t write_pos = body_start_off;
      while (read_pos < tb.len) {
        if (read_pos + plen <= tb.len && starts_with(tb.data + read_pos, plen, pat, plen)) {
          for (uint32_t c = 0u; c < rlen; ++c) tb.data[write_pos++] = rep[c];
          read_pos += plen;
          any = true;
        } else {
          tb.data[write_pos++] = tb.data[read_pos++];
        }
      }
      tb.len = write_pos;
      tb.data[tb.len] = '\0';
    }
  }
  // Strip redundant `(uint64)` / `(uint64_t)` on `xN` (0..30), `aN` (1..8), and `sp`.
  {
    uint32_t read_pos = body_start_off;
    uint32_t write_pos = body_start_off;
    while (read_pos < tb.len) {
      uint32_t cast_len = 0u;
      if (read_pos + 10u <= tb.len && starts_with(tb.data + read_pos, 8u, "(uint64)", 8u)) {
        cast_len = 8u;
      } else if (read_pos + 12u <= tb.len && starts_with(tb.data + read_pos, 10u, "(uint64_t)", 10u)) {
        cast_len = 10u;
      }
      if (cast_len != 0u) {
        const uint32_t id_pos = read_pos + cast_len;
        if (id_pos + 2u <= tb.len && tb.data[id_pos] == 'x' &&
            tb.data[id_pos + 1u] >= '0' && tb.data[id_pos + 1u] <= '9') {
          uint32_t reg = static_cast<uint32_t>(tb.data[id_pos + 1u] - '0');
          uint32_t end_r = id_pos + 2u;
          if (end_r < tb.len && tb.data[end_r] >= '0' && tb.data[end_r] <= '9') {
            reg = reg * 10u + static_cast<uint32_t>(tb.data[end_r] - '0');
            ++end_r;
          }
          if (reg < 31u && (end_r == tb.len || !is_ident_char(tb.data[end_r]))) {
            read_pos += cast_len;
            continue;
          }
        } else if (id_pos + 2u <= tb.len && tb.data[id_pos] == 'a' &&
                   tb.data[id_pos + 1u] >= '1' && tb.data[id_pos + 1u] <= '8') {
          const uint32_t end_r = id_pos + 2u;
          if (end_r == tb.len || !is_ident_char(tb.data[end_r])) {
            read_pos += cast_len;
            continue;
          }
        } else if (id_pos + 2u <= tb.len && tb.data[id_pos] == 's' && tb.data[id_pos + 1u] == 'p') {
          const uint32_t end_r = id_pos + 2u;
          if (end_r == tb.len || !is_ident_char(tb.data[end_r])) {
            read_pos += cast_len;
            continue;
          }
        }
      }
      tb.data[write_pos++] = tb.data[read_pos++];
    }
    tb.len = write_pos;
    tb.data[tb.len] = '\0';
  }
}

static bool is_ident_char_simple(char ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_';
}

static uint32_t count_ident_occurrences(const char* buf, uint32_t start, uint32_t end,
                                        const char* name, uint32_t name_len) {
  uint32_t count = 0u;
  for (uint32_t p = start; p + name_len <= end; ++p) {
    if (buf[p] == name[0] && starts_with(buf + p, name_len, name, name_len)) {
      const bool left_ok = (p == start) || !is_ident_char_simple(buf[p - 1u]);
      const bool right_ok = (p + name_len == end) || !is_ident_char_simple(buf[p + name_len]);
      if (left_ok && right_ok) {
        ++count;
        p += name_len - 1u;
      }
    }
  }
  return count;
}

static void fold_single_use_scratch_temps(TextBuf& tb, uint32_t body_start_off, uint32_t body_start_line,
                                          hex::Arena& work_arena) {
  if (tb.overflow || body_start_off >= tb.len) return;
  const uint32_t max_lines = 4096u;
  uint32_t* line_off = work_arena.alloc<uint32_t>(max_lines);
  uint32_t* line_len = work_arena.alloc<uint32_t>(max_lines);
  if (!line_off || !line_len) return;

  uint32_t nlines = 0u;
  uint32_t p = body_start_off;
  while (p < tb.len && nlines < max_lines) {
    const uint32_t s = p;
    while (p < tb.len && tb.data[p] != '\n') ++p;
    if (p < tb.len && tb.data[p] == '\n') ++p;
    line_off[nlines] = s;
    line_len[nlines] = p - s;
    ++nlines;
  }
  if (nlines < 2u || p < tb.len) return;

  char* out_buf = work_arena.alloc<char>(tb.cap);
  uint32_t* removed_line_nos = work_arena.alloc<uint32_t>(nlines);
  if (!out_buf || !removed_line_nos) return;
  uint32_t total_reg_uses[10] = {};
  for (uint32_t q = body_start_off; q < tb.len; ++q) {
    if (tb.data[q] != 'x') continue;
    if (q > body_start_off && is_ident_char_simple(tb.data[q - 1u])) continue;
    if (q + 1u >= tb.len || tb.data[q + 1u] < '0' || tb.data[q + 1u] > '9') continue;
    uint32_t rnum = static_cast<uint32_t>(tb.data[q + 1u] - '0');
    uint32_t rend = q + 2u;
    if (rend < tb.len && tb.data[rend] >= '0' && tb.data[rend] <= '9') {
      rnum = rnum * 10u + static_cast<uint32_t>(tb.data[rend] - '0');
      ++rend;
    }
    if (rend == tb.len || !is_ident_char_simple(tb.data[rend])) {
      if (rnum >= 8u && rnum <= 17u) ++total_reg_uses[rnum - 8u];
      q = rend - 1u;
    }
  }
  uint32_t out_len = 0u;
  uint32_t removed_lines = 0u;
  bool changed = false;

  for (uint32_t li = 0u; li < nlines; ++li) {
    const char* ln = tb.data + line_off[li];
    const uint32_t ll = line_len[li];

    bool folded = false;
    if (li + 1u < nlines && ll > 8u && ll < 120u && ln[ll - 1u] == '\n' && ln[ll - 2u] == ';') {
      uint32_t ind = 0u;
      while (ind < ll && ln[ind] == ' ') ++ind;
      if (ind + 6u < ll && ln[ind] == 'x' && ln[ind + 1u] >= '0' && ln[ind + 1u] <= '9') {
        uint32_t reg = static_cast<uint32_t>(ln[ind + 1u] - '0');
        uint32_t name_end = ind + 2u;
        if (name_end < ll && ln[name_end] >= '0' && ln[name_end] <= '9') {
          reg = reg * 10u + static_cast<uint32_t>(ln[name_end] - '0');
          ++name_end;
        }
        const uint32_t name_len = name_end - ind;
        if (reg >= 8u && reg <= 17u && name_end + 3u < ll &&
            ln[name_end] == ' ' && ln[name_end + 1u] == '=' && ln[name_end + 2u] == ' ') {
          const char* rhs = ln + name_end + 3u;
          const uint32_t rhs_len = (ll - 2u) - (name_end + 3u);
          bool pure = (rhs_len > 0u && rhs_len <= 72u);
          for (uint32_t k = 0u; pure && k < rhs_len; ++k) {
            const char c = rhs[k];
            if (c == '=' || c == ',' || c == '?' || c == ':' || c == '*' || c == '[' || c == '"') {
              pure = false;
            }
            if (c == '(' && k > 0u && is_ident_char_simple(rhs[k - 1u])) {
              pure = false;
            }
          }
          if (pure && count_ident_occurrences(rhs, 0u, rhs_len, ln + ind, name_len) == 0u) {
            const char* nxt = tb.data + line_off[li + 1u];
            const uint32_t nlen = line_len[li + 1u];
            uint32_t nind = 0u;
            while (nind < nlen && nxt[nind] == ' ') ++nind;
            if (nind == ind && nlen > nind + 3u && nxt[nind] != '}' && nxt[nind] != '{' &&
                !starts_with(nxt + nind, nlen - nind, "L_", 2u) &&
                !starts_with(nxt + nind, nlen - nind, "while", 5u) &&
                !starts_with(nxt + nind, nlen - nind, "for", 3u)) {
              const uint32_t next_uses = count_ident_occurrences(nxt, 0u, nlen, ln + ind, name_len);
              const uint32_t total_uses = total_reg_uses[reg - 8u];
              if (next_uses == 1u && total_uses == 2u) {
                uint32_t occ_pos = 0u;
                for (uint32_t q = 0u; q + name_len <= nlen; ++q) {
                  if (nxt[q] == ln[ind] && starts_with(nxt + q, name_len, ln + ind, name_len) &&
                      (q == 0u || !is_ident_char_simple(nxt[q - 1u])) &&
                      (q + name_len == nlen || !is_ident_char_simple(nxt[q + name_len]))) {
                    occ_pos = q;
                    break;
                  }
                }
                const bool is_lhs = (occ_pos + name_len + 2u < nlen &&
                                     nxt[occ_pos + name_len] == ' ' &&
                                     nxt[occ_pos + name_len + 1u] == '=' &&
                                     nxt[occ_pos + name_len + 2u] != '=');
                const uint32_t needed = nlen - name_len + rhs_len + 2u;
                if (!is_lhs && out_len + needed < tb.cap - body_start_off) {
                  hex::mem_copy(out_buf + out_len, nxt, occ_pos);
                  out_len += occ_pos;
                  out_buf[out_len++] = '(';
                  hex::mem_copy(out_buf + out_len, rhs, rhs_len);
                  out_len += rhs_len;
                  out_buf[out_len++] = ')';
                  hex::mem_copy(out_buf + out_len, nxt + occ_pos + name_len, nlen - (occ_pos + name_len));
                  out_len += nlen - (occ_pos + name_len);
                  removed_line_nos[removed_lines++] = body_start_line + li;
                  ++li;
                  changed = true;
                  folded = true;
                }
              }
            }
          }
        }
      }
    }
    if (!folded) {
      if (out_len + ll >= tb.cap - body_start_off) return;
      hex::mem_copy(out_buf + out_len, ln, ll);
      out_len += ll;
    }
  }

  if (changed && body_start_off + out_len < tb.cap) {
    hex::mem_copy(tb.data + body_start_off, out_buf, out_len);
    tb.len = body_start_off + out_len;
    tb.data[tb.len] = '\0';
    if (removed_lines > 0u) {
      for (uint32_t k = 0u; k < tb.lm_count; ++k) {
        const uint32_t ln_no = tb.lm[k].line_no;
        uint32_t lo = 0u, hi = removed_lines;
        while (lo < hi) {
          const uint32_t mid = (lo + hi) >> 1u;
          if (removed_line_nos[mid] < ln_no) lo = mid + 1u;
          else hi = mid;
        }
        tb.lm[k].line_no = ln_no - lo;
      }
      if (tb.line_no > removed_lines) tb.line_no -= removed_lines;
    }
  }
}

HexStatus try_emit_arm64_general(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  if (!words || word_count < kMinGeneralWords || word_count > kMaxGeneralWords ||
      !out_text || !out_text_len || !out_linemap || !out_linemap_count) {
    return HEX_ERR_UNSUPPORTED;
  }
  // In JS-parity mode, tiny 2-word `op; ret` stubs not matched by simple/IR emitters
  // fall back to JS to preserve 0-diff parity (e.g. mov x0, x1; ret / add x0, x0, x9; ret),
  // except 2-word Advanced SIMD three-same ADD stubs which arm64_fp_atomic_emit explicitly
  // delegates here for full lane-wise SIMD emission (`__hex_vadd`).
  const bool is_simd_vec_add_w0 =
      (word_count == 2u) &&
      ((words[0] & 0xBF20FC00u) == 0x0E208400u) &&
      !(((words[0] >> 30u) & 1u) == 0u && ((words[0] >> 22u) & 3u) == 3u);
  if ((emit_flags & HEX_EMIT_FLAG_JS_PARITY) != 0u &&
      (emit_flags & HEX_EMIT_FLAG_SWIFT_ABI) == 0u &&
      word_count == 2u && words[1] == 0xD65F03C0u &&
      (words[0] & 0x7FE0F000u) != 0x1AC02000u &&
      !is_simd_vec_add_w0) {
    return HEX_ERR_UNSUPPORTED;
  }
  // Preserve exact JS lines/sourceMap parity on 5-word synthetic framed single-ALU stubs
  // (`stp x29, x30, [sp, #-N]! ; mov x29, sp ; add/sub reg ; ldp x29, x30, [sp], #N ; ret`).
  if (word_count == 5u &&
      words[0] == 0xA9BF7BFDu &&
      words[1] == 0x910003FDu &&
      (words[2] & 0x1F200000u) == 0x0B000000u &&
      words[3] == 0xA8C17BFDu &&
      words[4] == 0xD65F03C0u) {
    return HEX_ERR_UNSUPPORTED;
  }

  const uint64_t byte_len = static_cast<uint64_t>(word_count) * 4ULL;
  if (base_addr + byte_len < base_addr) {
    return HEX_ERR_UNSUPPORTED;
  }

  char norm_name[kMaxNormNameLen + 1u];
  uint32_t norm_len = 0u;
  if (!normalize_func_name(func_name_utf8, func_name_len, base_addr, norm_name, sizeof(norm_name), &norm_len)) {
    return HEX_ERR_UNSUPPORTED;
  }

  // Allocate temp tables in work_arena (scratch when available) and output buffers in emit_arena.
  hex::Arena& work_arena = g_general_scratch_arena ? *g_general_scratch_arena : emit_arena;
  const size_t work_entry_mark = work_arena.used();
  uint8_t* is_label = work_arena.alloc<uint8_t>(word_count);
  uint8_t* has_back_edge = work_arena.alloc<uint8_t>(word_count);
  uint32_t* min_pred_idx = work_arena.alloc<uint32_t>(word_count);
  uint32_t* max_pred_idx = work_arena.alloc<uint32_t>(word_count);
  AnalysisCtx* ctx_ptr = work_arena.alloc<AnalysisCtx>(1u);
  uint32_t text_cap = (word_count <= 512u) ? kMaxTextCap : ((word_count <= 2048u) ? 393216u : 786432u);
  if (word_count > 2048u) {
    const size_t avail = (emit_arena.capacity() > emit_arena.used()) ? (emit_arena.capacity() - emit_arena.used()) : 0u;
    if (emit_arena.allow_wasm_grow() || avail >= (1024u * 1024u + 131072u)) {
      text_cap = 1024u * 1024u;
    }
  }
  const uint32_t lm_cap = (word_count <= 2048u) ? 4096u : kMaxLineMapCap;
  char* text_mem = emit_arena.alloc<char>(text_cap);
  HexLineMapEntry* lm_mem = emit_arena.alloc<HexLineMapEntry>(lm_cap);
  if (!is_label || !has_back_edge || !min_pred_idx || !max_pred_idx || !ctx_ptr || !text_mem || !lm_mem) {
    return HEX_ERR_OOM;
  }
  for (uint32_t i = 0u; i < word_count; ++i) {
    is_label[i] = 0u;
    has_back_edge[i] = 0u;
    min_pred_idx[i] = 0xFFFFFFFFu;
    max_pred_idx[i] = 0u;
  }
  __builtin_memset(ctx_ptr, 0, sizeof(AnalysisCtx));
  AnalysisCtx& ctx = *ctx_ptr;
  text_mem[0] = '\0';

  uint8_t* skip_insn = work_arena.alloc<uint8_t>(word_count);
  if (!skip_insn) return HEX_ERR_OOM;
  detect_stack_canary_insns(words, word_count, base_addr, skip_insn, work_arena);

  // Pass 0: Scan all internal branch targets first so Pass 1 and Pass 2 share identical label boundaries.
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (skip_insn[i] != 0u) continue;
    const uint32_t w = words[i];
    const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
    uint64_t target = 0ULL;
    bool has_branch = false;
    if ((w & 0xFC000000u) == 0x14000000u) {
      target = pc + static_cast<uint64_t>(sign_extend(w & 0x03FFFFFFu, 26u) * 4LL);
      has_branch = true;
    } else if ((w & 0x7E000000u) == 0x34000000u || (w & 0xFF000010u) == 0x54000000u) {
      target = pc + static_cast<uint64_t>(sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL);
      has_branch = true;
    } else if ((w & 0x7E000000u) == 0x36000000u) {
      target = pc + static_cast<uint64_t>(sign_extend((w >> 5u) & 0x3FFFu, 14u) * 4LL);
      has_branch = true;
    }
    if (has_branch) {
      uint32_t tidx = 0u;
      if (is_internal_target(target, base_addr, word_count, &tidx)) {
        is_label[tidx] = 1u;
        if (tidx <= i) has_back_edge[tidx] = 1u;
        if (i < min_pred_idx[tidx]) min_pred_idx[tidx] = i;
        if (i > max_pred_idx[tidx]) max_pred_idx[tidx] = i;
      }
    }
  }

  // Pass 0b: Resolve internal ARM64 jump tables (Patterns A/B/C) and mark all case/default targets as labels.
  JumpTableInfo* jts = work_arena.alloc<JumpTableInfo>(kMaxJumpTables);
  if (!jts) return HEX_ERR_OOM;
  const uint32_t jt_count =
      scan_arm64_jumptables(words, word_count, base_addr, is_label, has_back_edge, work_arena, jts, kMaxJumpTables);
  for (uint32_t j = 0u; j < jt_count; ++j) {
    const uint32_t bi = jts[j].br_idx;
    uint32_t tidx = 0u;
    for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
      if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx)) {
        if (bi < min_pred_idx[tidx]) min_pred_idx[tidx] = bi;
        if (bi > max_pred_idx[tidx]) max_pred_idx[tidx] = bi;
      }
    }
    if (jts[j].has_default_target &&
        is_internal_target(jts[j].default_target, base_addr, word_count, &tidx)) {
      if (bi < min_pred_idx[tidx]) min_pred_idx[tidx] = bi;
      if (bi > max_pred_idx[tidx]) max_pred_idx[tidx] = bi;
    }
  }
  ctx.jts = jts;
  ctx.jt_count = jt_count;

  // Pass 1: Collect register usage, globals, callees, types, and live argument masks for BLR/indirect BR.
  uint8_t* raw_arg_mask = work_arena.alloc<uint8_t>(word_count);
  uint8_t* pre_call_flag = work_arena.alloc<uint8_t>(word_count);
  uint8_t* call_argc = work_arena.alloc<uint8_t>(word_count);
  uint8_t* ret_x1_live = work_arena.alloc<uint8_t>(word_count);
  if (!raw_arg_mask || !pre_call_flag || !call_argc || !ret_x1_live) return HEX_ERR_OOM;
  __builtin_memset(raw_arg_mask, 0, word_count);
  __builtin_memset(pre_call_flag, 0, word_count);
  __builtin_memset(call_argc, 0, word_count);
  __builtin_memset(ret_x1_live, 0, word_count);
  ctx.ret_x1_live = ret_x1_live;
  uint32_t running_arg_mask = 0u;
  uint32_t call_arg_used_mask = 0u;
  bool seen_any_call = false;
  CmpState cmp{};
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (is_label[i] != 0u) {
      ctx.x1_def_before_ret = false;
      const uint32_t pw = (i > 0u) ? words[i - 1u] : 0u;
      const bool after_term = (i > 0u) && (((pw & 0xFFFFFC1Fu) == 0xD65F0000u) || pw == 0xD65F0BFFu || pw == 0xD65F0FFFu || ((pw & 0xFC000000u) == 0x14000000u));
      for (uint32_t r = 0u; r < 31u; ++r) {
        const bool can_restore = after_term && !has_back_edge[i] &&
            min_pred_idx[i] != 0xFFFFFFFFu &&
            ctx.saved_adrp_valid[r] &&
            ctx.adrp_def_idx[r] < min_pred_idx[i] &&
            (!ctx.adrp_consumed[r] || ctx.adrp_consume_idx[r] > max_pred_idx[i]);
        if (can_restore) {
          ctx.adrp_valid[r] = true;
          ctx.adrp_page[r] = ctx.saved_adrp_page[r];
          ctx.adrp_consumed[r] = false;
        } else {
          ctx.adrp_valid[r] = false;
          if (has_back_edge[i] || min_pred_idx[i] == 0xFFFFFFFFu || ctx.adrp_def_idx[r] >= min_pred_idx[i]) {
            ctx.saved_adrp_valid[r] = false;
          }
        }
      }
    }
    if (skip_insn[i] != 0u) continue;
    {
      uint32_t llsc_n = 0u;
      if (try_emit_llsc_atomic_loop(words, word_count, i, base_addr, is_label, ctx, false, nullptr, &llsc_n)) {
        i += llsc_n - 1u;
        continue;
      }
    }
    ctx.cur_insn_idx = i;
    ctx.gpr_written_insn = 0u;
    ctx.fp_written_insn = 0u;
    const uint32_t wi = words[i];
    const bool is_bl = ((wi & 0xFC000000u) == 0x94000000u);
    const bool is_blr = ((wi & 0xFFFFFC1Fu) == 0xD63F0000u || (wi & 0xFFFFF81Fu) == 0xD63F081Fu || (wi & 0xFFFFF800u) == 0xD73F0800u);
    const bool is_br = ((wi & 0xFFFFFC1Fu) == 0xD61F0000u || (wi & 0xFFFFF81Fu) == 0xD61F081Fu || (wi & 0xFFFFF800u) == 0xD71F0800u);
    if ((is_blr || is_br) && raw_arg_mask && pre_call_flag) {
      raw_arg_mask[i] = static_cast<uint8_t>(running_arg_mask & 0xFFu);
      pre_call_flag[i] = seen_any_call ? 0u : 1u;
    }
    const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
    process_insn(wi, pc, base_addr, word_count, ctx, cmp, false, nullptr);
    const bool is_uncond_term = ((wi & 0xFFFFFC1Fu) == 0xD65F0000u || wi == 0xD65F0BFFu || wi == 0xD65F0FFFu ||
                                 (wi & 0xFC000000u) == 0x14000000u || is_br);
    if (is_bl || is_blr) {
      call_arg_used_mask |= (running_arg_mask & 0xFFu);
      seen_any_call = true;
      ctx.x1_def_before_ret = false;
      running_arg_mask = 1u;  // x0 holds call return value; x1..x7 clobbered
    } else if (is_uncond_term) {
      running_arg_mask = 0u;
    } else {
      running_arg_mask |= (ctx.gpr_written_insn & 0xFFu);
    }
  }
  if (ctx.table_overflow) return HEX_ERR_RESOURCE_LIMIT;
  if ((ctx.q_used & ctx.fp_used) != 0u) {
    ctx.uses_fp_bitcast = true;
    ctx.uses_uint32 = true;
    ctx.uses_uint64_t = true;
  }
  ctx.sort_tables();

  // Exact CFG backward liveness over basic blocks to prevent out-of-order loop bodies from creating phantom parameters
  // and to soundly fuse adjacent single-use cmp/cmn/tst/fcmp + b.cc/csel/fcsel/ccmp/fccmp pairs.
  uint32_t live_in_gpr0 = ctx.gpr_read_before_write & 0x1FFu;
  uint32_t live_in_fp0 = ctx.fp_read_before_write & 0xFFu;
  uint8_t* fuse_cmp_dist = work_arena.alloc<uint8_t>(word_count);
  uint8_t* fuse_ccmp = work_arena.alloc<uint8_t>(word_count);
  uint8_t* fuse_snap_cond = work_arena.alloc<uint8_t>(word_count);
  uint16_t* fuse_snap_id = work_arena.alloc<uint16_t>(word_count);
  uint8_t* xblk_prod_cond = work_arena.alloc<uint8_t>(word_count);
  uint8_t* xblk_prod_keep_nzcv = work_arena.alloc<uint8_t>(word_count);
  uint16_t* xblk_prod_id = work_arena.alloc<uint16_t>(word_count);
  uint8_t* xblk_cons_cond = work_arena.alloc<uint8_t>(word_count);
  uint16_t* xblk_cons_id = work_arena.alloc<uint16_t>(word_count);
  uint32_t* blk_id = work_arena.alloc<uint32_t>(word_count);
  if (!fuse_cmp_dist || !fuse_ccmp || !fuse_snap_cond || !fuse_snap_id ||
      !xblk_prod_cond || !xblk_prod_keep_nzcv || !xblk_prod_id || !xblk_cons_cond || !xblk_cons_id || !blk_id) return HEX_ERR_OOM;
  __builtin_memset(fuse_cmp_dist, 0, word_count);
  __builtin_memset(fuse_ccmp, 0, word_count);
  __builtin_memset(fuse_snap_cond, 0xFF, word_count);
  __builtin_memset(fuse_snap_id, 0, word_count * sizeof(uint16_t));
  __builtin_memset(xblk_prod_cond, 0xFF, word_count);
  __builtin_memset(xblk_prod_keep_nzcv, 0, word_count);
  __builtin_memset(xblk_prod_id, 0, word_count * sizeof(uint16_t));
  __builtin_memset(xblk_cons_cond, 0xFF, word_count);
  __builtin_memset(xblk_cons_id, 0, word_count * sizeof(uint16_t));
  uint32_t cc_snap_count = 0u;
  uint32_t cfg_num_blks = 0u;
  uint32_t* cfg_b_use_g = nullptr;
  uint32_t* cfg_b_def_g = nullptr;
  uint32_t* cfg_b_use_f = nullptr;
  uint32_t* cfg_b_def_f = nullptr;
  int32_t* cfg_b_s0 = nullptr;
  int32_t* cfg_b_s1 = nullptr;
  AnalysisCtx* cfg_bctx_ptr = nullptr;
  {
    uint32_t num_blks = 0u;
    {
      for (uint32_t i = 0u; i < word_count; ++i) {
        if (i == 0u || is_label[i] != 0u) ++num_blks;
        blk_id[i] = num_blks - 1u;
        // Start a new block after any branch, ret, or trap if another insn follows.
        const uint32_t wi = words[i];
        const bool is_trap_insn = ((wi & 0xFFE0001Fu) == 0xD4200000u) ||
                                  ((wi & 0xFFE0001Fu) == 0xD4400000u) ||
                                  (((wi & 0xFFFF0000u) == 0x00000000u) && wi != 0u);
        if (i + 1u < word_count && is_label[i + 1u] == 0u &&
            (is_trap_insn ||
             (wi & 0xFFFFFC1Fu) == 0xD65F0000u || wi == 0xD65F0BFFu || wi == 0xD65F0FFFu ||
             (wi & 0xFC000000u) == 0x14000000u ||
             (wi & 0xFFFFFC1Fu) == 0xD61F0000u || ((wi & 0xFFFFF800u) == 0xD71F0800u || (wi & 0xFFFFF81Fu) == 0xD61F081Fu) ||
             (wi & 0x7E000000u) == 0x34000000u ||
             (wi & 0xFF000010u) == 0x54000000u || (wi & 0x7E000000u) == 0x36000000u)) {
          is_label[i + 1u] = 2u;  // internal CFG split marker (not emitted as C label)
        }
      }
      cfg_num_blks = num_blks;
      uint32_t* b_use_g = work_arena.alloc<uint32_t>(num_blks);
      uint32_t* b_def_g = work_arena.alloc<uint32_t>(num_blks);
      uint32_t* b_def_nc_g = work_arena.alloc<uint32_t>(num_blks);
      uint32_t* b_use_f = work_arena.alloc<uint32_t>(num_blks);
      uint32_t* b_def_f = work_arena.alloc<uint32_t>(num_blks);
      uint32_t* b_in_g = work_arena.alloc<uint32_t>(num_blks);
      uint32_t* b_in_f = work_arena.alloc<uint32_t>(num_blks);
      uint8_t* b_use_nzcv = work_arena.alloc<uint8_t>(num_blks);
      uint8_t* b_def_nzcv = work_arena.alloc<uint8_t>(num_blks);
      uint8_t* b_in_nzcv = work_arena.alloc<uint8_t>(num_blks);
      int32_t* b_s0 = work_arena.alloc<int32_t>(num_blks);
      int32_t* b_s1 = work_arena.alloc<int32_t>(num_blks);
      AnalysisCtx* bctx_ptr = work_arena.alloc<AnalysisCtx>(1u);
      cfg_b_use_g = b_use_g;
      cfg_b_def_g = b_def_g;
      cfg_b_use_f = b_use_f;
      cfg_b_def_f = b_def_f;
      cfg_b_s0 = b_s0;
      cfg_b_s1 = b_s1;
      cfg_bctx_ptr = bctx_ptr;
      if (b_use_g && b_def_g && b_def_nc_g && b_use_f && b_def_f && b_in_g && b_in_f &&
          b_use_nzcv && b_def_nzcv && b_in_nzcv && b_s0 && b_s1 && bctx_ptr) {
        for (uint32_t b = 0u; b < num_blks; ++b) {
          b_use_g[b] = b_def_g[b] = b_def_nc_g[b] = b_use_f[b] = b_def_f[b] = b_in_g[b] = b_in_f[b] = 0u;
          b_use_nzcv[b] = b_def_nzcv[b] = b_in_nzcv[b] = 0u;
          b_s0[b] = b_s1[b] = -1;
        }
        uint32_t i = 0u;
        __builtin_memset(bctx_ptr, 0, sizeof(AnalysisCtx));
        for (uint32_t b = 0u; b < num_blks && i < word_count; ++b) {
          __builtin_memset(bctx_ptr, 0, offsetof(AnalysisCtx, globals));
          bctx_ptr->global_count = 0u;
          bctx_ptr->callee_count = 0u;
          AnalysisCtx& bctx = *bctx_ptr;
          CmpState bcmp{};
          uint32_t last_i = i;
          uint32_t unread_g_def = 0u;
          uint32_t unread_f_def = 0u;
          bool seen_call_in_blk = false;
          while (i < word_count && blk_id[i] == b) {
            if (skip_insn[i] != 0u) { ++i; continue; }
            const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
            // On BL or external tail-call B, infer passthrough live-in arg regs below any unread arg def
            const uint32_t wi = words[i];
            if ((wi & 0xFC000000u) == 0x94000000u) {
              const uint64_t bl_tgt = pc + static_cast<uint64_t>(sign_extend(wi & 0x03FFFFFFu, 26u) * 4LL);
              if (bl_tgt == base_addr) {
                if (bctx.fp_used == 0u && (ctx.fp_read_before_write & 0xFFu) == 0u) bctx.mark_gpr_read(0u);
              } else if (!seen_call_in_blk) {
                const uint32_t g_w = unread_g_def & 0xFFu;
                const uint32_t f_w = unread_f_def & 0xFFu;
                if (g_w != 0u) {
                  uint32_t max_g = 0u;
                  for (uint32_t r = 0u; r < 8u; ++r) {
                    if ((g_w & (1u << r)) != 0u) max_g = r;
                  }
                  for (uint32_t r = 0u; r < max_g; ++r) {
                    if ((bctx.gpr_written & (1u << r)) == 0u) {
                      bctx.mark_gpr_read(r);
                      ctx.gpr_used |= (1u << r);
                    }
                  }
                }
                if (f_w != 0u) {
                  uint32_t max_f = 0u;
                  for (uint32_t r = 0u; r < 8u; ++r) {
                    if ((f_w & (1u << r)) != 0u) max_f = r;
                  }
                  const bool is_dbl_hint = (bctx.fp_double_mask & 0xFFu) != 0u;
                  const bool is_sng_hint = !is_dbl_hint && ((bctx.fp_single_mask & 0xFFu) != 0u);
                  for (uint32_t r = 0u; r < max_f; ++r) {
                    if (((bctx.fp_written | bctx.q_written) & (1u << r)) == 0u) {
                      bctx.mark_fp_read(r);
                      ctx.fp_used |= (1u << r);
                      if (is_dbl_hint) {
                        ctx.fp_double_mask |= (1u << r);
                        ctx.fp_param_double_mask |= (1u << r);
                      } else if (is_sng_hint) {
                        ctx.fp_single_mask |= (1u << r);
                        ctx.fp_param_single_mask |= (1u << r);
                      }
                    }
                  }
                }
                if (g_w == 0u && f_w == 0u && bctx.fp_used == 0u && (ctx.fp_read_before_write & 0xFFu) == 0u) {
                  bctx.mark_gpr_read(0u);
                }
              }
            } else if ((wi & 0xFC000000u) == 0x14000000u) {
              const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend(wi & 0x03FFFFFFu, 26u) * 4LL);
              uint32_t tidx = 0u;
              if (!is_internal_target(tgt, base_addr, word_count, &tidx)) {
                const uint32_t g_w = bctx.gpr_written & 0xFFu;
                const uint32_t f_w = bctx.fp_written & 0xFFu;
                if (g_w != 0u) {
                  uint32_t max_g = 0u;
                  for (uint32_t r = 0u; r < 8u; ++r) {
                    if ((g_w & (1u << r)) != 0u) max_g = r;
                  }
                  for (uint32_t r = 0u; r < max_g; ++r) {
                    bctx.mark_gpr_read(r);
                    ctx.gpr_used |= (1u << r);
                  }
                }
                if (f_w != 0u) {
                  uint32_t max_f = 0u;
                  for (uint32_t r = 0u; r < 8u; ++r) {
                    if ((f_w & (1u << r)) != 0u) max_f = r;
                  }
                  const bool is_dbl_hint = (bctx.fp_double_mask & 0xFFu) != 0u;
                  const bool is_sng_hint = !is_dbl_hint && ((bctx.fp_single_mask & 0xFFu) != 0u);
                  for (uint32_t r = 0u; r < max_f; ++r) {
                    bctx.mark_fp_read(r);
                    ctx.fp_used |= (1u << r);
                    if (is_dbl_hint) {
                      ctx.fp_double_mask |= (1u << r);
                      ctx.fp_param_double_mask |= (1u << r);
                    } else if (is_sng_hint) {
                      ctx.fp_single_mask |= (1u << r);
                      ctx.fp_param_single_mask |= (1u << r);
                    }
                  }
                }
                if (g_w == 0u && f_w == 0u && bctx.fp_used == 0u && (ctx.fp_read_before_write & 0xFFu) == 0u) {
                  bctx.mark_gpr_read(0u);
                  ctx.gpr_used |= 1u;
                }
              }
            }
            if (insn_reads_nzcv(wi) && b_def_nzcv[b] == 0u) b_use_nzcv[b] = 1u;
            if (insn_writes_nzcv(wi)) b_def_nzcv[b] = 1u;
            bctx.gpr_written_insn = 0u;
            bctx.gpr_read_insn = 0u;
            bctx.fp_read_insn = 0u;
            bctx.fp_written_insn = 0u;
            process_insn(wi, pc, base_addr, word_count, bctx, bcmp, false, nullptr);
            if ((wi & 0xFC000000u) == 0x94000000u || (wi & 0xFFFFFC1Fu) == 0xD63F0000u ||
                (wi & 0xFFFFF81Fu) == 0xD63F081Fu || (wi & 0xFFFFF800u) == 0xD73F0800u) {
              bctx.gpr_written |= 0xFFu;
              bctx.fp_written |= 0xFFu;
              unread_g_def = 0u;
              unread_f_def = 0u;
              seen_call_in_blk = true;
            } else {
              b_def_nc_g[b] |= (bctx.gpr_written_insn & 0x1FFu);
              unread_g_def = (unread_g_def & ~(bctx.gpr_read_insn & 0xFFu)) | (bctx.gpr_written_insn & 0xFFu);
              unread_f_def = (unread_f_def & ~(bctx.fp_read_insn & 0xFFu)) | (bctx.fp_written_insn & 0xFFu);
            }
            last_i = i;
            ++i;
          }
          b_use_g[b] = bctx.gpr_read_before_write & 0x1FFu;
          b_def_g[b] = bctx.gpr_written & 0x1FFu;
          b_use_f[b] = bctx.fp_read_before_write & 0xFFu;
          b_def_f[b] = (bctx.fp_written | bctx.q_written) & 0xFFu;
          const uint32_t lw = words[last_i];
          const uint64_t lpc = base_addr + static_cast<uint64_t>(last_i) * 4ULL;
          const bool lw_is_trap = ((lw & 0xFFE0001Fu) == 0xD4200000u) ||
                                  ((lw & 0xFFE0001Fu) == 0xD4400000u) ||
                                  (((lw & 0xFFFF0000u) == 0x00000000u) && lw != 0u);
          if (lw_is_trap ||
              (lw & 0xFFFFFC1Fu) == 0xD65F0000u || lw == 0xD65F0BFFu || lw == 0xD65F0FFFu ||
              (lw & 0xFFFFFC1Fu) == 0xD61F0000u || (lw & 0xFFFFF81Fu) == 0xD61F081Fu || (lw & 0xFFFFF800u) == 0xD71F0800u) {
            // TRAP / RET / RETAA / RETAB / BR / BRAA / BRAB: no internal successors
          } else if ((lw & 0xFC000000u) == 0x14000000u) {
            const uint64_t tgt = lpc + static_cast<uint64_t>(sign_extend(lw & 0x03FFFFFFu, 26u) * 4LL);
            uint32_t tidx = 0u;
            if (is_internal_target(tgt, base_addr, word_count, &tidx)) b_s0[b] = static_cast<int32_t>(blk_id[tidx]);
          } else if ((lw & 0x7E000000u) == 0x34000000u || (lw & 0xFF000010u) == 0x54000000u || (lw & 0x7E000000u) == 0x36000000u) {
            if (last_i + 1u < word_count) b_s0[b] = static_cast<int32_t>(blk_id[last_i + 1u]);
            const uint64_t tgt = ((lw & 0x7E000000u) == 0x36000000u)
                ? lpc + static_cast<uint64_t>(sign_extend((lw >> 5u) & 0x3FFFu, 14u) * 4LL)
                : lpc + static_cast<uint64_t>(sign_extend((lw >> 5u) & 0x7FFFFu, 19u) * 4LL);
            uint32_t tidx = 0u;
            if (is_internal_target(tgt, base_addr, word_count, &tidx)) b_s1[b] = static_cast<int32_t>(blk_id[tidx]);
          } else {
            if (last_i + 1u < word_count) b_s0[b] = static_cast<int32_t>(blk_id[last_i + 1u]);
          }
        }
        for (uint32_t iter = 0u; iter < 64u; ++iter) {
          bool changed = false;
          for (int32_t b = static_cast<int32_t>(num_blks) - 1; b >= 0; --b) {
            uint32_t og = 0u, of = 0u;
            uint8_t on = 0u;
            if (b_s0[b] >= 0) { og |= b_in_g[b_s0[b]]; of |= b_in_f[b_s0[b]]; on |= b_in_nzcv[b_s0[b]]; }
            if (b_s1[b] >= 0) { og |= b_in_g[b_s1[b]]; of |= b_in_f[b_s1[b]]; on |= b_in_nzcv[b_s1[b]]; }
            for (uint32_t j = 0u; j < jt_count; ++j) {
              if (!jts[j].resolved || blk_id[jts[j].br_idx] != static_cast<uint32_t>(b)) continue;
              for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
                uint32_t tidx = 0u;
                if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx)) {
                  const uint32_t tb_id = blk_id[tidx];
                  og |= b_in_g[tb_id]; of |= b_in_f[tb_id]; on |= b_in_nzcv[tb_id];
                }
              }
              if (jts[j].has_default_target) {
                uint32_t didx = 0u;
                if (is_internal_target(jts[j].default_target, base_addr, word_count, &didx)) {
                  const uint32_t db_id = blk_id[didx];
                  og |= b_in_g[db_id]; of |= b_in_f[db_id]; on |= b_in_nzcv[db_id];
                }
              }
            }
            const uint32_t ng = b_use_g[b] | (og & ~b_def_g[b]);
            const uint32_t nf = b_use_f[b] | (of & ~b_def_f[b]);
            const uint8_t nn = static_cast<uint8_t>(b_use_nzcv[b] | (on & static_cast<uint8_t>(~b_def_nzcv[b])));
            if (ng != b_in_g[b] || nf != b_in_f[b] || nn != b_in_nzcv[b]) {
              b_in_g[b] = ng;
              b_in_f[b] = nf;
              b_in_nzcv[b] = nn;
              changed = true;
            }
          }
          if (!changed) break;
        }
        // Only suppress x4..x7 as uninitialized loop-carried locals when:
        // (1) not read in block 0, AND (2) every block reading r before writing it has a
        //     non-call definition of r reaching its entry along a CFG edge (e.g., loop back-edge).
        uint32_t* b_reach_in = work_arena.alloc<uint32_t>(num_blks);
        uint32_t uninit_local_mask = 0u;
        if (b_reach_in) {
          for (uint32_t b = 0u; b < num_blks; ++b) b_reach_in[b] = 0u;
          for (uint32_t iter2 = 0u; iter2 < 64u; ++iter2) {
            bool ch2 = false;
            for (uint32_t b = 0u; b < num_blks; ++b) {
              const uint32_t cur_out = b_reach_in[b] | b_def_nc_g[b];
              if (b_s0[b] >= 0 && (b_reach_in[b_s0[b]] | cur_out) != b_reach_in[b_s0[b]]) {
                b_reach_in[b_s0[b]] |= cur_out; ch2 = true;
              }
              if (b_s1[b] >= 0 && (b_reach_in[b_s1[b]] | cur_out) != b_reach_in[b_s1[b]]) {
                b_reach_in[b_s1[b]] |= cur_out; ch2 = true;
              }
              for (uint32_t j = 0u; j < jt_count; ++j) {
                if (!jts[j].resolved || blk_id[jts[j].br_idx] != b) continue;
                for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
                  uint32_t tidx = 0u;
                  if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx)) {
                    const uint32_t tb_id = blk_id[tidx];
                    if ((b_reach_in[tb_id] | cur_out) != b_reach_in[tb_id]) {
                      b_reach_in[tb_id] |= cur_out; ch2 = true;
                    }
                  }
                }
                if (jts[j].has_default_target) {
                  uint32_t didx = 0u;
                  if (is_internal_target(jts[j].default_target, base_addr, word_count, &didx)) {
                    const uint32_t db_id = blk_id[didx];
                    if ((b_reach_in[db_id] | cur_out) != b_reach_in[db_id]) {
                      b_reach_in[db_id] |= cur_out; ch2 = true;
                    }
                  }
                }
              }
            }
            if (!ch2) break;
          }
          for (uint32_t r = 4u; r < 9u; ++r) {
            const uint32_t bit = 1u << r;
            if ((b_in_g[0] & bit) == 0u || (b_use_g[0] & bit) != 0u) continue;
            bool has_any_use = false;
            bool all_local_like = true;
            for (uint32_t b = 1u; b < num_blks; ++b) {
              if ((b_use_g[b] & bit) == 0u) continue;
              has_any_use = true;
              if ((b_reach_in[b] & bit) == 0u) { all_local_like = false; break; }
            }
            if (has_any_use && all_local_like) uninit_local_mask |= bit;
          }
        }
        live_in_gpr0 = b_in_g[0] & ~uninit_local_mask;
        live_in_fp0 = b_in_f[0];

        // Compute fuse_cmp_dist[i] (A1: CMP/CMN/TST/BICS/FCMP, A2: SUBS/ADDS/ANDS/BICS rd<31)
        // and fuse_ccmp[i] (A3: CCMP/CCMN/FCCMP/FCCMPE, including chained & non-adjacent)
        // with pre-clobber condition snapshots (__cc_N) and 3-way branch cascade support.
        if (fuse_cmp_dist) {
          auto nzcv_live_after = [&](uint32_t k) -> bool {
            if (insn_writes_nzcv(words[k])) return false;
            const uint32_t b = blk_id[k];
            for (uint32_t j = k + 1u; j < word_count && blk_id[j] == b; ++j) {
              if (insn_reads_nzcv(words[j])) return true;
              if (insn_writes_nzcv(words[j])) return false;
            }
            if (b_s0[b] >= 0 && b_in_nzcv[b_s0[b]] != 0u) return true;
            if (b_s1[b] >= 0 && b_in_nzcv[b_s1[b]] != 0u) return true;
            return false;
          };
          auto clobbers_cmp = [&](uint32_t wk, uint64_t pc_k, const CmpState& c) -> bool {
            __builtin_memset(bctx_ptr, 0, offsetof(AnalysisCtx, globals));
            bctx_ptr->global_count = 0u;
            bctx_ptr->callee_count = 0u;
            CmpState scmp{};
            process_insn(wk, pc_k, base_addr, word_count, *bctx_ptr, scmp, false, nullptr);
            if (c.is_fp) {
              const uint32_t fp_mod = bctx_ptr->fp_written | bctx_ptr->q_written;
              if ((fp_mod & (1u << c.lhs_reg)) != 0u) return true;
              if (!c.is_imm && (fp_mod & (1u << c.rhs_reg)) != 0u) return true;
              return false;
            }
            if (c.lhs_is_sp) {
              if (bctx_ptr->uses_sp) return true;
            } else if (c.lhs_reg < 31u && (bctx_ptr->gpr_written_insn & (1u << c.lhs_reg)) != 0u) {
              return true;
            }
            if (!c.is_imm && c.rhs_kind != 3u && c.rhs_reg < 31u &&
                (bctx_ptr->gpr_written_insn & (1u << c.rhs_reg)) != 0u) {
              return true;
            }
            return false;
          };
          // A4: Cross-block NZCV elimination (e.g. `cmp a, b; b.ge L1` where L1 begins with `b.eq L2`).
          // For any block T with live-in NZCV whose NZCV consumers all share one condition c_T (or its inverse)
          // and kill NZCV, if every CFG predecessor P of T produces NZCV via a fusable A1/A2 producer and
          // does not keep NZCV live on its other successor, snapshot c_T into __cc_N at each P's producer.
          {
            uint32_t* blk_start = work_arena.alloc<uint32_t>(num_blks);
            uint32_t* blk_end = work_arena.alloc<uint32_t>(num_blks);
            uint32_t* pred_prods = work_arena.alloc<uint32_t>(num_blks);
            if (blk_start && blk_end && pred_prods) {
              for (uint32_t b = 0u; b < num_blks; ++b) { blk_start[b] = word_count; blk_end[b] = 0u; }
              for (uint32_t wi_i = 0u; wi_i < word_count; ++wi_i) {
                const uint32_t b = blk_id[wi_i];
                if (blk_start[b] == word_count) blk_start[b] = wi_i;
                blk_end[b] = wi_i + 1u;
              }
              for (uint32_t T = 1u; T < num_blks; ++T) {
                if (b_in_nzcv[T] == 0u || blk_start[T] >= blk_end[T]) continue;
                // Exclude jump-table targets.
                bool is_jt_tgt = false;
                for (uint32_t j = 0u; j < jt_count && !is_jt_tgt; ++j) {
                  if (!jts[j].resolved) continue;
                  for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
                    uint32_t tidx = 0u;
                    if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx) && blk_id[tidx] == T) {
                      is_jt_tgt = true; break;
                    }
                  }
                  if (!is_jt_tgt && jts[j].has_default_target) {
                    uint32_t didx = 0u;
                    if (is_internal_target(jts[j].default_target, base_addr, word_count, &didx) && blk_id[didx] == T) {
                      is_jt_tgt = true;
                    }
                  }
                }
                if (is_jt_tgt) continue;
                // Inspect all NZCV readers in T before any NZCV write.
                uint32_t c_T = 0xFFu;
                bool t_ok = true;
                uint32_t last_cons_T = word_count;
                for (uint32_t j = blk_start[T]; j < blk_end[T]; ++j) {
                  const uint32_t wj = words[j];
                  if (insn_reads_nzcv(wj)) {
                    uint32_t cond = 0u;
                    const uint64_t pc_j = base_addr + static_cast<uint64_t>(j) * 4ULL;
                    if (!try_get_fusable_consumer_cond(wj, pc_j, base_addr, word_count, &cond) || insn_writes_nzcv(wj)) {
                      t_ok = false; break;
                    }
                    const uint32_t cc = cond & 0xFu;
                    if (cc < 0xEu) {
                      if (c_T == 0xFFu) c_T = cc;
                      else if (cc != c_T && cc != (c_T ^ 1u)) { t_ok = false; break; }
                    }
                    last_cons_T = j;
                  }
                  if (insn_writes_nzcv(wj)) break;
                }
                if (!t_ok || c_T == 0xFFu || last_cons_T == word_count) continue;
                if (nzcv_live_after(last_cons_T)) continue;
                // Find all predecessors P of T and verify each has a fusable A1/A2 producer.
                uint32_t pred_cnt = 0u;
                bool preds_ok = true;
                for (uint32_t P = 0u; P < num_blks; ++P) {
                  if (b_s0[P] != static_cast<int32_t>(T) && b_s1[P] != static_cast<int32_t>(T)) continue;
                  if (P == T) { preds_ok = false; break; }
                  // Other successor of P must not have live-in NZCV.
                  if (b_s0[P] >= 0 && b_s0[P] != static_cast<int32_t>(T) && b_in_nzcv[b_s0[P]] != 0u) { preds_ok = false; break; }
                  if (b_s1[P] >= 0 && b_s1[P] != static_cast<int32_t>(T) && b_in_nzcv[b_s1[P]] != 0u) { preds_ok = false; break; }
                  // Locate last NZCV-writing instruction in P.
                  uint32_t prod_P = word_count;
                  for (uint32_t j = blk_end[P]; j > blk_start[P]; --j) {
                    if (insn_writes_nzcv(words[j - 1u])) { prod_P = j - 1u; break; }
                  }
                  if (prod_P == word_count || xblk_prod_cond[prod_P] != 0xFFu) { preds_ok = false; break; }
                  CmpState tmp_post{}, tmp_pre{};
                  bool tmp_zn = false;
                  const bool is_a1 = try_decode_fusable_cmp(words[prod_P], &tmp_pre);
                  const bool is_a2 = !is_a1 && try_decode_fusable_addsub(words[prod_P], &tmp_post, &tmp_zn, &tmp_pre);
                  if (!is_a1 && !is_a2) { preds_ok = false; break; }
                  // Ensure no non-fusable NZCV reader after prod_P in P.
                  for (uint32_t j = prod_P + 1u; j < blk_end[P]; ++j) {
                    if (insn_reads_nzcv(words[j])) {
                      uint32_t dc = 0u;
                      const uint64_t pc_j = base_addr + static_cast<uint64_t>(j) * 4ULL;
                      if (!try_get_fusable_consumer_cond(words[j], pc_j, base_addr, word_count, &dc)) {
                        preds_ok = false; break;
                      }
                    }
                  }
                  if (!preds_ok) break;
                  pred_prods[pred_cnt++] = prod_P;
                }
                if (!preds_ok || pred_cnt == 0u) continue;
                const uint16_t sid = static_cast<uint16_t>(cc_snap_count++);
                for (uint32_t j = blk_start[T]; j <= last_cons_T; ++j) {
                  if (insn_reads_nzcv(words[j])) {
                    xblk_cons_cond[j] = static_cast<uint8_t>(c_T);
                    xblk_cons_id[j] = sid;
                  }
                }
                for (uint32_t p_i = 0u; p_i < pred_cnt; ++p_i) {
                  const uint32_t prod_P = pred_prods[p_i];
                  xblk_prod_cond[prod_P] = static_cast<uint8_t>(c_T);
                  xblk_prod_id[prod_P] = sid;
                  CmpState tmp_post{}, tmp_pre{};
                  bool tmp_zn = false;
                  if (!try_decode_fusable_cmp(words[prod_P], &tmp_pre)) {
                    try_decode_fusable_addsub(words[prod_P], &tmp_post, &tmp_zn, &tmp_pre);
                  }
                  if (!tmp_pre.is_fp) {
                    const bool s_cmp = (c_T == 0x4u || c_T == 0x5u || c_T == 0xAu || c_T == 0xBu || c_T == 0xCu || c_T == 0xDu);
                    if (tmp_pre.is32) {
                      ctx.uses_uint32 = true;
                      if (s_cmp) ctx.uses_int32 = true;
                      if (tmp_pre.is_cmn && (!tmp_pre.is_imm || tmp_pre.rhs_imm > 0x7FFFFFFFULL) &&
                          (c_T == 0xAu || c_T == 0xBu || c_T == 0xCu || c_T == 0xDu)) {
                        ctx.uses_int64_t = true;
                      }
                    } else {
                      ctx.uses_uint64_t = true;
                      if (s_cmp) ctx.uses_int64_t = true;
                    }
                    if (tmp_pre.rhs_kind == 2u) mark_ext_types(ctx, tmp_pre.rhs_shift_or_opt, tmp_pre.rhs_amount);
                    if (tmp_pre.rhs_kind == 1u && tmp_pre.rhs_shift_or_opt == 2u) {
                      if (tmp_pre.is32) ctx.uses_int32 = true;
                      else ctx.uses_int64_t = true;
                    }
                  }
                }
                b_in_nzcv[T] = 0u;
              }
            }
          }
          uint32_t ccmp_inline_chain = 0u;
          for (uint32_t idx = 0u; idx + 1u < word_count; ++idx) {
            CmpState fcmp{};
            CmpState pre_cmp{};
            bool is_addsub_zn = false;
            uint32_t kind = 0u;  // 1=A1 cmp, 2=A2 addsub/ands rd<31, 3=A3 ccmp/fccmp
            if (try_decode_fusable_cmp(words[idx], &fcmp)) {
              kind = 1u;
              pre_cmp = fcmp;
              ccmp_inline_chain = 0u;
            } else if (try_decode_fusable_addsub(words[idx], &fcmp, &is_addsub_zn, &pre_cmp)) {
              kind = 2u;
              ccmp_inline_chain = 0u;
            } else {
              uint32_t oc = 0u, nzi = 0u;
              if (fuse_ccmp && try_decode_ccmp(words[idx], &fcmp, &oc, &nzi)) {
                kind = 3u;
                pre_cmp = fcmp;
              } else {
                continue;
              }
            }
            const uint32_t max_k = 24u;
            bool clobbered = false;
            bool need_pre_snap = false;
            bool any_signed_cmp = false;
            bool any_cmn_wide_signed = false;
            uint32_t first_cond = 0xFFu;
            bool all_conds_compat = true;
            uint32_t consumer_count = 0u;
            for (uint32_t k = 1u; k <= max_k && idx + k < word_count; ++k) {
              if (is_label[idx + k] == 1u) break;  // real jump target
              const uint32_t wk = words[idx + k];
              const uint64_t pc_k = base_addr + static_cast<uint64_t>(idx + k) * 4ULL;
              uint32_t cond = 0u;
              if (try_get_fusable_consumer_cond(wk, pc_k, base_addr, word_count, &cond)) {
                const uint32_t cc = cond & 0xFu;
                ++consumer_count;
                if (cc < 0xEu) {
                  if (first_cond == 0xFFu) first_cond = cc;
                  else if (cc != first_cond && cc != (first_cond ^ 1u)) all_conds_compat = false;
                }
                if (kind == 2u && is_addsub_zn && cc != 0x0u && cc != 0x1u && cc != 0x4u && cc != 0x5u && cc < 0xEu) {
                  need_pre_snap = true;
                }
                if (cc == 0x4u || cc == 0x5u || cc == 0xAu || cc == 0xBu || cc == 0xCu || cc == 0xDu) {
                  any_signed_cmp = true;
                  if (pre_cmp.is_cmn && pre_cmp.is32 && (!pre_cmp.is_imm || pre_cmp.rhs_imm > 0x7FFFFFFFULL) &&
                      (cc == 0xAu || cc == 0xBu || cc == 0xCu || cc == 0xDu)) {
                    any_cmn_wide_signed = true;
                  }
                }
                if (!nzcv_live_after(idx + k)) {
                  bool fused = false;
                  bool use_snap = false;
                  if (kind == 1u) {
                    if (!clobbered) { fused = true; }
                    else if (all_conds_compat && first_cond != 0xFFu) { fused = true; use_snap = true; }
                  } else if (kind == 2u) {
                    if (!clobbered && !need_pre_snap) { fused = true; }
                    else if (all_conds_compat && first_cond != 0xFFu) { fused = true; use_snap = true; }
                  } else {
                    // kind == 3 (CCMP / CCMN / FCCMP)
                    if (k == 1u && consumer_count == 1u && !clobbered && ccmp_inline_chain < 4u) {
                      fused = true;
                      ++ccmp_inline_chain;
                    } else if (all_conds_compat && first_cond != 0xFFu) {
                      fused = true;
                      use_snap = true;
                      ccmp_inline_chain = 0u;
                    }
                  }
                  if (fused) {
                    if (kind == 3u) fuse_ccmp[idx] = static_cast<uint8_t>(k);
                    else fuse_cmp_dist[idx] = static_cast<uint8_t>(k);
                    if (use_snap) {
                      fuse_snap_cond[idx] = static_cast<uint8_t>(first_cond);
                      fuse_snap_id[idx] = static_cast<uint16_t>(cc_snap_count++);
                    }
                    const CmpState& eff = use_snap ? pre_cmp : fcmp;
                    if (!eff.is_fp) {
                      if (eff.is32) {
                        ctx.uses_uint32 = true;
                        if (any_signed_cmp) ctx.uses_int32 = true;
                        if (any_cmn_wide_signed) ctx.uses_int64_t = true;
                      } else {
                        ctx.uses_uint64_t = true;
                        if (any_signed_cmp) ctx.uses_int64_t = true;
                      }
                      if (eff.rhs_kind == 2u) mark_ext_types(ctx, eff.rhs_shift_or_opt, eff.rhs_amount);
                      if (eff.rhs_kind == 1u && eff.rhs_shift_or_opt == 2u) {
                        if (eff.is32) ctx.uses_int32 = true;
                        else ctx.uses_int64_t = true;
                      }
                    }
                  }
                  break;
                }
                // More consumers follow:
                if (insn_writes_nzcv(wk)) break;
                if ((wk & 0xFF000010u) == 0x54000000u) {
                  // B.cond: allow crossing into fallthrough (is_label == 2) only if taken target does not read NZCV.
                  const int32_t taken_b = b_s1[blk_id[idx + k]];
                  if (taken_b >= 0 && b_in_nzcv[taken_b] != 0u) break;
                  continue;
                }
                if (is_control_flow_or_call(wk)) break;
                if (!clobbered && clobbers_cmp(wk, pc_k, fcmp)) clobbered = true;
                continue;
              }
              if (insn_reads_nzcv(wk) || insn_writes_nzcv(wk)) break;
              if (is_call_insn(wk)) {
                clobbered = true;
                continue;
              }
              if (is_cond_branch_non_nzcv(wk)) {
                const int32_t taken_b = b_s1[blk_id[idx + k]];
                if (taken_b >= 0 && b_in_nzcv[taken_b] != 0u) break;
                continue;
              }
              if (is_control_flow_or_call(wk)) break;
              if (!clobbered && clobbers_cmp(wk, pc_k, fcmp)) clobbered = true;
            }
          }
          // Preserve __hex_nzcv emission for A4 cross-block producers that were NOT intra-block fused
          // yet still have live unfused NZCV readers in the same block or on a remaining live successor.
          for (uint32_t idx = 0u; idx < word_count; ++idx) {
            if (xblk_prod_cond[idx] == 0xFFu || fuse_cmp_dist[idx] != 0u) continue;
            const uint32_t b = blk_id[idx];
            bool keep = false;
            bool killed_in_blk = false;
            for (uint32_t j = idx + 1u; j < word_count && blk_id[j] == b; ++j) {
              if (insn_reads_nzcv(words[j])) { keep = true; break; }
              if (insn_writes_nzcv(words[j])) { killed_in_blk = true; break; }
            }
            if (!keep && !killed_in_blk) {
              if ((b_s0[b] >= 0 && b_in_nzcv[b_s0[b]] != 0u) ||
                  (b_s1[b] >= 0 && b_in_nzcv[b_s1[b]] != 0u)) {
                keep = true;
              }
            }
            if (keep) xblk_prod_keep_nzcv[idx] = 1u;
          }
        }
      }
      // Restore is_label so only real branch targets (== 1) emit C labels
      for (uint32_t k = 0u; k < word_count; ++k) {
        if (is_label[k] == 2u) is_label[k] = 0u;
      }
    }
  }
  uint32_t int_param_count = 0u;
  for (uint32_t r = 0u; r < 8u; ++r) {
    if ((live_in_gpr0 & (1u << r)) != 0u) {
      int_param_count = r + 1u;
    }
  }
  ctx.has_sret_x8 = ((live_in_gpr0 & (1u << 8u)) != 0u);
  if (ctx.has_sret_x8) {
    ctx.uses_uintptr = true;
  }
  uint32_t fp_param_count = 0u;
  for (uint32_t r = 0u; r < 8u; ++r) {
    if ((live_in_fp0 & (1u << r)) != 0u) fp_param_count = r + 1u;
  }
  if (ctx.ret_fp_count > 0u && ctx.ret_fp_count > ctx.ret_gpr_count) {
    ctx.returns_value = true;
    ctx.returns_double = true;
    if (ctx.ret_f32_count > 0u && ctx.ret_f64_count == 0u) {
      ctx.returns_float = true;
    } else if (ctx.ret_f32_count == 0u && ctx.ret_f64_count == 0u &&
               (ctx.fp_single_mask & 1u) != 0u && (ctx.fp_double_mask & 1u) == 0u) {
      ctx.returns_float = true;
    }
  } else if (ctx.ret_gpr_count > 0u) {
    ctx.returns_value = true;
    ctx.returns_double = false;
    ctx.returns_float = false;
    if (ctx.ret_int32_count > 0u && ctx.ret_int64_count == 0u) {
      ctx.returns_int32 = true;
      ctx.uses_int32 = true;
    }
  } else if (ctx.has_ext_tail_call) {
    ctx.returns_value = true;
    if ((ctx.fp_used & 0xFFu) != 0u && (ctx.gpr_used & 0xFFu) == 0u) {
      ctx.returns_double = true;
      if ((ctx.fp_single_mask & 0xFFu) != 0u && (ctx.fp_double_mask & 0xFFu) == 0u) {
        ctx.returns_float = true;
      }
    } else {
      ctx.returns_double = false;
      ctx.returns_float = false;
    }
  } else if (ctx.has_ret && (live_in_gpr0 & 1u) != 0u &&
             (ctx.gpr_written & 1u) == 0u && (ctx.fp_written & 1u) == 0u) {
    ctx.returns_value = true;
    ctx.returns_double = false;
    ctx.returns_float = false;
  }
  // Dead call-result liveness for external BL: omit `x0 = ` when neither x0 nor d0 is live after BL
  // (avoids invalid C assignments to void-returning functions such as regfree/qsort/free).
  if (ctx.callee_count > 0u && cfg_num_blks > 0u && cfg_b_use_g && cfg_b_def_g &&
      cfg_b_use_f && cfg_b_def_f && cfg_b_s0 && cfg_b_s1 && cfg_bctx_ptr) {
    uint8_t* call_ret_dead = work_arena.alloc<uint8_t>(word_count);
    uint8_t* r_in_g = work_arena.alloc<uint8_t>(cfg_num_blks);
    uint8_t* r_in_f = work_arena.alloc<uint8_t>(cfg_num_blks);
    uint8_t* r_end_g = work_arena.alloc<uint8_t>(cfg_num_blks);
    uint8_t* r_end_f = work_arena.alloc<uint8_t>(cfg_num_blks);
    if (call_ret_dead && r_in_g && r_in_f && r_end_g && r_end_f) {
      __builtin_memset(call_ret_dead, 0, word_count);
      __builtin_memset(r_in_g, 0, cfg_num_blks);
      __builtin_memset(r_in_f, 0, cfg_num_blks);
      __builtin_memset(r_end_g, 0, cfg_num_blks);
      __builtin_memset(r_end_f, 0, cfg_num_blks);
      const bool ret_uses_x0 = ctx.returns_value && !ctx.returns_double && !ctx.returns_float;
      const bool ret_uses_d0 = ctx.returns_double || ctx.returns_float;
      // Record terminator uses of x0/d0 per block (RET uses return reg; external tail-call B may use both).
      for (uint32_t i = 0u; i < word_count; ++i) {
        if (i + 1u < word_count && blk_id[i + 1u] == blk_id[i]) continue;
        const uint32_t b = blk_id[i];
        const uint32_t lw = words[i];
        const uint64_t lpc = base_addr + static_cast<uint64_t>(i) * 4ULL;
        if ((lw & 0xFFFFFC1Fu) == 0xD65F0000u || lw == 0xD65F0BFFu || lw == 0xD65F0FFFu) {
          if (ret_uses_x0) r_end_g[b] = 1u;
          if (ret_uses_d0) r_end_f[b] = 1u;
        } else if ((lw & 0xFC000000u) == 0x14000000u) {
          const uint64_t tgt = lpc + static_cast<uint64_t>(sign_extend(lw & 0x03FFFFFFu, 26u) * 4LL);
          uint32_t tidx = 0u;
          if (!is_internal_target(tgt, base_addr, word_count, &tidx)) {
            r_end_g[b] = 1u;
            r_end_f[b] = 1u;
          }
        } else if ((lw & 0xFFFFFC1Fu) == 0xD61F0000u || (lw & 0xFFFFF81Fu) == 0xD61F081Fu || (lw & 0xFFFFF800u) == 0xD71F0800u) {
          const JumpTableInfo* jt = find_jump_table(ctx, i);
          if (!jt || !jt->resolved || jt->is_func_table) {
            r_end_g[b] = 1u;
            r_end_f[b] = 1u;
          }
        }
      }
      bool converged = false;
      for (uint32_t iter = 0u; iter < 64u; ++iter) {
        bool ch = false;
        for (int32_t b = static_cast<int32_t>(cfg_num_blks) - 1; b >= 0; --b) {
          uint8_t og = r_end_g[b];
          uint8_t of = r_end_f[b];
          if (cfg_b_s0[b] >= 0) { og |= r_in_g[cfg_b_s0[b]]; of |= r_in_f[cfg_b_s0[b]]; }
          if (cfg_b_s1[b] >= 0) { og |= r_in_g[cfg_b_s1[b]]; of |= r_in_f[cfg_b_s1[b]]; }
          for (uint32_t j = 0u; j < jt_count; ++j) {
            if (!jts[j].resolved || blk_id[jts[j].br_idx] != static_cast<uint32_t>(b)) continue;
            for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
              uint32_t tidx = 0u;
              if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx)) {
                og |= r_in_g[blk_id[tidx]];
                of |= r_in_f[blk_id[tidx]];
              }
            }
            if (jts[j].has_default_target) {
              uint32_t didx = 0u;
              if (is_internal_target(jts[j].default_target, base_addr, word_count, &didx)) {
                og |= r_in_g[blk_id[didx]];
                of |= r_in_f[blk_id[didx]];
              }
            }
          }
          const uint8_t ng = static_cast<uint8_t>(((cfg_b_use_g[b] & 1u) != 0u ? 1u : 0u) | (og & ((cfg_b_def_g[b] & 1u) != 0u ? 0u : 1u)));
          const uint8_t nf = static_cast<uint8_t>(((cfg_b_use_f[b] & 1u) != 0u ? 1u : 0u) | (of & ((cfg_b_def_f[b] & 1u) != 0u ? 0u : 1u)));
          if (ng != r_in_g[b] || nf != r_in_f[b]) {
            r_in_g[b] = ng;
            r_in_f[b] = nf;
            ch = true;
          }
        }
        if (!ch) { converged = true; break; }
      }
      if (!converged) {
        for (uint32_t b = 0u; b < cfg_num_blks; ++b) {
          r_in_g[b] = 1u;
          r_in_f[b] = 1u;
        }
      }
      // Check liveness of x0 and d0 immediately after each external BL instruction.
      for (uint32_t i = 0u; i < word_count; ++i) {
        if (skip_insn[i] != 0u) continue;
        const uint32_t wi = words[i];
        if ((wi & 0xFC000000u) != 0x94000000u) continue;
        const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
        const uint64_t tgt = pc + static_cast<uint64_t>(sign_extend(wi & 0x03FFFFFFu, 26u) * 4LL);
        if (tgt == base_addr) continue;
        const uint32_t b = blk_id[i];
        __builtin_memset(cfg_bctx_ptr, 0, offsetof(AnalysisCtx, globals));
        cfg_bctx_ptr->global_count = 0u;
        cfg_bctx_ptr->callee_count = 0u;
        AnalysisCtx& sctx = *cfg_bctx_ptr;
        CmpState scmp{};
        bool x0_live = false;
        bool d0_live = false;
        bool x0_killed = false;
        bool d0_killed = false;
        bool followed_by_trap = false;
        for (uint32_t k = i + 1u; k < word_count && blk_id[k] == b; ++k) {
          if (skip_insn[k] != 0u) continue;
          const uint32_t wk = words[k];
          if (((wk & 0xFFE0001Fu) == 0xD4200000u) || ((wk & 0xFFFF0000u) == 0x00000000u && wk != 0u)) {
            followed_by_trap = true;
            break;
          }
          const uint64_t kpc = base_addr + static_cast<uint64_t>(k) * 4ULL;
          // Another call before kill may conservatively read x0/d0 as argument.
          if ((wk & 0xFC000000u) == 0x94000000u || (wk & 0xFFFFFC1Fu) == 0xD63F0000u ||
              (wk & 0xFFFFF81Fu) == 0xD63F081Fu || (wk & 0xFFFFF800u) == 0xD73F0800u) {
            if (!x0_killed) x0_live = true;
            if (!d0_killed) d0_live = true;
            break;
          }
          process_insn(wk, kpc, base_addr, word_count, sctx, scmp, false, nullptr);
          if (!x0_killed && (sctx.gpr_read_before_write & 1u) != 0u) x0_live = true;
          if (!x0_killed && (sctx.gpr_written & 1u) != 0u) x0_killed = true;
          if (!d0_killed && (sctx.fp_read_before_write & 1u) != 0u) d0_live = true;
          if (!d0_killed && (sctx.fp_written & 1u) != 0u) d0_killed = true;
          if ((x0_live || x0_killed) && (d0_live || d0_killed)) break;
        }
        if (followed_by_trap) {
          call_ret_dead[i] = 1u;
          continue;
        }
        if (!x0_live && !x0_killed) {
          uint8_t og = r_end_g[b];
          if (cfg_b_s0[b] >= 0) og |= r_in_g[cfg_b_s0[b]];
          if (cfg_b_s1[b] >= 0) og |= r_in_g[cfg_b_s1[b]];
          for (uint32_t j = 0u; j < jt_count; ++j) {
            if (!jts[j].resolved || blk_id[jts[j].br_idx] != b) continue;
            for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
              uint32_t tidx = 0u;
              if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx)) og |= r_in_g[blk_id[tidx]];
            }
            if (jts[j].has_default_target) {
              uint32_t didx = 0u;
              if (is_internal_target(jts[j].default_target, base_addr, word_count, &didx)) og |= r_in_g[blk_id[didx]];
            }
          }
          if (og != 0u) x0_live = true;
        }
        if (!d0_live && !d0_killed) {
          uint8_t of = r_end_f[b];
          if (cfg_b_s0[b] >= 0) of |= r_in_f[cfg_b_s0[b]];
          if (cfg_b_s1[b] >= 0) of |= r_in_f[cfg_b_s1[b]];
          for (uint32_t j = 0u; j < jt_count; ++j) {
            if (!jts[j].resolved || blk_id[jts[j].br_idx] != b) continue;
            for (uint32_t c = 0u; c < jts[j].case_count; ++c) {
              uint32_t tidx = 0u;
              if (is_internal_target(jts[j].case_targets[c], base_addr, word_count, &tidx)) of |= r_in_f[blk_id[tidx]];
            }
            if (jts[j].has_default_target) {
              uint32_t didx = 0u;
              if (is_internal_target(jts[j].default_target, base_addr, word_count, &didx)) of |= r_in_f[blk_id[didx]];
            }
          }
          if (of != 0u) d0_live = true;
        }
        if (!x0_live && !d0_live) {
          call_ret_dead[i] = 1u;
        }
      }
      ctx.call_ret_dead = call_ret_dead;
    }
  }
  const bool swift_name =
      (func_name_utf8 && func_name_len >= 2u && func_name_utf8[0] == '$' && (func_name_utf8[1] == 's' || func_name_utf8[1] == 'S' || func_name_utf8[1] == 'e')) ||
      (func_name_utf8 && func_name_len >= 3u && func_name_utf8[0] == '_' && func_name_utf8[1] == '$' && (func_name_utf8[2] == 's' || func_name_utf8[2] == 'S' || func_name_utf8[2] == 'e')) ||
      (func_name_utf8 && func_name_len >= 3u && func_name_utf8[0] == '_' && func_name_utf8[1] == 'T' && func_name_utf8[2] == '0') ||
      (func_name_utf8 && func_name_len >= 4u && func_name_utf8[0] == '_' && func_name_utf8[1] == '_' && func_name_utf8[2] == 'T' && func_name_utf8[3] == '0') ||
      (func_name_utf8 && func_name_len >= 7u && func_name_utf8[0] == '_' && func_name_utf8[1] == '_' && func_name_utf8[2] == 's' &&
       func_name_utf8[3] == 'w' && func_name_utf8[4] == 'i' && func_name_utf8[5] == 'f' && func_name_utf8[6] == 't');
  auto is_prologue_sp_save = [](uint32_t wk, uint32_t* out_mask) -> bool {
    const uint32_t rn = (wk >> 5u) & 0x1Fu;
    if (rn != 31u) return false;
    const uint32_t op_stp = wk & 0xFFC00000u;
    if (op_stp == 0xA9000000u || op_stp == 0xA9800000u || op_stp == 0xA8800000u || op_stp == 0xA8000000u) {
      const uint32_t rt1 = wk & 0x1Fu;
      const uint32_t rt2 = (wk >> 10u) & 0x1Fu;
      if (out_mask) {
        if (rt1 >= 20u && rt1 <= 22u) *out_mask |= (1u << rt1);
        if (rt2 >= 20u && rt2 <= 22u) *out_mask |= (1u << rt2);
      }
      return true;
    }
    if ((wk & 0xFFC00000u) == 0xF9000000u ||
        (wk & 0xFFE00C00u) == 0xF8000C00u ||
        (wk & 0xFFE00C00u) == 0xF8000400u) {
      const uint32_t rt = wk & 0x1Fu;
      if (out_mask && rt >= 20u && rt <= 22u) *out_mask |= (1u << rt);
      return true;
    }
    return false;
  };
  auto insn_writes_gpr = [](uint32_t w, uint32_t target_reg) -> bool {
    // Reject branches, stores, and flag-setting compares (Rd == 31)
    if (is_control_flow_or_call(w)) return false;
    // Reject SIMD/FP load/store & data-processing encodings (V=1 / bit26+bit27).
    if ((w & 0x0C000000u) == 0x0C000000u) return false;
    // Load/Store Exclusive & Ordered stores (L=0): Rt/Rt2 are read; exclusive stores (bit23==0) write status Rs [20:16].
    if ((w & 0x3F400000u) == 0x08000000u) {
      return ((w & 0x00800000u) == 0u) && (((w >> 16u) & 0x1Fu) == target_reg);
    }
    // Detect GPR LDP/LDNP/LDPSW (V=0, bit26 included in mask) writing target_reg via Rt2 (bits [14:10]).
    const uint32_t op_ldp = w & 0x3FC00000u;
    if ((op_ldp == 0x29400000u || op_ldp == 0x29C00000u ||
         op_ldp == 0x28C00000u || op_ldp == 0x28400000u) &&
        (((w >> 10u) & 0x1Fu) == target_reg)) {
      return true;
    }
    if ((w & 0x1Fu) != target_reg) return false;
    // Exclude Load/Store stores (bit27=1, bit25=0) where Rt is read, not written
    const uint32_t top4 = (w >> 28u) & 0xFu;
    if ((w & 0x0A000000u) == 0x08000000u &&
        (top4 & 0x3u) == 0x3u && ((w >> 22u) & 0x3u) == 0u) return false;
    if (op_ldp == 0x29000000u || op_ldp == 0x29800000u || op_ldp == 0x28800000u || op_ldp == 0x28000000u) return false;
    return true;
  };
  auto insn_reads_gpr_swift = [](uint32_t w, uint32_t target_reg) -> bool {
    const uint32_t rn = (w >> 5u) & 0x1Fu;
    const uint32_t rm = (w >> 16u) & 0x1Fu;
    const uint32_t rt = w & 0x1Fu;
    const uint32_t rt2 = (w >> 10u) & 0x1Fu;
    // CBZ/CBNZ/TBZ/TBNZ read Rt
    if ((w & 0x7E000000u) == 0x34000000u || (w & 0x7E000000u) == 0x36000000u) {
      return rt == target_reg;
    }
    // BR/BLR/BRAAZ/BRABZ/BLRAAZ/BLRABZ read Rn; BRAA/BRAB/BLRAA/BLRAB read Rn and modifier Rm (bits [4:0])
    if ((w & 0xFF9FFC1Fu) == 0xD61F0000u || (w & 0xFF9FF81Fu) == 0xD61F081Fu) return rn == target_reg;
    if ((w & 0xFF9FF800u) == 0xD71F0800u) return rn == target_reg || rt == target_reg;
    if (is_control_flow_or_call(w)) return false;
    // Load/Store (bit27=1, bit25=0): base Rn is always read; GPR stores also read Rt (and Rt2 for pair stores).
    if ((w & 0x0A000000u) == 0x08000000u) {
      if (rn == target_reg) return true;
      // Load/Store Exclusive & Ordered stores (STLR/STLLR/STXR/STLXR/STXP/STLXP, V=0, L=0).
      if ((w & 0x3F400000u) == 0x08000000u) {
        if (rt == target_reg) return true;
        if ((w & 0x00200000u) != 0u && rt2 == target_reg) return true;
        return false;
      }
      const uint32_t op_ldp = w & 0x3FC00000u;
      if (op_ldp == 0x29000000u || op_ldp == 0x29800000u || op_ldp == 0x28800000u || op_ldp == 0x28000000u) {
        return rt == target_reg || rt2 == target_reg;
      }
      const uint32_t top4 = (w >> 28u) & 0xFu;
      if ((w & 0x04000000u) == 0u && (top4 & 0x3u) == 0x3u && ((w >> 22u) & 0x3u) == 0u) {
        return rt == target_reg;
      }
      return false;
    }
    // Data-processing immediate (bit28=0, bit27=0, bit26=0, bit25=1 -> MOVZ/MOVN/MOVK/ADD/SUB/AND/ORR/EOR/BFM/ADR):
    if ((w & 0x1C000000u) == 0x10000000u) {
      // MOVZ/MOVN/ADR/ADRP do not read Rn; MOVK reads Rd; ADD/SUB/LOG/BFM read Rn.
      const uint32_t op23 = (w >> 23u) & 0x7u;
      if (op23 == 0x5u) {
        // Move wide: MOVK has opc == 3 (bits 30:29 == 3)
        return (((w >> 29u) & 0x3u) == 3u) && (rt == target_reg);
      }
      if ((w & 0x1F000000u) == 0x10000000u) return false;  // ADR/ADRP
      return rn == target_reg;
    }
    // Data-processing register (op0 = x101 -> bit27=0, bit26=1, bit25=0): reads Rn, Rm (and Ra for 3-source MADD/MSUB).
    if ((w & 0x0E000000u) == 0x0A000000u) {
      if (rn == target_reg || rm == target_reg) return true;
      if ((w & 0x1F000000u) == 0x1B000000u && rt2 == target_reg) return true;
      return false;
    }
    return false;
  };
  // Detect callee-saved prologue saves of x20..x22 to [sp, ...], while still preserving real Swift live-in
  // when a non-leaf Swift method saves x20/x22 in the prologue AND reads x20/x22 in the body before writing it.
  uint32_t prologue_saved_swift_mask = 0u;
  uint32_t prologue_end = 0u;
  const uint32_t prologue_scan_limit = (word_count < 16u) ? word_count : 16u;
  for (uint32_t k = 0u; k < prologue_scan_limit; ++k) {
    const uint32_t wk = words[k];
    if (is_control_flow_or_call(wk)) break;
    if (is_prologue_sp_save(wk, &prologue_saved_swift_mask)) {
      prologue_end = k + 1u;
    }
  }
  uint32_t swift_live_in = ctx.gpr_read_before_write;
  if (prologue_saved_swift_mask != 0u) {
    uint32_t body_rbw = 0u;
    uint32_t body_written = 0u;
    for (uint32_t k = 0u; k < word_count; ++k) {
      const uint32_t wk = words[k];
      if (k < prologue_end && is_prologue_sp_save(wk, nullptr)) continue;
      for (uint32_t r = 20u; r <= 22u; ++r) {
        const uint32_t bit = 1u << r;
        if ((prologue_saved_swift_mask & bit) == 0u || (body_written & bit) != 0u || (body_rbw & bit) != 0u) continue;
        if (insn_reads_gpr_swift(wk, r)) {
          body_rbw |= bit;
        } else if (insn_writes_gpr(wk, r)) {
          body_written |= bit;
        }
      }
      if ((body_rbw | body_written) == prologue_saved_swift_mask) break;
    }
    swift_live_in = (ctx.gpr_read_before_write & ~prologue_saved_swift_mask) | body_rbw;
  }
  // Detect stripped Swift throwing call pattern: mov x21, xzr (0xAA1F03F5) / mov x21, #0 (0xD2800015) followed by BL and CBNZ/CBZ x21
  // without an intervening write to x21 before BL or between BL and CBNZ/CBZ.
  bool swift_throw_pattern = false;
  for (uint32_t k = 0u; k + 2u < word_count; ++k) {
    const uint32_t wk = words[k];
    if (wk == 0xAA1F03F5u || wk == 0xD2800015u) {
      for (uint32_t j = k + 1u; j < word_count && j <= k + 8u; ++j) {
        if ((words[j] & 0xFC000000u) == 0x94000000u) {
          for (uint32_t m = j + 1u; m < word_count && m <= j + 4u; ++m) {
            if ((words[m] & 0xFF00001Fu) == 0xB5000015u || (words[m] & 0xFF00001Fu) == 0xB4000015u) {
              swift_throw_pattern = true;
              break;
            }
            if (insn_writes_gpr(words[m], 21u)) break;
          }
        } else if (insn_writes_gpr(words[j], 21u)) {
          break;
        }
        if (swift_throw_pattern) break;
      }
    }
    if (swift_throw_pattern) break;
  }
  ctx.is_swift_abi = ((emit_flags & HEX_EMIT_FLAG_SWIFT_ABI) != 0u) || swift_name || swift_throw_pattern;
  ctx.has_swift_self = ctx.is_swift_abi && ((swift_live_in & (1u << 20u)) != 0u);
  ctx.has_swift_error = ctx.is_swift_abi &&
      (((swift_live_in & (1u << 21u)) != 0u) ||
       (swift_throw_pattern && ((prologue_saved_swift_mask & (1u << 21u)) == 0u)));
  ctx.has_swift_async = ctx.is_swift_abi && ((swift_live_in & (1u << 22u)) != 0u);
  ctx.norm_name = norm_name;
  ctx.norm_len = norm_len;
  ctx.int_param_count = int_param_count;
  ctx.fp_param_count = fp_param_count;
  if ((live_in_fp0 & ctx.q_used) != 0u) {
    ctx.uses_fp_bitcast = true;
    ctx.uses_uint32 = true;
    ctx.uses_uint64_t = true;
  }

  // Finalize live argument counts for BLR and indirect tail-call BR instructions.
  if (call_argc && raw_arg_mask && pre_call_flag) {
    const uint32_t param_mask = (int_param_count > 0u) ? ((int_param_count >= 8u) ? 0xFFu : ((1u << int_param_count) - 1u)) : 0u;
    for (uint32_t i = 0u; i < word_count; ++i) {
      const uint32_t wi = words[i];
      const bool is_blr = ((wi & 0xFFFFFC1Fu) == 0xD63F0000u || (wi & 0xFFFFF81Fu) == 0xD63F081Fu || (wi & 0xFFFFF800u) == 0xD73F0800u);
      const JumpTableInfo* jt = find_jump_table(ctx, i);
      const bool is_ind_tail = (jt && !jt->resolved && jt->is_indirect_tail);
      if (!is_blr && !is_ind_tail) continue;
      uint32_t m = static_cast<uint32_t>(raw_arg_mask[i]);
      if (pre_call_flag[i] != 0u) m |= param_mask;
      const uint32_t target_rn = (wi >> 5u) & 31u;
      if (target_rn < 8u) m &= ~(1u << target_rn);
      uint8_t argc = 0u;
      for (uint32_t r = 0u; r < 8u; ++r) {
        if ((m & (1u << r)) != 0u) argc = static_cast<uint8_t>(r + 1u);
      }
      if (argc == 0u && is_blr && (int_param_count > 0u || (ctx.gpr_used & 1u) != 0u)) {
        argc = 1u;
      }
      call_argc[i] = argc;
      if (argc > 0u) {
        const uint32_t am = (argc >= 8u) ? 0xFFu : ((1u << argc) - 1u);
        ctx.gpr_used |= am;
        call_arg_used_mask |= am;
      }
      ctx.uses_uintptr = true;
    }
    ctx.call_argc = call_argc;
  }

  // Analyze non-escaping [sp, #const] stack slots for local variable promotion.
  ctx.is_label = is_label;
  SpPromoState sp_promo{};
  analyze_sp_promotion(words, word_count, base_addr, jts, jt_count, skip_insn, ctx, work_arena, &sp_promo);

  // Harvest signed/unsigned evidence from all fused 32-bit CMP + B.cc/CSEL/CCMP pairs.
  if (fuse_cmp_dist) {
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (fuse_cmp_dist[i] == 0u) continue;
      const uint32_t cidx = i + static_cast<uint32_t>(fuse_cmp_dist[i]);
      if (cidx >= word_count) continue;
      CmpState fcmp{};
      uint32_t ccond = 0u;
      const uint64_t cpc = base_addr + static_cast<uint64_t>(cidx) * 4ULL;
      if (!try_decode_fusable_cmp(words[i], &fcmp) || !fcmp.is32 || fcmp.is_fp) continue;
      if (!try_get_fusable_consumer_cond(words[cidx], cpc, base_addr, word_count, &ccond)) continue;
      const uint32_t c = ccond & 0xFu;
      if (c == 0xAu || c == 0xBu || c == 0xCu || c == 0xDu) {
        if (!fcmp.lhs_is_sp) ctx.mark_gpr_signed32(fcmp.lhs_reg);
        if (!fcmp.is_imm && fcmp.rhs_kind == 0u) ctx.mark_gpr_signed32(fcmp.rhs_reg);
      } else if (c == 0x2u || c == 0x3u || c == 0x8u || c == 0x9u) {
        if (!fcmp.lhs_is_sp) ctx.mark_gpr_unsigned32(fcmp.lhs_reg);
        if (!fcmp.is_imm && fcmp.rhs_kind == 0u) ctx.mark_gpr_unsigned32(fcmp.rhs_reg);
      }
    }
  }

  // Finalize per-register 32-bit width & sign inference (purely 32-bit non-param local GPRs only).
  {
    const uint32_t param_mask = (int_param_count > 0u) ? ((1u << int_param_count) - 1u) : 0u;
    uint32_t forbid_mask = live_in_gpr0 | param_mask | ctx.gpr_written_64 | ctx.gpr_read_64;
    if (ctx.returns_value && !ctx.returns_int32) forbid_mask |= 1u;
    if (ctx.has_swift_self) forbid_mask |= (1u << 20u);
    if (ctx.has_swift_error) forbid_mask |= (1u << 21u);
    if (ctx.has_swift_async) forbid_mask |= (1u << 22u);
    // Keep x0 as 64-bit when function makes calls (x0 receives call return values).
    // Only forbid all x0..x7 for unknown/external tail calls; for normal calls, registers in x1..x7
    // that are strictly 32-bit can safely narrow to uint32_t (zero-extending to uint64 at call sites
    // identically to ARM64 W-reg writes), while excluding x1..x7 from signed int32_t so CFG-crossing
    // call arguments can never be sign-extended to uint64.
    if (ctx.has_ext_tail_call || ctx.has_unknown_call) {
      forbid_mask |= 0xFFu;
    } else if (seen_any_call || ctx.callee_count > 0u) {
      forbid_mask |= 1u;
    }
    const uint32_t pure32 = ctx.gpr_written_32 & ~forbid_mask;
    const uint32_t i32_call_exclude =
        call_arg_used_mask | ((seen_any_call || ctx.callee_count > 0u || ctx.has_unknown_call) ? 0xFEu : 0u);
    ctx.gpr_narrow_i32 =
        pure32 & ctx.gpr_signed_ev & ~ctx.gpr_unsigned_ev & ~ctx.gpr_wrap_arith_32 & ~i32_call_exclude;
    ctx.gpr_narrow_u32 = pure32 & ~ctx.gpr_narrow_i32;
    if (ctx.gpr_narrow_i32 != 0u) ctx.uses_int32 = true;
    if (ctx.gpr_narrow_u32 != 0u) ctx.uses_uint32 = true;
  }
  ctx.words = words;
  ctx.sp_promo = sp_promo.active ? &sp_promo : nullptr;
  const uint32_t stack_arg_count = sp_promo.stack_arg_count;
  if (stack_arg_count > 0u) {
    if (int_param_count < 8u) {
      int_param_count = 8u;
      ctx.int_param_count = 8u;
    }
    if (!sp_promo.all_sp_promoted) {
      ctx.uses_uint64_t = true;
      ctx.uses_uintptr = true;
    }
  }

  TextBuf tb{text_mem, text_cap, 0u, 1u, false, lm_mem, lm_cap, 0u};

  // Emit self-contained fixed-width typedef header.
  tb.put_str("/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n");
  tb.put_str("typedef __UINT64_TYPE__ uint64;\n");
  if (ctx.uses_uint8 || ctx.uses_sp) tb.put_str("typedef __UINT8_TYPE__ uint8_t;\n");
  if (ctx.uses_int8) tb.put_str("typedef __INT8_TYPE__ int8_t;\n");
  if (ctx.uses_uint16) tb.put_str("typedef __UINT16_TYPE__ uint16_t;\n");
  if (ctx.uses_int16) tb.put_str("typedef __INT16_TYPE__ int16_t;\n");
  if (ctx.uses_uint32) tb.put_str("typedef __UINT32_TYPE__ uint32_t;\n");
  if (ctx.uses_int32) tb.put_str("typedef __INT32_TYPE__ int32_t;\n");
  if (ctx.uses_uint64_t) tb.put_str("typedef __UINT64_TYPE__ uint64_t;\n");
  if (ctx.uses_int64_t) tb.put_str("typedef __INT64_TYPE__ int64_t;\n");
  if (ctx.uses_uintptr || ctx.uses_sp) tb.put_str("typedef __UINTPTR_TYPE__ uintptr_t;\n");
  if (ctx.uses_uint128) tb.put_str("typedef unsigned __int128 uint128;\n");
  if (ctx.uses_math) {
    tb.put_str(
        "extern double sqrt(double); extern double ceil(double); extern double floor(double); "
        "extern double trunc(double); extern double round(double); extern double rint(double);\n");
  }
  uint32_t fp_helper_line_off = 0u;
  uint32_t fp_helper_line_len = 0u;
  if (ctx.uses_fp_bitcast) {
    tb.put_str(
        "#ifndef __HEX_UNUSED\n"
        "#if defined(__GNUC__) || defined(__clang__)\n"
        "#define __HEX_UNUSED __attribute__((unused))\n"
        "#else\n"
        "#define __HEX_UNUSED\n"
        "#endif\n"
        "#endif\n"
        "#ifndef __HEX_FP_BITCAST_HELPERS\n"
        "#define __HEX_FP_BITCAST_HELPERS\n");
    fp_helper_line_off = tb.len;
    tb.put_str(
        "static inline __HEX_UNUSED float __hex_u32_to_f32(uint32_t u){union{uint32_t i;float f;}v;v.i=u;return v.f;} static inline __HEX_UNUSED double __hex_u64_to_f64(uint64_t u){union{uint64_t i;double d;}v;v.i=u;return v.d;} static inline __HEX_UNUSED uint32_t __hex_f32_to_u32(float f){union{uint32_t i;float f;}v;v.f=f;return v.i;} static inline __HEX_UNUSED uint64_t __hex_f64_to_u64(double d){union{uint64_t i;double d;}v;v.d=d;return v.i;}\n");
    fp_helper_line_len = tb.len - fp_helper_line_off;
    tb.put_str("#endif\n");
  }
  if (ctx.neon_helper_mask != 0u) {
    tb.put_str(
        "#ifndef __HEX_UNUSED\n"
        "#if defined(__GNUC__) || defined(__clang__)\n"
        "#define __HEX_UNUSED __attribute__((unused))\n"
        "#else\n"
        "#define __HEX_UNUSED\n"
        "#endif\n"
        "#endif\n");
    if (ctx.neon_helper_mask & (1u << 0)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VADD\n#define __HEX_NEON_VADD\n"
          "static inline __HEX_UNUSED uint128 __hex_vadd(uint128 a, uint128 b, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(a >> s) + (uint64_t)(b >> s)) & m)) << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 1)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VSUB\n#define __HEX_NEON_VSUB\n"
          "static inline __HEX_UNUSED uint128 __hex_vsub(uint128 a, uint128 b, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(a >> s) - (uint64_t)(b >> s)) & m)) << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 2)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VMUL\n#define __HEX_NEON_VMUL\n"
          "static inline __HEX_UNUSED uint128 __hex_vmul(uint128 a, uint128 b, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(a >> s) * (uint64_t)(b >> s)) & m)) << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 3)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VMLA\n#define __HEX_NEON_VMLA\n"
          "static inline __HEX_UNUSED uint128 __hex_vmla(uint128 c, uint128 a, uint128 b, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(c >> s) + (uint64_t)(a >> s) * (uint64_t)(b >> s)) & m)) << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 4)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VMLS\n#define __HEX_NEON_VMLS\n"
          "static inline __HEX_UNUSED uint128 __hex_vmls(uint128 c, uint128 a, uint128 b, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(c >> s) - (uint64_t)(a >> s) * (uint64_t)(b >> s)) & m)) << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 5)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VSHL\n#define __HEX_NEON_VSHL\n"
          "static inline __HEX_UNUSED uint128 __hex_vshl(uint128 a, int sh, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(a >> s) << sh) & m)) << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 6)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VSHRU\n#define __HEX_NEON_VSHRU\n"
          "static inline __HEX_UNUSED uint128 __hex_vshr_u(uint128 a, int sh, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; uint64_t v = sh >= w ? 0ULL : (((uint64_t)(a >> s) & m) >> sh); r |= (uint128)v << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 7)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VSHRS\n#define __HEX_NEON_VSHRS\n"
          "static inline __HEX_UNUSED uint128 __hex_vshr_s(uint128 a, int sh, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; uint64_t u = (uint64_t)(a >> s) & m; int64_t sv = w == 64 ? (int64_t)u : ((int64_t)(u << (64 - w)) >> (64 - w)); uint64_t v = sh >= w ? (sv < 0 ? m : 0ULL) : ((uint64_t)(sv >> sh) & m); r |= (uint128)v << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 8)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VADDV\n#define __HEX_NEON_VADDV\n"
          "static inline __HEX_UNUSED uint32_t __hex_vaddv(uint128 a, int n, int w) { uint64_t r = 0, m = (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) r = (r + ((uint64_t)(a >> (k * w)) & m)) & m; return (uint32_t)r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 9)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VADDLV\n#define __HEX_NEON_VADDLV\n"
          "static inline __HEX_UNUSED uint64_t __hex_vaddlv(uint128 a, int n, int w) { uint64_t r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) r += (uint64_t)(a >> (k * w)) & m; return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 11)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VMINMAXV\n#define __HEX_NEON_VMINMAXV\n"
          "static inline __HEX_UNUSED uint32_t __hex_vminmaxv(uint128 a, int n, int w, int uns, int is_min) { uint64_t m = (1ULL << w) - 1ULL, acc = (uint64_t)a & m; for (int k = 1; k < n; ++k) { uint64_t u = (uint64_t)(a >> (k * w)) & m; int take; if (uns) { take = is_min ? (u < acc) : (u > acc); } else { int64_t sa = (int64_t)(acc << (64 - w)) >> (64 - w), su = (int64_t)(u << (64 - w)) >> (64 - w); take = is_min ? (su < sa) : (su > sa); } if (take) acc = u; } return (uint32_t)acc; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 12)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VABSNEG\n#define __HEX_NEON_VABSNEG\n"
          "static inline __HEX_UNUSED uint128 __hex_vabsneg(uint128 a, int n, int w, int is_neg) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; uint64_t u = (uint64_t)(a >> s) & m; int64_t sv = w == 64 ? (int64_t)u : ((int64_t)(u << (64 - w)) >> (64 - w)); uint64_t res = (is_neg || sv < 0) ? ((0ULL - u) & m) : u; r |= (uint128)res << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 13)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VCMP\n#define __HEX_NEON_VCMP\n"
          "static inline __HEX_UNUSED uint128 __hex_vcmp(uint128 a, uint128 b, int n, int w, int mode) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; uint64_t ua = (uint64_t)(a >> s) & m, ub = (uint64_t)(b >> s) & m; int64_t sa = w == 64 ? (int64_t)ua : ((int64_t)(ua << (64 - w)) >> (64 - w)), sb = w == 64 ? (int64_t)ub : ((int64_t)(ub << (64 - w)) >> (64 - w)); int hit = mode == 0 ? (ua == ub) : mode == 1 ? (sa > sb) : mode == 2 ? (sa >= sb) : mode == 3 ? (ua > ub) : mode == 4 ? (ua >= ub) : mode == 5 ? ((ua & ub) != 0) : mode == 6 ? (sa < 0) : (sa <= 0); if (hit) r |= (uint128)m << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 14)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VMINMAX\n#define __HEX_NEON_VMINMAX\n"
          "static inline __HEX_UNUSED uint128 __hex_vminmax(uint128 a, uint128 b, int n, int w, int uns, int is_min) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; uint64_t ua = (uint64_t)(a >> s) & m, ub = (uint64_t)(b >> s) & m; int take; if (uns) { take = is_min ? (ua < ub) : (ua > ub); } else { int64_t sa = w == 64 ? (int64_t)ua : ((int64_t)(ua << (64 - w)) >> (64 - w)), sb = w == 64 ? (int64_t)ub : ((int64_t)(ub << (64 - w)) >> (64 - w)); take = is_min ? (sa < sb) : (sa > sb); } r |= (uint128)(take ? ua : ub) << s; } return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 15)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VDUP\n#define __HEX_NEON_VDUP\n"
          "static inline __HEX_UNUSED uint128 __hex_vdup(uint64_t el, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; uint64_t v = el & m; for (int k = 0; k < n; ++k) r |= (uint128)v << (k * w); return r; }\n"
          "#endif\n");
    }
    if (ctx.neon_helper_mask & (1u << 16)) {
      tb.put_str(
          "#ifndef __HEX_NEON_VXTN\n#define __HEX_NEON_VXTN\n"
          "static inline __HEX_UNUSED uint128 __hex_vxtn(uint128 dst, uint128 src, int n, int w, int hi) { uint128 r = hi ? (dst & (uint128)0xFFFFFFFFFFFFFFFFULL) : 0; uint64_t m = (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) r |= (uint128)(((uint64_t)(src >> (k * w * 2))) & m) << ((hi ? 64 : 0) + k * w); return r; }\n"
          "#endif\n");
    }
  }

  // Emit external globals.
  if (ctx.global_count > 0u) {
    tb.put_str("/* hex: standalone external globals (stripped by translation unit packager). */\n");
    for (uint32_t i = 0u; i < ctx.global_count; ++i) {
      if (ctx.globals[i].needs_addr_of) {
        tb.put_str("static _Alignas(16) uint64 __hex_global_");
        tb.put_u64_hex(ctx.globals[i].addr, true);
        tb.put_str("_buf[512] = {0};\n#define global_");
        tb.put_u64_hex(ctx.globals[i].addr, true);
        tb.put_str(" (__hex_global_");
        tb.put_u64_hex(ctx.globals[i].addr, true);
        tb.put_str("_buf[0])\n");
      } else {
        tb.put_str("static uint64 global_");
        tb.put_u64_hex(ctx.globals[i].addr, true);
        tb.put_str(" = 0;\n");
      }
    }
  }

  // Emit external prototypes.
  if (ctx.callee_count > 0u || ctx.has_unknown_call) {
    tb.put_str(
        "/* hex: standalone external prototypes (stripped by translation unit packager). */\n"
        "#ifndef __HEX_ANY_ARGS\n"
        "#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L\n"
        "#define __HEX_ANY_ARGS ...\n"
        "#else\n"
        "#define __HEX_ANY_ARGS\n"
        "#endif\n"
        "#endif\n");
    for (uint32_t i = 0u; i < ctx.callee_count; ++i) {
      if (ctx.callees[i] == base_addr) continue;
      tb.put_str("uint64 sub_");
      tb.put_u64_hex(ctx.callees[i], true);
      tb.put_str(" (__HEX_ANY_ARGS);\n");
    }
    if (ctx.has_unknown_call) {
      tb.put_str("uint64 unknown_call (__HEX_ANY_ARGS);\n");
    }
  }

  // Snapshot single-precision FP parameter mask on stack for signature, q0..q7 seeding, and fp_reg_is_f32.
  uint32_t orig_fp_param_single_mask = 0u;
  for (uint32_t r = 0u; r < fp_param_count && r < 8u; ++r) {
    const bool has_p_info = (((ctx.fp_param_single_mask | ctx.fp_param_double_mask) & (1u << r)) != 0u);
    const bool is_s = has_p_info
        ? (((ctx.fp_param_single_mask & (1u << r)) != 0u) && ((ctx.fp_param_double_mask & (1u << r)) == 0u))
        : (((ctx.fp_single_mask & (1u << r)) != 0u) && ((ctx.fp_double_mask & (1u << r)) == 0u));
    if (is_s) orig_fp_param_single_mask |= (1u << r);
  }
  const uint32_t orig_live_in_fp0 = live_in_fp0;

  // Function signature.
  tb.record_line(base_addr);
  if (ctx.returns_float) tb.put_str("float ");
  else if (ctx.returns_double) tb.put_str("double ");
  else if (ctx.returns_int32) tb.put_str("int ");
  else if (ctx.returns_value) tb.put_str("uint64 ");
  else tb.put_str("void ");
  tb.put_bytes(norm_name, norm_len);
  tb.put_char('(');
  if (int_param_count == 0u && stack_arg_count == 0u && fp_param_count == 0u && !ctx.has_sret_x8 && !ctx.has_swift_self && !ctx.has_swift_error && !ctx.has_swift_async) {
    tb.put_str("void");
  } else {
    bool first = true;
    for (uint32_t r = 0u; r < int_param_count; ++r) {
      if (!first) tb.put_str(", ");
      tb.put_str("uint64 a");
      tb.put_u64_dec(r + 1u);
      first = false;
    }
    for (uint32_t s = 0u; s < stack_arg_count; ++s) {
      if (!first) tb.put_str(", ");
      tb.put_str("uint64 a");
      tb.put_u64_dec(9u + s);
      first = false;
    }
    for (uint32_t r = 0u; r < fp_param_count; ++r) {
      if (!first) tb.put_str(", ");
      const bool is_s = ((orig_fp_param_single_mask & (1u << r)) != 0u);
      tb.put_str(is_s ? "float fa" : "double fa");
      tb.put_u64_dec(r + 1u);
      first = false;
    }
    if (ctx.has_sret_x8) {
      if (!first) tb.put_str(", ");
      tb.put_str("void *sret");
      first = false;
    }
    if (ctx.has_swift_self) {
      if (!first) tb.put_str(", ");
      tb.put_str("uint64 swift_self");
      first = false;
    }
    if (ctx.has_swift_error) {
      if (!first) tb.put_str(", ");
      tb.put_str("uint64 swift_error");
      first = false;
    }
    if (ctx.has_swift_async) {
      if (!first) tb.put_str(", ");
      tb.put_str("uint64 swift_async");
      first = false;
    }
  }
  tb.put_str(")\n{\n");

  // Snapshot local declaration flags on stack before work_arena.restore() can reuse ctx storage.
  const bool orig_uses_nzcv = ctx.uses_nzcv;
  const bool orig_uses_sw_idx = ctx.uses_sw_idx;
  const bool orig_uses_sp = ctx.uses_sp;
  uint64_t stack_frame_size = 4096ULL;
  if (orig_uses_sp) {
    uint64_t reg_val[31] = {};
    bool reg_valid[31] = {};
    uint64_t cur_alloc = 0ULL;
    uint64_t max_alloc = 0ULL;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (is_label && is_label[i] != 0u) {
        for (uint32_t r = 0u; r < 31u; ++r) reg_valid[r] = false;
      }
      const uint32_t w = words[i];
      // MOVZ / MOVK into scratch register
      if ((w & 0x7F800000u) == 0x52800000u) {
        const bool is64 = ((w >> 31u) & 1u) != 0u;
        const uint32_t hw = (w >> 21u) & 3u;
        const uint32_t rd = w & 31u;
        if (rd < 31u && (is64 || hw < 2u)) {
          reg_val[rd] = static_cast<uint64_t>((w >> 5u) & 0xFFFFu) << (hw * 16u);
          reg_valid[rd] = true;
        }
        continue;
      }
      if ((w & 0x7F800000u) == 0x72800000u) {
        const bool is64 = ((w >> 31u) & 1u) != 0u;
        const uint32_t hw = (w >> 21u) & 3u;
        const uint32_t rd = w & 31u;
        if (rd < 31u && reg_valid[rd] && (is64 || hw < 2u)) {
          const uint32_t shift = hw * 16u;
          reg_val[rd] = (reg_val[rd] & ~(0xFFFFULL << shift)) | (static_cast<uint64_t>((w >> 5u) & 0xFFFFu) << shift);
          if (!is64) reg_val[rd] &= 0xFFFFFFFFULL;
        }
        continue;
      }
      constexpr uint64_t kMaxFrame = 16ULL * 1024ULL * 1024ULL;
      auto sat_add_alloc = [&](uint64_t d) {
        cur_alloc = (d >= kMaxFrame || cur_alloc >= kMaxFrame - d) ? kMaxFrame : (cur_alloc + d);
        if (cur_alloc > max_alloc) max_alloc = cur_alloc;
      };
      // SUB / ADD (extended register): sub sp, sp, xM / add sp, sp, xM
      if ((w & 0xBFE003FFu) == 0x8B2003FFu) {
        const bool is_sub = ((w >> 30u) & 1u) != 0u;
        const uint32_t rm = (w >> 16u) & 31u;
        const uint32_t opt = (w >> 13u) & 7u;
        const uint32_t imm3 = (w >> 10u) & 7u;
        if (rm < 31u && reg_valid[rm] && imm3 <= 4u && (opt == 2u || opt == 3u)) {
          const uint64_t base_v = (opt == 2u) ? (reg_val[rm] & 0xFFFFFFFFULL) : reg_val[rm];
          const uint64_t delta = (base_v >= (kMaxFrame >> imm3)) ? kMaxFrame : (base_v << imm3);
          if (is_sub) {
            sat_add_alloc(delta);
          } else {
            cur_alloc = (cur_alloc > delta) ? (cur_alloc - delta) : 0ULL;
          }
        }
        continue;
      }
      // SUB / ADD (immediate): sub sp, sp, #imm / add sp, sp, #imm
      if ((w & 0xBF8003FFu) == 0x910003FFu) {
        const bool is_sub = ((w >> 30u) & 1u) != 0u;
        const uint32_t sh = (w >> 22u) & 1u;
        const uint64_t imm = static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
        if (is_sub) {
          sat_add_alloc(imm);
        } else {
          cur_alloc = (cur_alloc > imm) ? (cur_alloc - imm) : 0ULL;
        }
        continue;
      }
      // Pre-indexed STP / post-indexed LDP on SP
      if ((w & 0x3A000000u) == 0x28000000u && (((w >> 5u) & 31u) == 31u)) {
        const uint32_t mode = (w >> 23u) & 3u;
        if (mode == 1u || mode == 3u) {
          const uint32_t opc = (w >> 30u) & 3u;
          const bool is_fp = ((w >> 26u) & 1u) != 0u;
          const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
          const int64_t scale = is_fp ? static_cast<int64_t>(4u << opc) : ((opc == 2u) ? 8LL : 4LL);
          const int64_t disp = imm7 * scale;
          if (disp < 0LL) {
            sat_add_alloc(static_cast<uint64_t>(-disp));
          } else if (disp > 0LL) {
            const uint64_t d = static_cast<uint64_t>(disp);
            cur_alloc = (cur_alloc > d) ? (cur_alloc - d) : 0ULL;
          }
        }
        continue;
      }
      // Calls clobber caller-saved x0..x18
      if ((w & 0xFC000000u) == 0x94000000u || (w & 0xFFFFFC1Fu) == 0xD63F0000u) {
        for (uint32_t r = 0u; r < 19u; ++r) reg_valid[r] = false;
        continue;
      }
      const uint32_t rd = w & 31u;
      if (rd < 31u) reg_valid[rd] = false;
    }
    if (max_alloc > 3072ULL) {
      constexpr uint64_t kMaxFrame = 16ULL * 1024ULL * 1024ULL;
      if (max_alloc >= kMaxFrame - 1039ULL) {
        stack_frame_size = kMaxFrame;
      } else {
        const uint64_t padded = (max_alloc + 1024ULL + 15ULL) & ~15ULL;
        stack_frame_size = (padded < kMaxFrame) ? padded : kMaxFrame;
      }
    }
  }
  const uint32_t orig_gpr_used = ctx.gpr_used;
  const uint32_t orig_gpr_narrow_u32 = ctx.gpr_narrow_u32;
  const uint32_t orig_gpr_narrow_i32 = ctx.gpr_narrow_i32;
  const uint32_t orig_fp_used = ctx.fp_used;
  const uint32_t orig_q_used = ctx.q_used;
  const bool orig_has_sret_x8 = ctx.has_sret_x8;
  const bool orig_has_swift_self = ctx.has_swift_self;
  const bool orig_has_swift_error = ctx.has_swift_error;
  const bool orig_has_swift_async = ctx.has_swift_async;

  // Local declarations (grouped zero-init scratch x8..x30, 4 per line).
  auto emit_local_decls = [&](TextBuf& dst, bool emit_nzcv, uint32_t gpr_mask, uint32_t fp_mask, uint32_t q_mask) {
    if (emit_nzcv) {
      dst.put_str("    uint32_t __hex_nzcv = 0;\n");
    }
    if (cc_snap_count > 0u) {
      uint32_t cgrp = 0u;
      for (uint32_t c = 0u; c < cc_snap_count; ++c) {
        if (cgrp == 0u) dst.put_str("    int __cc_");
        else dst.put_str(", __cc_");
        dst.put_u64_dec(c);
        dst.put_str(" = 0");
        if (++cgrp == 8u) {
          dst.put_str(";\n");
          cgrp = 0u;
        }
      }
      if (cgrp > 0u) dst.put_str(";\n");
    }
    if (orig_uses_sw_idx) {
      dst.put_str("    uint64_t __hex_sw_idx = 0;\n");
    }
    if (sp_promo.escaped_const_frame) {
      dst.put_str("    uint8_t stack_buf[");
      dst.put_u64_dec(sp_promo.escaped_frame_size);
      dst.put_str("] = {0};\n");
    } else if (orig_uses_sp && sp_promo.alloca_split_active) {
      dst.put_str("    uint64 sp = 0;\n");
    } else if (orig_uses_sp) {
      const uint64_t stack_arg_bytes = (stack_arg_count > 0u)
          ? (((static_cast<uint64_t>(stack_arg_count) * 8ULL) + 15ULL) & ~15ULL)
          : 0ULL;
      dst.put_str("    uint8_t __hex_stack_frame[");
      dst.put_u64_dec(stack_frame_size + stack_arg_bytes);
      dst.put_str("] = {0};\n");
      if (stack_arg_bytes > 0ULL) {
        dst.put_str("    uint64 sp = (uintptr_t)(__hex_stack_frame + ");
        dst.put_u64_dec(stack_frame_size);
        dst.put_str(");\n");
        for (uint32_t s = 0u; s < stack_arg_count; ++s) {
          if ((sp_promo.live_in_stack_arg_mask & (1u << s)) == 0u) continue;
          const int64_t arg_off = static_cast<int64_t>(s) * 8LL;
          bool is_promoted = false;
          if (sp_promo.active) {
            for (uint32_t k = 0u; k < sp_promo.slot_count; ++k) {
              if (!sp_promo.slots[k].conflicted && sp_promo.slots[k].canon_off == arg_off) {
                is_promoted = true;
                break;
              }
            }
          }
          if (is_promoted) continue;
          if (s == 0u) {
            dst.put_str("    *(uint64_t*)sp = a9;\n");
          } else {
            dst.put_str("    *(uint64_t*)(sp + ");
            dst.put_u64_dec(static_cast<uint64_t>(arg_off));
            dst.put_str(") = a");
            dst.put_u64_dec(9u + s);
            dst.put_str(";\n");
          }
        }
      } else {
        dst.put_str("    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));\n");
      }
    }
    if (sp_promo.active) {
      for (uint32_t s = 0u; s < sp_promo.slot_count; ++s) {
        if (sp_promo.slots[s].conflicted || sp_promo.slots[s].is_callee_save_spill) continue;
        if (sp_promo.slots[s].is_fp) {
          if (sp_promo.slots[s].width == 16u) {
            dst.put_str("    uint128 ");
            emit_local_sp_name(dst, sp_promo.slots[s].slot_id);
            dst.put_str(" = 0;\n");
          } else {
            dst.put_str(sp_promo.slots[s].width == 4u ? "    float " : "    double ");
            emit_local_sp_name(dst, sp_promo.slots[s].slot_id);
            if (sp_promo.slots[s].live_in_arg) {
              const uint32_t arg_num = 9u + static_cast<uint32_t>(sp_promo.slots[s].canon_off >> 3u);
              dst.put_str(sp_promo.slots[s].width == 4u ? " = __hex_u32_to_f32((uint32_t)a" : " = __hex_u64_to_f64((uint64_t)a");
              dst.put_u64_dec(arg_num);
              dst.put_str(");\n");
            } else {
              dst.put_str(sp_promo.slots[s].width == 4u ? " = 0.0f;\n" : " = 0.0;\n");
            }
          }
        } else {
          if (sp_promo.slots[s].width == 1u) dst.put_str("    uint8_t ");
          else if (sp_promo.slots[s].width == 2u) dst.put_str("    uint16_t ");
          else if (sp_promo.slots[s].width == 4u) dst.put_str("    uint32_t ");
          else dst.put_str("    uint64 ");
          emit_local_sp_name(dst, sp_promo.slots[s].slot_id);
          if (sp_promo.slots[s].live_in_arg) {
            const uint32_t arg_num = 9u + static_cast<uint32_t>(sp_promo.slots[s].canon_off >> 3u);
            if (sp_promo.slots[s].width == 1u) dst.put_str(" = (uint8_t)a");
            else if (sp_promo.slots[s].width == 2u) dst.put_str(" = (uint16_t)a");
            else if (sp_promo.slots[s].width == 4u) dst.put_str(" = (uint32_t)a");
            else dst.put_str(" = a");
            dst.put_u64_dec(arg_num);
            dst.put_str(";\n");
          } else {
            dst.put_str(" = 0;\n");
          }
        }
      }
    }
    for (uint32_t r = 0u; r < 8u; ++r) {
      const uint32_t bit = 1u << r;
      if ((gpr_mask & bit) != 0u) {
        if ((orig_gpr_narrow_i32 & bit) != 0u) dst.put_str("    int32_t x");
        else if ((orig_gpr_narrow_u32 & bit) != 0u) dst.put_str("    uint32_t x");
        else dst.put_str("    uint64 x");
        dst.put_u64_dec(r);
        if (r < int_param_count) {
          dst.put_str(" = a");
          dst.put_u64_dec(r + 1u);
        } else {
          dst.put_str(" = 0");
        }
        dst.put_str(";\n");
      }
    }
    auto emit_gpr_group = [&](uint32_t mask, const char* type_pfx) {
      uint32_t grp = 0u;
      for (uint32_t r = 8u; r < 31u; ++r) {
        if ((mask & (1u << r)) != 0u) {
          if (grp == 0u) dst.put_str(type_pfx);
          else dst.put_str(", x");
          dst.put_u64_dec(r);
          if (r == 8u && orig_has_sret_x8) dst.put_str(" = (uintptr_t)sret");
          else if (r == 20u && orig_has_swift_self) dst.put_str(" = swift_self");
          else if (r == 21u && orig_has_swift_error) dst.put_str(" = swift_error");
          else if (r == 22u && orig_has_swift_async) dst.put_str(" = swift_async");
          else dst.put_str(" = 0");
          if (++grp == 4u) {
            dst.put_str(";\n");
            grp = 0u;
          }
        }
      }
      if (grp > 0u) dst.put_str(";\n");
    };
    const uint32_t gpr_u64_hi = gpr_mask & ~(orig_gpr_narrow_u32 | orig_gpr_narrow_i32);
    emit_gpr_group(gpr_u64_hi, "    uint64 x");
    emit_gpr_group(gpr_mask & orig_gpr_narrow_u32, "    uint32_t x");
    emit_gpr_group(gpr_mask & orig_gpr_narrow_i32, "    int32_t x");
    for (uint32_t r = 0u; r < 32u; ++r) {
      if ((fp_mask & (1u << r)) != 0u) {
        dst.put_str("    double d");
        dst.put_u64_dec(r);
        if (r < fp_param_count) {
          dst.put_str(" = fa");
          dst.put_u64_dec(r + 1u);
        } else {
          dst.put_str(" = 0.0");
        }
        dst.put_str(";\n");
      }
    }
    for (uint32_t r = 0u; r < 32u; ++r) {
      if ((q_mask & (1u << r)) != 0u) {
        dst.put_str("    uint128 q");
        dst.put_u64_dec(r);
        if (r < fp_param_count && ((orig_live_in_fp0 & (1u << r)) != 0u)) {
          if ((orig_fp_param_single_mask & (1u << r)) != 0u) {
            dst.put_str(" = (uint128)__hex_f32_to_u32(fa");
            dst.put_u64_dec(r + 1u);
            dst.put_str(");\n");
          } else {
            dst.put_str(" = (uint128)__hex_f64_to_u64(fa");
            dst.put_u64_dec(r + 1u);
            dst.put_str(");\n");
          }
        } else {
          dst.put_str(" = 0;\n");
        }
      }
    }
  };
  const uint32_t decls_start_off = tb.len;
  const uint32_t decls_start_line = tb.line_no;
  emit_local_decls(tb, ctx.uses_nzcv, ctx.gpr_used, ctx.fp_used, ctx.q_used);

  // Pass 2: Emit C body statements.
  const uint32_t body_start_off = tb.len;
  const uint32_t body_start_line = tb.line_no;
  for (uint32_t r = 0u; r < 31u; ++r) { ctx.adrp_valid[r] = false; ctx.saved_adrp_valid[r] = false; ctx.adrp_consumed[r] = false; ctx.adrp_def_idx[r] = 0u; ctx.adrp_consume_idx[r] = 0u; }
  ctx.x1_read_since_write = false;
  ctx.x1_def_before_ret = false;
  ctx.clear_adrp_slots();
  ctx.fp_reg_is_f32 = orig_fp_param_single_mask;
  cmp = ctx.uses_nzcv ? make_nzcv_cmp(false) : CmpState{};
  CmpState pending_cmp{};
  CmpState ccmp_outer_storage[8];
  uint32_t ccmp_depth = 0u;
  uint32_t pending_consumer = 0u;
  bool has_pending_cmp = false;
  bool pending_label = false;
  for (uint32_t i = 0u; i < word_count; ++i) {
    const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
    if (is_label[i] != 0u) {
      has_pending_cmp = false;
      ccmp_depth = 0u;
      ctx.x1_def_before_ret = false;
      const uint32_t pw = (i > 0u) ? words[i - 1u] : 0u;
      const bool after_term = (i > 0u) && (((pw & 0xFFFFFC1Fu) == 0xD65F0000u) || pw == 0xD65F0BFFu || pw == 0xD65F0FFFu || ((pw & 0xFC000000u) == 0x14000000u));
      for (uint32_t r = 0u; r < 31u; ++r) {
        const bool can_restore = after_term && !has_back_edge[i] &&
            min_pred_idx[i] != 0xFFFFFFFFu &&
            ctx.saved_adrp_valid[r] &&
            ctx.adrp_def_idx[r] < min_pred_idx[i] &&
            (!ctx.adrp_consumed[r] || ctx.adrp_consume_idx[r] > max_pred_idx[i]);
        if (can_restore) {
          ctx.adrp_valid[r] = true;
          ctx.adrp_page[r] = ctx.saved_adrp_page[r];
          ctx.adrp_consumed[r] = false;
        } else {
          ctx.adrp_valid[r] = false;
          if (has_back_edge[i] || min_pred_idx[i] == 0xFFFFFFFFu || ctx.adrp_def_idx[r] >= min_pred_idx[i]) {
            ctx.saved_adrp_valid[r] = false;
          }
        }
      }
      tb.put_str("loc_");
      tb.put_u64_hex(pc, true);
      tb.put_str(":\n");
      pending_label = true;
    }
    if (skip_insn[i] != 0u) continue;
    if (!has_pending_cmp) {
      uint32_t llsc_n = 0u;
      if (try_emit_llsc_atomic_loop(words, word_count, i, base_addr, is_label, ctx, true, &tb, &llsc_n)) {
        pending_label = false;
        i += llsc_n - 1u;
        continue;
      }
    }
    bool consumed_pending = false;
    if (xblk_cons_cond && xblk_cons_cond[i] != 0xFFu) {
      cmp = make_snap_cmp(xblk_cons_id[i], xblk_cons_cond[i]);
      consumed_pending = true;
    } else if (has_pending_cmp && i <= pending_consumer) {
      uint32_t dummy_cond = 0u;
      if (i == pending_consumer) {
        cmp = pending_cmp;
        has_pending_cmp = false;
        consumed_pending = true;
      } else if (try_get_fusable_consumer_cond(words[i], pc, base_addr, word_count, &dummy_cond)) {
        cmp = pending_cmp;
        consumed_pending = true;
      }
    }
    // Signed divide-by-2^k peephole (Idioms A1: CMP+CSINC+ASR#1, A2: ADD+CMP/CMP+ADD+CSEL+ASR#k, B: ASR#(w-1)+ADD(LSR)+ASR#k)
    if (!has_pending_cmp && !consumed_pending) {
      auto is_temp_dead_after = [&](uint32_t reg, uint32_t keep_dst, uint32_t after_idx) -> bool {
        if (reg == keep_dst || reg >= 31u) return true;
        for (uint32_t k = after_idx + 1u; k < word_count; ++k) {
          if (is_label[k] != 0u) return false;
          const uint32_t kw = words[k];
          if ((kw & 0xFFFFFC1Fu) == 0xD65F0000u || kw == 0xD65F0BFFu || kw == 0xD65F0FFFu) {
            return reg != 0u;
          }
          if (is_control_flow_or_call(kw)) return false;
          if ((kw & 0x1F800000u) == 0x12800000u && ((kw >> 29u) & 3u) != 3u && (kw & 31u) == reg) return true;
          if ((kw & 0x1F800000u) == 0x11000000u && ((kw >> 29u) & 1u) == 0u && (kw & 31u) == reg && ((kw >> 5u) & 31u) != reg) return true;
          if ((kw & 0x3B000000u) == 0x39000000u && ((kw >> 26u) & 1u) == 0u && ((kw >> 22u) & 3u) != 0u && (kw & 31u) == reg && ((kw >> 5u) & 31u) != reg) return true;
          return false;
        }
        return false;
      };
      auto match_cmp_zero = [&](uint32_t w_cmp, bool* out_is64, uint32_t* out_r) -> bool {
        if ((w_cmp & 0x7F80001Fu) != 0x7100001Fu) return false;
        const uint32_t imm12 = (w_cmp >> 10u) & 0xFFFu;
        const uint32_t rn = (w_cmp >> 5u) & 31u;
        if (imm12 != 0u || rn >= 31u) return false;
        *out_is64 = ((w_cmp >> 31u) & 1u) != 0u;
        *out_r = rn;
        return true;
      };
      auto match_asr_imm = [&](uint32_t w_asr, bool want64, uint32_t* out_rd, uint32_t* out_rn, uint32_t* out_k) -> bool {
        if ((w_asr & 0x7F800000u) != 0x13000000u) return false;
        const bool is64 = ((w_asr >> 31u) & 1u) != 0u;
        const uint32_t N = (w_asr >> 22u) & 1u;
        if (is64 != want64 || N != (want64 ? 1u : 0u)) return false;
        const uint32_t immr = (w_asr >> 16u) & 0x3Fu;
        const uint32_t imms = (w_asr >> 10u) & 0x3Fu;
        const uint32_t width = want64 ? 64u : 32u;
        if (imms != width - 1u || immr == 0u || immr >= width) return false;
        const uint32_t rd = w_asr & 31u;
        const uint32_t rn = (w_asr >> 5u) & 31u;
        if (rd >= 31u || rn >= 31u) return false;
        *out_rd = rd;
        *out_rn = rn;
        *out_k = immr;
        return true;
      };

      bool div2k_matched = false;
      bool div2k_is64 = false;
      uint32_t div2k_r = 0u, div2k_d = 0u, div2k_k = 0u, div2k_len = 0u;

      // Idiom A1: CMP r, #0 ; CSINC t, r, r, GE/PL ; ASR d, t, #1
      if (i + 2u < word_count && is_label[i + 1u] == 0u && is_label[i + 2u] == 0u &&
          fuse_cmp_dist && fuse_cmp_dist[i] == 1u) {
        bool c64 = false;
        uint32_t r = 0u;
        if (match_cmp_zero(words[i], &c64, &r)) {
          const uint32_t w1 = words[i + 1u];
          if ((w1 & 0x7FE00C00u) == 0x1A800400u && (((w1 >> 31u) & 1u) != 0u) == c64) {
            const uint32_t cond = (w1 >> 12u) & 0xFu;
            const uint32_t rn1 = (w1 >> 5u) & 31u;
            const uint32_t rm1 = (w1 >> 16u) & 31u;
            const uint32_t t = w1 & 31u;
            if ((cond == 0xAu || cond == 0x5u) && rn1 == r && rm1 == r && t < 31u) {
              uint32_t d = 0u, asr_rn = 0u, k = 0u;
              if (match_asr_imm(words[i + 2u], c64, &d, &asr_rn, &k) &&
                  asr_rn == t && k == 1u && is_temp_dead_after(t, d, i + 2u)) {
                div2k_matched = true;
                div2k_is64 = c64;
                div2k_r = r;
                div2k_d = d;
                div2k_k = 1u;
                div2k_len = 3u;
              }
            }
          }
        }
      }

      // Idiom A2: (ADD t, r, #bias ; CMP r, #0) or (CMP r, #0 ; ADD t, r, #bias) ; CSEL t2, ... ; ASR d, t2, #k
      if (!div2k_matched && i + 3u < word_count &&
          is_label[i + 1u] == 0u && is_label[i + 2u] == 0u && is_label[i + 3u] == 0u) {
        for (int order = 0; order < 2 && !div2k_matched; ++order) {
          const uint32_t idx_cmp = (order == 0) ? (i + 1u) : i;
          const uint32_t idx_add = (order == 0) ? i : (i + 1u);
          const uint32_t want_dist = (order == 0) ? 1u : 2u;
          if (!fuse_cmp_dist || fuse_cmp_dist[idx_cmp] != want_dist) continue;
          bool c64 = false;
          uint32_t r = 0u;
          if (!match_cmp_zero(words[idx_cmp], &c64, &r)) continue;
          const uint32_t wa = words[idx_add];
          if ((wa & 0x7F800000u) != 0x11000000u || (((wa >> 31u) & 1u) != 0u) != c64) continue;
          const uint32_t t = wa & 31u;
          const uint32_t add_rn = (wa >> 5u) & 31u;
          const uint32_t sh = (wa >> 22u) & 1u;
          const uint64_t bias = static_cast<uint64_t>((wa >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
          if (t >= 31u || t == r || add_rn != r || bias == 0ULL) continue;
          const uint32_t w2 = words[i + 2u];
          if ((w2 & 0x7FE00C00u) != 0x1A800000u || (((w2 >> 31u) & 1u) != 0u) != c64) continue;
          const uint32_t cond = (w2 >> 12u) & 0xFu;
          const uint32_t rn2 = (w2 >> 5u) & 31u;
          const uint32_t rm2 = (w2 >> 16u) & 31u;
          const uint32_t t2 = w2 & 31u;
          const bool pol_ok = ((cond == 0xBu || cond == 0x4u) && rn2 == t && rm2 == r) ||
                              ((cond == 0xAu || cond == 0x5u) && rn2 == r && rm2 == t);
          if (!pol_ok || t2 >= 31u) continue;
          uint32_t d = 0u, asr_rn = 0u, k = 0u;
          const uint32_t max_k = c64 ? 62u : 30u;
          if (match_asr_imm(words[i + 3u], c64, &d, &asr_rn, &k) &&
              asr_rn == t2 && k >= 1u && k <= max_k &&
              bias == ((1ULL << k) - 1ULL) &&
              is_temp_dead_after(t, d, i + 3u) &&
              is_temp_dead_after(t2, d, i + 3u)) {
            div2k_matched = true;
            div2k_is64 = c64;
            div2k_r = r;
            div2k_d = d;
            div2k_k = k;
            div2k_len = 4u;
          }
        }
      }

      // Idiom B: ASR t, r, #(w-1) ; ADD t2, r, t, LSR #(w-k) ; ASR d, t2, #k
      if (!div2k_matched && i + 2u < word_count && is_label[i + 1u] == 0u && is_label[i + 2u] == 0u) {
        const bool is64 = ((words[i] >> 31u) & 1u) != 0u;
        const uint32_t width = is64 ? 64u : 32u;
        uint32_t t = 0u, r = 0u, sh0 = 0u;
        if (match_asr_imm(words[i], is64, &t, &r, &sh0) && sh0 == width - 1u && t != r) {
          const uint32_t w1 = words[i + 1u];
          if ((w1 & 0x7FE00000u) == 0x0B400000u && (((w1 >> 31u) & 1u) != 0u) == is64) {
            const uint32_t t2 = w1 & 31u;
            const uint32_t rn1 = (w1 >> 5u) & 31u;
            const uint32_t rm1 = (w1 >> 16u) & 31u;
            const uint32_t lsr_sh = (w1 >> 10u) & 0x3Fu;
            if (t2 < 31u && rn1 == r && rm1 == t && lsr_sh > 0u && lsr_sh < width) {
              const uint32_t want_k = width - lsr_sh;
              uint32_t d = 0u, asr_rn = 0u, k = 0u;
              if (match_asr_imm(words[i + 2u], is64, &d, &asr_rn, &k) &&
                  asr_rn == t2 && k == want_k && k >= 1u && k <= (width - 2u) &&
                  is_temp_dead_after(t, d, i + 2u) &&
                  is_temp_dead_after(t2, d, i + 2u)) {
                div2k_matched = true;
                div2k_is64 = is64;
                div2k_r = r;
                div2k_d = d;
                div2k_k = k;
                div2k_len = 3u;
              }
            }
          }
        }
      }

      if (div2k_matched) {
        tb.record_line(pc);
        tb.put_str("    ");
        tb.put_reg_x(div2k_d);
        tb.put_str(" = ");
        if (!div2k_is64) {
          const bool elide_outer = ctx.is_gpr_i32(div2k_d);
          if (!elide_outer) tb.put_str("(uint32_t)(");
          emit_reg_as(tb, &ctx, div2k_r, 32u, true);
          tb.put_str(" / ");
          tb.put_u64_dec(1ULL << div2k_k);
          if (!elide_outer) tb.put_char(')');
        } else {
          tb.put_str("(uint64)((int64_t)");
          tb.put_reg_x(div2k_r);
          tb.put_str(" / ");
          tb.put_u64_dec(1ULL << div2k_k);
          tb.put_str("LL)");
        }
        tb.put_str(";\n");
        ctx.clear_adrp(div2k_d);
        pending_label = false;
        has_pending_cmp = false;
        ccmp_depth = 0u;
        i += div2k_len - 1u;
        if (tb.overflow) return HEX_ERR_OOM;
        continue;
      }
    }
    if (fuse_ccmp && fuse_ccmp[i] != 0u && i + static_cast<uint32_t>(fuse_ccmp[i]) < word_count) {
      CmpState inner_cmp{};
      uint32_t outer_cond = 0u;
      uint32_t nzcv_imm = 0u;
      if (try_decode_ccmp(words[i], &inner_cmp, &outer_cond, &nzcv_imm)) {
        const uint32_t dist = static_cast<uint32_t>(fuse_ccmp[i]);
        if (fuse_snap_cond[i] != 0xFFu) {
          const uint32_t sc = static_cast<uint32_t>(fuse_snap_cond[i]);
          const uint32_t sid = static_cast<uint32_t>(fuse_snap_id[i]);
          const bool else_val = eval_nzcv_imm(nzcv_imm, sc);
          tb.record_line(pc);
          tb.put_str("    __cc_");
          tb.put_u64_dec(sid);
          tb.put_str(" = (");
          if (else_val) {
            tb.put_char('!');
            emit_cond_expr(tb, outer_cond, cmp, &ctx);
            tb.put_str(" || ");
          } else {
            emit_cond_expr(tb, outer_cond, cmp, &ctx);
            tb.put_str(" && ");
          }
          emit_cond_expr(tb, sc, inner_cmp, &ctx);
          tb.put_str(");\n");
          pending_label = false;
          ccmp_depth = 0u;
          pending_cmp = make_snap_cmp(sid, sc);
          pending_consumer = i + dist;
          has_pending_cmp = true;
          cmp = ctx.uses_nzcv ? make_nzcv_cmp(false) : CmpState{};
          if (tb.overflow) return HEX_ERR_OOM;
          continue;
        }
        uint32_t consumer_cond = 0u;
        const uint64_t next_pc = base_addr + static_cast<uint64_t>(i + dist) * 4ULL;
        if (ccmp_depth < 8u &&
            try_get_fusable_consumer_cond(words[i + dist], next_pc, base_addr, word_count, &consumer_cond)) {
          ccmp_outer_storage[ccmp_depth] = cmp;
          inner_cmp.is_ccmp = true;
          inner_cmp.ccmp_else_val = eval_nzcv_imm(nzcv_imm, consumer_cond);
          inner_cmp.ccmp_outer_cond = outer_cond;
          inner_cmp.ccmp_outer = &ccmp_outer_storage[ccmp_depth];
          ++ccmp_depth;
          pending_cmp = inner_cmp;
          pending_consumer = i + dist;
          has_pending_cmp = true;
          cmp = ctx.uses_nzcv ? make_nzcv_cmp(false) : CmpState{};
          continue;
        }
      }
    }
    if ((fuse_cmp_dist && fuse_cmp_dist[i] != 0u) || (xblk_prod_cond && xblk_prod_cond[i] != 0xFFu)) {
      const bool keep_nzcv = (!fuse_cmp_dist || fuse_cmp_dist[i] == 0u) &&
          xblk_prod_keep_nzcv && xblk_prod_keep_nzcv[i] != 0u;
      CmpState fcmp{};
      CmpState pre_cmp{};
      if (try_decode_fusable_cmp(words[i], &fcmp)) {
        ccmp_depth = 0u;
        if (xblk_prod_cond && xblk_prod_cond[i] != 0xFFu) {
          tb.record_line(pc);
          tb.put_str("    __cc_");
          tb.put_u64_dec(xblk_prod_id[i]);
          tb.put_str(" = ");
          emit_cond_expr(tb, xblk_prod_cond[i], fcmp, &ctx);
          tb.put_str(";\n");
          pending_label = false;
        }
        if (fuse_cmp_dist && fuse_cmp_dist[i] != 0u) {
          if (fuse_snap_cond[i] != 0xFFu) {
            const uint32_t sc = static_cast<uint32_t>(fuse_snap_cond[i]);
            const uint32_t sid = static_cast<uint32_t>(fuse_snap_id[i]);
            tb.record_line(pc);
            tb.put_str("    __cc_");
            tb.put_u64_dec(sid);
            tb.put_str(" = ");
            emit_cond_expr(tb, sc, fcmp, &ctx);
            tb.put_str(";\n");
            pending_label = false;
            pending_cmp = make_snap_cmp(sid, sc);
          } else {
            pending_cmp = fcmp;
          }
          pending_consumer = i + static_cast<uint32_t>(fuse_cmp_dist[i]);
          has_pending_cmp = true;
        }
        if (tb.overflow) return HEX_ERR_OOM;
        if (!keep_nzcv) continue;
      } else {
        bool addsub_zn_only = false;
        if (try_decode_fusable_addsub(words[i], &fcmp, &addsub_zn_only, &pre_cmp)) {
          ccmp_depth = 0u;
          const uint32_t before_len = tb.len;
          if (xblk_prod_cond && xblk_prod_cond[i] != 0xFFu) {
            tb.record_line(pc);
            tb.put_str("    __cc_");
            tb.put_u64_dec(xblk_prod_id[i]);
            tb.put_str(" = ");
            emit_cond_expr(tb, xblk_prod_cond[i], pre_cmp, &ctx);
            tb.put_str(";\n");
            pending_label = false;
          }
          if (fuse_cmp_dist && fuse_cmp_dist[i] != 0u) {
            if (fuse_snap_cond[i] != 0xFFu) {
              const uint32_t sc = static_cast<uint32_t>(fuse_snap_cond[i]);
              const uint32_t sid = static_cast<uint32_t>(fuse_snap_id[i]);
              tb.record_line(pc);
              tb.put_str("    __cc_");
              tb.put_u64_dec(sid);
              tb.put_str(" = ");
              emit_cond_expr(tb, sc, pre_cmp, &ctx);
              tb.put_str(";\n");
              pending_label = false;
              pending_cmp = make_snap_cmp(sid, sc);
            } else {
              pending_cmp = fcmp;
            }
            pending_consumer = i + static_cast<uint32_t>(fuse_cmp_dist[i]);
            has_pending_cmp = true;
          }
          if (!keep_nzcv) {
            emit_fused_addsub_clean(words[i], pc, ctx, tb);
            if (tb.len > before_len) pending_label = false;
            if (tb.overflow) return HEX_ERR_OOM;
            continue;
          }
          if (tb.overflow) return HEX_ERR_OOM;
        }
      }
    }
    // Strict magic constant division recovery (32/64-bit signed/unsigned, with exact verification).
    {
      uint32_t magic_last = i;
      if (try_emit_magic_div_seq(words, word_count, i, base_addr, is_label,
                                 has_pending_cmp, pending_consumer, ctx, tb, &magic_last)) {
        pending_label = false;
        if (consumed_pending) {
          cmp = ctx.uses_nzcv ? make_nzcv_cmp(false) : CmpState{};
        }
        if (tb.overflow) return HEX_ERR_OOM;
        i = magic_last;
        continue;
      }
    }
    // Fold adjacent MOVZ/MOVN + MOVK sequence targeting the same register and width.
    {
      const uint32_t w = words[i];
      const uint32_t opc = (w >> 29u) & 3u;
      if ((w & 0x1F800000u) == 0x12800000u && (opc == 0u || opc == 2u)) {
        const uint32_t rd = w & 31u;
        const bool is64 = ((w >> 31u) & 1u) != 0u;
        const uint32_t hw = (w >> 21u) & 3u;
        if (rd < 31u && (is64 || hw < 2u)) {
          const uint64_t imm16 = static_cast<uint64_t>((w >> 5u) & 0xFFFFu);
          uint64_t val = imm16 << (hw * 16u);
          if (opc == 0u) val = ~val;
          if (!is64) val &= 0xFFFFFFFFULL;
          uint32_t j = i + 1u;
          while (j < word_count && is_label[j] == 0u && (!has_pending_cmp || j != pending_consumer)) {
            const uint32_t wj = words[j];
            if ((wj & 0x1F800000u) != 0x12800000u || ((wj >> 29u) & 3u) != 3u) break;
            if ((wj & 31u) != rd) break;
            if ((((wj >> 31u) & 1u) != 0u) != is64) break;
            const uint32_t hw_j = (wj >> 21u) & 3u;
            if (!is64 && hw_j >= 2u) break;
            const uint64_t imm16_j = static_cast<uint64_t>((wj >> 5u) & 0xFFFFu);
            const uint32_t shift_j = hw_j * 16u;
            val = (val & ~(0xFFFFULL << shift_j)) | (imm16_j << shift_j);
            if (!is64) val &= 0xFFFFFFFFULL;
            ++j;
          }
          if (j > i + 1u) {
            tb.record_line(pc);
            tb.put_str("    ");
            tb.put_reg_x(rd);
            tb.put_str(" = ");
            tb.put_imm(val);
            tb.put_str(";\n");
            ctx.clear_adrp(rd);
            pending_label = false;
            if (consumed_pending) {
              cmp = ctx.uses_nzcv ? make_nzcv_cmp(false) : CmpState{};
            }
            if (tb.overflow) return HEX_ERR_OOM;
            i = j - 1u;
            continue;
          }
        }
      }
    }
    const uint32_t before_len = tb.len;
    if (ctx.jts) {
      for (uint32_t j = 0u; j < ctx.jt_count; ++j) {
        if (ctx.jts[j].resolved && ctx.jts[j].index_clobbered && ctx.jts[j].load_idx == i && ctx.jts[j].index_reg < 31u) {
          tb.put_str("    __hex_sw_idx = ");
          tb.put_str(ctx.jts[j].index_is32 ? "(uint64_t)(uint32_t)" : "(uint64_t)");
          tb.put_reg_x(ctx.jts[j].index_reg);
          tb.put_str(";\n");
          pending_label = false;
          break;
        }
      }
    }
    ctx.cur_insn_idx = i;
    process_insn(words[i], pc, base_addr, word_count, ctx, cmp, true, &tb);
    if (tb.len > before_len) pending_label = false;
    if (consumed_pending) {
      cmp = ctx.uses_nzcv ? make_nzcv_cmp(false) : CmpState{};
      if (!has_pending_cmp) ccmp_depth = 0u;
    }
    if (tb.overflow) return HEX_ERR_OOM;
  }
  if (pending_label) {
    tb.put_str("    (void)0;\n");
  }

  const char* fallback_ret = nullptr;
  if (ctx.returns_float) {
    fallback_ret = ((ctx.fp_used & 1u) != 0u) ? "    return (float)d0;\n" : "    return 0.0f;\n";
  } else if (ctx.returns_double) {
    fallback_ret = ((ctx.fp_used & 1u) != 0u) ? "    return d0;\n" : "    return 0.0;\n";
  } else if (ctx.returns_int32) {
    fallback_ret = ((ctx.gpr_used & 1u) != 0u) ? "    return (int32_t)x0;\n" : "    return 0;\n";
  } else if (ctx.returns_value) {
    fallback_ret = ((ctx.gpr_used & 1u) != 0u) ? "    return x0;\n" : "    return 0;\n";
  }
  if (&work_arena != &emit_arena) {
    work_arena.restore(work_entry_mark);
  }
  structurize_c_body(tb, body_start_off, body_start_line, base_addr, fallback_ret, work_arena, emit_arena);
  simplify_idempotent_casts_in_body(tb, body_start_off);
  fold_single_use_scratch_temps(tb, body_start_off, body_start_line, work_arena);

  // Post-structurize dead-local pruning: omit __hex_nzcv and unused zero-init scratch xN/dN.
  if (!tb.overflow && body_start_off < tb.len) {
    auto is_id_ch = [](char ch) -> bool {
      return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_';
    };
    bool body_uses_nzcv = false;
    uint32_t body_gpr_used = 0u;
    uint32_t body_fp_used = 0u;
    const char* bp = tb.data;
    const uint32_t blen = tb.len;
    for (uint32_t p = body_start_off; p < blen; ++p) {
      const char c = bp[p];
      if (!is_id_ch(c)) continue;
      if (p > body_start_off && is_id_ch(bp[p - 1u])) continue;
      if (c == '_' && p + 10u <= blen &&
          starts_with(bp + p, 10u, "__hex_nzcv", 10u) &&
          (p + 10u == blen || !is_id_ch(bp[p + 10u]))) {
        body_uses_nzcv = true;
      } else if ((c == 'x' || c == 'd') && p + 1u < blen && bp[p + 1u] >= '0' && bp[p + 1u] <= '9') {
        uint32_t reg = static_cast<uint32_t>(bp[p + 1u] - '0');
        uint32_t q = p + 2u;
        if (q < blen && bp[q] >= '0' && bp[q] <= '9') {
          reg = reg * 10u + static_cast<uint32_t>(bp[q] - '0');
          ++q;
        }
        if (q == blen || !is_id_ch(bp[q])) {
          if (c == 'x' && reg < 31u) body_gpr_used |= (1u << reg);
          else if (c == 'd' && reg < 32u) body_fp_used |= (1u << reg);
        }
      }
    }
    const bool keep_nzcv = orig_uses_nzcv && body_uses_nzcv;
    const uint32_t param_gpr_mask = ((int_param_count > 0u) ? ((1u << int_param_count) - 1u) : 0u) | (orig_has_sret_x8 ? (1u << 8u) : 0u);
    const uint32_t param_fp_mask = (fp_param_count > 0u) ? ((1u << fp_param_count) - 1u) : 0u;
    const uint32_t keep_gpr = orig_gpr_used & (body_gpr_used | param_gpr_mask);
    const uint32_t keep_fp = orig_fp_used & (body_fp_used | param_fp_mask);
    if (keep_nzcv != orig_uses_nzcv || keep_gpr != orig_gpr_used || keep_fp != orig_fp_used) {
      char decl_buf[8192];
      TextBuf decl_tb{decl_buf, sizeof(decl_buf), 0u, 1u, false, nullptr, 0u, 0u};
      emit_local_decls(decl_tb, keep_nzcv, keep_gpr, keep_fp, orig_q_used);
      const uint32_t old_decl_len = body_start_off - decls_start_off;
      const uint32_t old_decl_lines = body_start_line - decls_start_line;
      const uint32_t new_decl_lines = decl_tb.line_no - 1u;
      if (!decl_tb.overflow && decl_tb.len <= old_decl_len && new_decl_lines <= old_decl_lines) {
        const uint32_t removed_bytes = old_decl_len - decl_tb.len;
        const uint32_t delta_lines = old_decl_lines - new_decl_lines;
        if (decl_tb.len > 0u) {
          hex::mem_copy(tb.data + decls_start_off, decl_tb.data, decl_tb.len);
        }
        if (removed_bytes > 0u) {
          const uint32_t tail_len = tb.len - body_start_off;
          char* dst_tail = tb.data + decls_start_off + decl_tb.len;
          const char* src_tail = tb.data + body_start_off;
          for (uint32_t k = 0u; k < tail_len; ++k) dst_tail[k] = src_tail[k];
          tb.len -= removed_bytes;
          tb.data[tb.len] = '\0';
        }
        if (delta_lines > 0u) {
          tb.line_no -= delta_lines;
          for (uint32_t k = 0u; k < tb.lm_count; ++k) {
            if (tb.lm[k].line_no >= body_start_line) tb.lm[k].line_no -= delta_lines;
          }
        }
      }
    }
  }
  tb.put_str("}\n");
  if (!tb.overflow && fp_helper_line_len > 0u && decls_start_off > fp_helper_line_off + fp_helper_line_len && tb.len > decls_start_off) {
    auto body_has = [&](const char* needle) -> bool {
      uint32_t nlen = 0u;
      while (needle[nlen] != '\0') ++nlen;
      if (nlen == 0u || tb.len < decls_start_off + nlen) return false;
      const char* hay = tb.data + decls_start_off;
      const uint32_t hlen = tb.len - decls_start_off;
      for (uint32_t i = 0u; i + nlen <= hlen; ++i) {
        bool ok = true;
        for (uint32_t j = 0u; j < nlen; ++j) {
          if (hay[i + j] != needle[j]) { ok = false; break; }
        }
        if (ok) return true;
      }
      return false;
    };
    const bool u0 = body_has("__hex_u32_to_f32");
    const bool u1 = body_has("__hex_u64_to_f64");
    const bool u2 = body_has("__hex_f32_to_u32");
    const bool u3 = body_has("__hex_f64_to_u64");
    if (!(u0 && u1 && u2 && u3)) {
      char fp_buf[512];
      TextBuf fp_tb{fp_buf, sizeof(fp_buf), 0u, 1u, false, nullptr, 0u, 0u};
      bool first = true;
      auto add_h = [&](const char* h) {
        if (!first) fp_tb.put_char(' ');
        fp_tb.put_str(h);
        first = false;
      };
      if (u0) add_h("static inline __HEX_UNUSED float __hex_u32_to_f32(uint32_t u){union{uint32_t i;float f;}v;v.i=u;return v.f;}");
      if (u1) add_h("static inline __HEX_UNUSED double __hex_u64_to_f64(uint64_t u){union{uint64_t i;double d;}v;v.i=u;return v.d;}");
      if (u2) add_h("static inline __HEX_UNUSED uint32_t __hex_f32_to_u32(float f){union{uint32_t i;float f;}v;v.f=f;return v.i;}");
      if (u3) add_h("static inline __HEX_UNUSED uint64_t __hex_f64_to_u64(double d){union{uint64_t i;double d;}v;v.d=d;return v.i;}");
      fp_tb.put_char('\n');
      if (!fp_tb.overflow && fp_tb.len < fp_helper_line_len) {
        const uint32_t removed = fp_helper_line_len - fp_tb.len;
        hex::mem_copy(tb.data + fp_helper_line_off, fp_tb.data, fp_tb.len);
        const uint32_t tail_off = fp_helper_line_off + fp_helper_line_len;
        const uint32_t tail_len = tb.len - tail_off;
        char* dst_t = tb.data + fp_helper_line_off + fp_tb.len;
        const char* src_t = tb.data + tail_off;
        for (uint32_t k = 0u; k < tail_len; ++k) dst_t[k] = src_t[k];
        tb.len -= removed;
        tb.data[tb.len] = '\0';
      }
    }
  }
  if (tb.overflow || tb.len == 0u) return HEX_ERR_OOM;

  // Trim trailing newline to match hex-ida convention.
  if (tb.len > 0u && tb.data[tb.len - 1u] == '\n') {
    tb.data[--tb.len] = '\0';
  }

  *out_text = tb.data;
  *out_text_len = tb.len;
  *out_linemap = tb.lm;
  *out_linemap_count = tb.lm_count;
  return HEX_OK;
}

}  // namespace hex::decompiler::passes
