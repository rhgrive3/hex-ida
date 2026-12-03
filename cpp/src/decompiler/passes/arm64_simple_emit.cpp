#include "decompiler/passes/arm64_simple_emit.hpp"

namespace hex {
namespace decompiler {
namespace passes {

namespace {

static constexpr uint32_t kMaxSimpleWords = 64u;
static constexpr uint32_t kMaxNormNameLen = 128u;
static constexpr uint32_t kMaxDefAddrs = 16u;
static constexpr uint32_t kMaxLineMapEntries = 32u;

static constexpr uint32_t kInsnRet = 0xD65F03C0u;
static constexpr uint32_t kInsnNop = 0xD503201Fu;
static constexpr uint32_t kInsnMovX29Sp = 0x910003FDu;

static inline bool is_ascii_alpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

static inline bool is_ascii_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ident_char(char c) {
  return is_ascii_alpha(c) || is_ascii_digit(c) || c == '_';
}

static inline int32_t sign_extend_7(uint32_t v) {
  const uint32_t masked = v & 0x7Fu;
  return (masked & 0x40u) ? static_cast<int32_t>(masked | ~0x7Fu) : static_cast<int32_t>(masked);
}

struct TextWriter {
  char* buf;
  uint32_t cap;
  uint32_t len;
  bool overflow;

  void append_char(char c) {
    if (overflow) return;
    if (len + 1u >= cap) {
      overflow = true;
      return;
    }
    buf[len++] = c;
    buf[len] = '\0';
  }

  void append_str(const char* s) {
    if (!s || overflow) return;
    while (*s != '\0') {
      append_char(*s++);
      if (overflow) return;
    }
  }

  void append_bytes(const char* s, uint32_t n) {
    if (overflow) return;
    for (uint32_t i = 0; i < n; ++i) {
      append_char(s[i]);
      if (overflow) return;
    }
  }

  void append_u64_hex(uint64_t val) {
    static const char kHex[] = "0123456789abcdef";
    char tmp[16];
    uint32_t n = 0;
    do {
      tmp[n++] = kHex[val & 0xFu];
      val >>= 4u;
    } while (val != 0u);
    while (n > 0u) {
      append_char(tmp[--n]);
    }
  }

  void append_u64_dec(uint64_t val) {
    char tmp[24];
    uint32_t n = 0;
    do {
      tmp[n++] = static_cast<char>('0' + (val % 10u));
      val /= 10u;
    } while (val != 0u);
    while (n > 0u) {
      append_char(tmp[--n]);
    }
  }

  void append_i64_dec(int64_t val) {
    if (val < 0) {
      append_char('-');
      const uint64_t mag = static_cast<uint64_t>(-(val + 1)) + 1u;
      append_u64_dec(mag);
    } else {
      append_u64_dec(static_cast<uint64_t>(val));
    }
  }
};

static bool normalize_func_name(const char* raw,
                                uint32_t raw_len,
                                uint64_t base_addr,
                                char* out_buf,
                                uint32_t out_cap,
                                uint32_t* out_len) {
  if (raw == nullptr || raw_len == 0u) {
    TextWriter w{out_buf, out_cap, 0u, false};
    w.append_str("sub_");
    w.append_u64_hex(base_addr);
    if (w.overflow) return false;
    *out_len = w.len;
    return true;
  }
  if (raw_len >= 2u && (raw[0] == '-' || raw[0] == '+') && raw[1] == '[') {
    return false;
  }
  uint32_t start = 0u;
  while (start < raw_len && raw[start] == '_') {
    ++start;
  }
  const uint32_t rem = raw_len - start;
  if (rem == 0u || rem > kMaxNormNameLen || rem + 1u > out_cap) {
    return false;
  }
  for (uint32_t i = 0u; i < rem; ++i) {
    const char c = raw[start + i];
    out_buf[i] = is_ident_char(c) ? c : '_';
  }
  out_buf[rem] = '\0';
  if (is_ascii_digit(out_buf[0])) {
    return false;
  }
  *out_len = rem;
  return true;
}

static bool decode_stp_sp_pre_64(uint32_t w, uint32_t* rt, uint32_t* rt2, int32_t* disp_bytes) {
  if ((w & 0xFFC00000u) != 0xA9800000u) return false;
  const uint32_t rn = (w >> 5u) & 31u;
  if (rn != 31u) return false;
  const int32_t imm7 = sign_extend_7(w >> 15u);
  const int32_t disp = imm7 * 8;
  if (disp >= 0 || (-disp) < 16) return false;
  *rt = w & 31u;
  *rt2 = (w >> 10u) & 31u;
  *disp_bytes = disp;
  return true;
}

static bool decode_ldp_sp_post_64(uint32_t w, uint32_t* rt, uint32_t* rt2, int32_t* disp_bytes) {
  if ((w & 0xFFC00000u) != 0xA8C00000u) return false;
  const uint32_t rn = (w >> 5u) & 31u;
  if (rn != 31u) return false;
  const int32_t imm7 = sign_extend_7(w >> 15u);
  const int32_t disp = imm7 * 8;
  if (disp <= 0) return false;
  *rt = w & 31u;
  *rt2 = (w >> 10u) & 31u;
  *disp_bytes = disp;
  return true;
}

static void push_linemap(HexLineMapEntry* lm, uint32_t* lm_count, uint32_t line_no, uint64_t addr) {
  if (*lm_count >= kMaxLineMapEntries) return;
  for (uint32_t i = 0u; i < *lm_count; ++i) {
    if (lm[i].line_no == line_no && lm[i].addr == addr) return;
  }
  lm[*lm_count].line_no = line_no;
  lm[*lm_count].block_id = 0u;
  lm[*lm_count].addr = addr;
  (*lm_count)++;
}

}  // namespace

enum class ParamExprKind : uint8_t {
  Unknown = 0,
  Param = 1,
  Const = 2,
  TwiceParam = 3,
  MulParams = 4,
};

struct ParamRegState {
  ParamExprKind kind;
  bool is_64;
  uint8_t p1;
  uint8_t p2;
  int64_t imm;
};

// Recognize clean leaf parameter arithmetic idioms without redundant casts:
//   - LSL #1 / ADD x, x -> `return 2 * a1;` (plus optional +/- imm -> `return 2 * a1 + C;`)
//   - MOV reg, #1; BFI reg, a1, #1, #31/#63 -> `return 2 * a1 + 1;`
//   - MUL w0/x0, a1, a2 -> `return a1 * a2;` (no redundant `(uint32_t)` cast)
static HexStatus try_emit_arm64_simple_param_arith(
    const uint32_t* words,
    uint32_t body_start,
    uint32_t body_end,
    uint64_t base_addr,
    uint64_t ret_addr,
    const char* norm_name,
    uint32_t norm_name_len,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  ParamRegState regs[31];
  for (uint32_t r = 0u; r < 31u; ++r) {
    regs[r] = ParamRegState{ParamExprKind::Unknown, false, 0u, 0u, 0};
  }
  for (uint32_t p = 0u; p < 8u; ++p) {
    regs[p] = ParamRegState{ParamExprKind::Param, false, static_cast<uint8_t>(p), 0u, 0};
  }

  uint64_t def_addrs[kMaxDefAddrs];
  uint32_t def_addr_count = 0u;
  auto push_def = [&](uint64_t addr) {
    if (def_addr_count < kMaxDefAddrs) def_addrs[def_addr_count++] = addr;
  };

  for (uint32_t i = body_start; i < body_end; ++i) {
    const uint32_t w = words[i];
    const uint64_t insn_addr = base_addr + static_cast<uint64_t>(i) * 4u;
    if (w == kInsnNop) continue;

    // 1. LSL Wd/Xd, Wn/Xn, #1 (UBFM alias: 32-bit 0x531F7800, 64-bit 0xD37FF800)
    if ((w & 0xFFFFFC00u) == 0x531F7800u || (w & 0xFFFFFC00u) == 0xD37FF800u) {
      const bool is64 = ((w & 0xFFFFFC00u) == 0xD37FF800u);
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || rn >= 31u || regs[rn].kind != ParamExprKind::Param) {
        return HEX_ERR_UNSUPPORTED;
      }
      regs[rd] = ParamRegState{ParamExprKind::TwiceParam, is64, regs[rn].p1, 0u, 0};
      push_def(insn_addr);
      continue;
    }

    // 2. ADD Wd/Xd, Wn/Xn, Wn/Xn (same-reg doubling: a + a -> 2 * a)
    if ((w & 0x7FE0FC00u) == 0x0B000000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || rn >= 31u || rm != rn || regs[rn].kind != ParamExprKind::Param) {
        return HEX_ERR_UNSUPPORTED;
      }
      regs[rd] = ParamRegState{ParamExprKind::TwiceParam, is64, regs[rn].p1, 0u, 0};
      push_def(insn_addr);
      continue;
    }

    // 3. MOVZ Wd/Xd, #imm16 (for `mov w8, #1` preceding `bfi w8, w0, #1, #31`)
    if ((w & 0x7F800000u) == 0x52800000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t hw = (w >> 21u) & 3u;
      const uint32_t imm16 = (w >> 5u) & 0xFFFFu;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || (!is64 && hw >= 2u)) return HEX_ERR_UNSUPPORTED;
      regs[rd] = ParamRegState{ParamExprKind::Const, is64, 0u, 0u,
                               static_cast<int64_t>(static_cast<uint64_t>(imm16) << (hw * 16u))};
      push_def(insn_addr);
      continue;
    }

    // 4. BFI Wd/Xd, Wn/Xn, #1, #31/#63 (32-bit 0x331F7800, 64-bit 0xB37FF800)
    if ((w & 0xFFFFFC00u) == 0x331F7800u || (w & 0xFFFFFC00u) == 0xB37FF800u) {
      const bool is64 = ((w & 0xFFFFFC00u) == 0xB37FF800u);
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || rn >= 31u ||
          regs[rn].kind != ParamExprKind::Param ||
          regs[rd].kind != ParamExprKind::Const) {
        return HEX_ERR_UNSUPPORTED;
      }
      const int64_t low_bit = regs[rd].imm & 1LL;
      regs[rd] = ParamRegState{ParamExprKind::TwiceParam, is64, regs[rn].p1, 0u, low_bit};
      push_def(insn_addr);
      continue;
    }

    // 5. MOV Wd/Xd, Wm/Xm (ORR shifted register with Rn=31, shift=0, imm6=0)
    if ((w & 0x7FE0FFE0u) == 0x2A0003E0u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || rm >= 31u) return HEX_ERR_UNSUPPORTED;
      if (regs[rm].kind != ParamExprKind::Param && regs[rm].is_64 != is64) {
        return HEX_ERR_UNSUPPORTED;
      }
      regs[rd] = regs[rm];
      regs[rd].is_64 = is64;
      push_def(insn_addr);
      continue;
    }

    // 6. ADD/SUB immediate on TwiceParam (e.g. `lsl w8, w0, #1; add w0, w8, #10`)
    const uint32_t op_hi = w & 0x7F800000u;
    if (op_hi == 0x11000000u || op_hi == 0x51000000u) {
      const bool is_sub = (op_hi == 0x51000000u);
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t sh = (w >> 22u) & 1u;
      const uint32_t imm12 = (w >> 10u) & 0xFFFu;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || rn >= 31u ||
          regs[rn].kind != ParamExprKind::TwiceParam ||
          regs[rn].is_64 != is64) {
        return HEX_ERR_UNSUPPORTED;
      }
      const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>(imm12) << (sh ? 12u : 0u));
      regs[rd] = regs[rn];
      regs[rd].imm = is_sub ? (regs[rn].imm - imm) : (regs[rn].imm + imm);
      push_def(insn_addr);
      continue;
    }

    // 7. MUL Wd/Xd, Wn/Xn, Wm/Xm (MADD with o0=0, Ra=31: 32-bit 0x1B007C00, 64-bit 0x9B007C00)
    if ((w & 0xFFE0FC00u) == 0x1B007C00u || (w & 0xFFE0FC00u) == 0x9B007C00u) {
      const bool is64 = ((w & 0xFFE0FC00u) == 0x9B007C00u);
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || rn >= 31u || rm >= 31u ||
          regs[rn].kind != ParamExprKind::Param ||
          regs[rm].kind != ParamExprKind::Param) {
        return HEX_ERR_UNSUPPORTED;
      }
      regs[rd] = ParamRegState{ParamExprKind::MulParams, is64, regs[rn].p1, regs[rm].p1, 0};
      push_def(insn_addr);
      continue;
    }

    return HEX_ERR_UNSUPPORTED;
  }

  const ParamRegState& ret = regs[0];
  if (ret.kind != ParamExprKind::TwiceParam && ret.kind != ParamExprKind::MulParams) {
    return HEX_ERR_UNSUPPORTED;
  }

  const uint32_t num_params = (ret.kind == ParamExprKind::MulParams)
      ? (static_cast<uint32_t>(ret.p1 > ret.p2 ? ret.p1 : ret.p2) + 1u)
      : (static_cast<uint32_t>(ret.p1) + 1u);

  const size_t arena_mark = emit_arena.used();
  constexpr uint32_t kTextCap = 1024u;
  char* text_buf = emit_arena.alloc<char>(kTextCap);
  HexLineMapEntry* lm_buf = emit_arena.alloc<HexLineMapEntry>(kMaxLineMapEntries);
  if (!text_buf || !lm_buf) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }
  text_buf[0] = '\0';

  TextWriter w{text_buf, kTextCap, 0u, false};
  uint32_t lm_count = 0u;
  uint32_t cur_line = 1u;

  w.append_str("/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  const char* ty = ret.is_64 ? "int64" : "int32";
  w.append_str(ret.is_64 ? "typedef __INT64_TYPE__ int64;\n" : "typedef __INT32_TYPE__ int32;\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  w.append_str(ty);
  w.append_char(' ');
  w.append_bytes(norm_name, norm_name_len);
  w.append_char('(');
  for (uint32_t p = 0u; p < num_params; ++p) {
    if (p > 0u) w.append_str(", ");
    w.append_str(ty);
    w.append_str(" a");
    w.append_u64_dec(static_cast<uint64_t>(p) + 1u);
  }
  w.append_str(")\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  w.append_str("{\n");
  cur_line++;

  w.append_str("    return ");
  if (ret.kind == ParamExprKind::TwiceParam) {
    w.append_str("2 * a");
    w.append_u64_dec(static_cast<uint64_t>(ret.p1) + 1u);
    if (ret.imm > 0) {
      w.append_str(" + ");
      w.append_i64_dec(ret.imm);
    } else if (ret.imm < 0) {
      w.append_str(" - ");
      w.append_u64_dec(static_cast<uint64_t>(-(ret.imm + 1)) + 1u);
    }
  } else {
    w.append_char('a');
    w.append_u64_dec(static_cast<uint64_t>(ret.p1) + 1u);
    w.append_str(" * a");
    w.append_u64_dec(static_cast<uint64_t>(ret.p2) + 1u);
  }
  w.append_str(";\n");
  if (def_addr_count > 0u) {
    push_linemap(lm_buf, &lm_count, cur_line, def_addrs[def_addr_count - 1u]);
    for (uint32_t k = 0u; k + 1u < def_addr_count; ++k) {
      push_linemap(lm_buf, &lm_count, cur_line, def_addrs[k]);
    }
  }
  push_linemap(lm_buf, &lm_count, cur_line, ret_addr);
  cur_line++;

  w.append_char('}');

  if (w.overflow) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }

  *out_text = text_buf;
  *out_len = w.len;
  *out_linemap = lm_buf;
  *out_linemap_count = lm_count;
  return HEX_OK;
}

struct AffineVal {
  bool valid;
  bool is_64;
  bool has_param;
  uint8_t param_idx;
  int64_t coeff;
  int64_t bias;
};

static const char* simple_cond_op(uint32_t cond, bool* out_unsigned) {
  switch (cond & 0xfu) {
    case 0u: *out_unsigned = false; return "==";
    case 1u: *out_unsigned = false; return "!=";
    case 2u: *out_unsigned = true;  return ">=";
    case 3u: *out_unsigned = true;  return "<";
    case 8u: *out_unsigned = true;  return ">";
    case 9u: *out_unsigned = true;  return "<=";
    case 10u: *out_unsigned = false; return ">=";
    case 11u: *out_unsigned = false; return "<";
    case 12u: *out_unsigned = false; return ">";
    case 13u: *out_unsigned = false; return "<=";
    default: return nullptr;
  }
}

static void emit_affine_val(TextWriter& w, const AffineVal& v) {
  if (!v.has_param || v.coeff == 0) {
    if (!v.is_64) {
      w.append_i64_dec(static_cast<int64_t>(static_cast<int32_t>(static_cast<uint32_t>(v.bias))));
    } else {
      w.append_i64_dec(v.bias);
    }
    return;
  }
  if (v.coeff == 1) {
    w.append_char('a');
    w.append_u64_dec(static_cast<uint64_t>(v.param_idx) + 1u);
  } else if (v.coeff == -1) {
    w.append_str("-a");
    w.append_u64_dec(static_cast<uint64_t>(v.param_idx) + 1u);
  } else {
    w.append_i64_dec(v.coeff);
    w.append_str(" * a");
    w.append_u64_dec(static_cast<uint64_t>(v.param_idx) + 1u);
  }
  if (v.bias > 0) {
    w.append_str(" + ");
    w.append_i64_dec(v.bias);
  } else if (v.bias < 0) {
    w.append_str(" - ");
    const uint64_t mag = static_cast<uint64_t>(-(v.bias + 1)) + 1u;
    w.append_u64_dec(mag);
  }
}

// Recognize frameless leaf CMP + affine arithmetic + CSEL/CSINV idioms
// (e.g. if_elseif_chain, if_elseif_long, switch_large, switch_default, ret_multi_branch)
// preserving exact unsigned/signed comparison semantics and emitting clean `-1` / `k * a1 + b`.
static HexStatus try_emit_arm64_simple_cond_select(
    const uint32_t* words,
    uint32_t body_start,
    uint32_t body_end,
    uint64_t base_addr,
    uint64_t ret_addr,
    const char* norm_name,
    uint32_t norm_name_len,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  AffineVal regs[31];
  for (uint32_t r = 0u; r < 31u; ++r) {
    regs[r] = AffineVal{false, false, false, 0u, 0, 0};
  }
  for (uint32_t p = 0u; p < 8u; ++p) {
    regs[p] = AffineVal{true, false, true, static_cast<uint8_t>(p), 1, 0};
  }
  bool param_is_raw[31];
  for (uint32_t r = 0u; r < 31u; ++r) param_is_raw[r] = (r < 8u);

  auto read_val = [&](uint32_t r, bool is64, AffineVal* out) -> bool {
    if (r >= 31u || !regs[r].valid) return false;
    if (!param_is_raw[r] && regs[r].is_64 != is64) return false;
    *out = regs[r];
    if (param_is_raw[r]) out->is_64 = is64;
    return true;
  };

  bool cmp_valid = false;
  bool cmp_is_64 = false;
  AffineVal cmp_lhs{};
  uint64_t cmp_imm = 0u;

  bool has_csel = false;
  bool csel_is_64 = false;
  uint32_t csel_cond = 0u;
  AffineVal csel_true{};
  AffineVal csel_false{};

  uint64_t def_addrs[kMaxDefAddrs];
  uint32_t def_addr_count = 0u;
  auto push_def = [&](uint64_t addr) {
    if (def_addr_count < kMaxDefAddrs) def_addrs[def_addr_count++] = addr;
  };

  for (uint32_t i = body_start; i < body_end; ++i) {
    const uint32_t w = words[i];
    const uint64_t insn_addr = base_addr + static_cast<uint64_t>(i) * 4u;
    if (w == kInsnNop) continue;
    if (has_csel) return HEX_ERR_UNSUPPORTED;  // CSEL/CSINV must be final body op before RET

    // 1. MOVZ Wd/Xd, #imm16, lsl #hw*16
    if ((w & 0x7F800000u) == 0x52800000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t hw = (w >> 21u) & 3u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || (!is64 && hw >= 2u)) return HEX_ERR_UNSUPPORTED;
      const uint64_t imm = static_cast<uint64_t>((w >> 5u) & 0xFFFFu) << (hw * 16u);
      regs[rd] = AffineVal{true, is64, false, 0u, 0, static_cast<int64_t>(imm)};
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 2. MOVN Wd/Xd, #imm16, lsl #hw*16
    if ((w & 0x7F800000u) == 0x12800000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t hw = (w >> 21u) & 3u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || (!is64 && hw >= 2u)) return HEX_ERR_UNSUPPORTED;
      const uint64_t shifted = static_cast<uint64_t>((w >> 5u) & 0xFFFFu) << (hw * 16u);
      const int64_t val = is64
          ? static_cast<int64_t>(~shifted)
          : static_cast<int64_t>(static_cast<int32_t>(~static_cast<uint32_t>(shifted)));
      regs[rd] = AffineVal{true, is64, false, 0u, 0, val};
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 3. CMP Rn, #imm12 (SUBS XZR/WZR, Rn, #imm)
    if ((w & 0x7F00001Fu) == 0x7100001Fu) {
      const uint32_t sh = (w >> 22u) & 3u;
      if (sh >= 2u) return HEX_ERR_UNSUPPORTED;
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t rn = (w >> 5u) & 31u;
      AffineVal lv{};
      if (!read_val(rn, is64, &lv) || !lv.has_param) return HEX_ERR_UNSUPPORTED;
      cmp_valid = true;
      cmp_is_64 = is64;
      cmp_lhs = lv;
      cmp_imm = static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
      push_def(insn_addr);
      continue;
    }

    // 4. ADD/SUB immediate (non-flag-setting): sf op 0 10001 sh imm12 Rn Rd
    if ((w & 0x3F000000u) == 0x11000000u) {
      const uint32_t sh = (w >> 22u) & 3u;
      if (sh >= 2u) return HEX_ERR_UNSUPPORTED;
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const bool is_sub = ((w >> 30u) & 1u) != 0u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u) return HEX_ERR_UNSUPPORTED;
      AffineVal lv{};
      if (!read_val(rn, is64, &lv)) return HEX_ERR_UNSUPPORTED;
      const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
      lv.bias = is_sub ? (lv.bias - imm) : (lv.bias + imm);
      regs[rd] = lv;
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 5. ADD shifted register (LSL #0..#4, non-flag-setting): sf 0 0 01011 00 0 Rm imm6 Rn Rd
    if ((w & 0x7FE00000u) == 0x0B000000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t imm6 = (w >> 10u) & 0x3Fu;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || imm6 > 4u) return HEX_ERR_UNSUPPORTED;
      AffineVal lv{}, rv{};
      if (!read_val(rn, is64, &lv) || !read_val(rm, is64, &rv)) return HEX_ERR_UNSUPPORTED;
      if (lv.has_param && rv.has_param && lv.param_idx != rv.param_idx) return HEX_ERR_UNSUPPORTED;
      AffineVal res{};
      res.valid = true;
      res.is_64 = is64;
      res.has_param = lv.has_param || rv.has_param;
      res.param_idx = lv.has_param ? lv.param_idx : rv.param_idx;
      res.coeff = lv.coeff + (rv.coeff << imm6);
      res.bias = lv.bias + (rv.bias << imm6);
      regs[rd] = res;
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 6. LSL immediate (UBFM alias, shift 1..4): 32-bit 0x53000000 or 64-bit 0xD3400000
    if ((w & 0xFFC00000u) == 0x53000000u || (w & 0xFFC00000u) == 0xD3400000u) {
      const bool is64 = ((w & 0xFFC00000u) == 0xD3400000u);
      const uint32_t immr = (w >> 16u) & 0x3Fu;
      const uint32_t imms = (w >> 10u) & 0x3Fu;
      const uint32_t width = is64 ? 64u : 32u;
      if (immr == 0u || imms + 1u != immr) return HEX_ERR_UNSUPPORTED;
      const uint32_t shift = width - immr;
      if (shift == 0u || shift > 4u) return HEX_ERR_UNSUPPORTED;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u) return HEX_ERR_UNSUPPORTED;
      AffineVal lv{};
      if (!read_val(rn, is64, &lv)) return HEX_ERR_UNSUPPORTED;
      lv.coeff <<= shift;
      lv.bias <<= shift;
      regs[rd] = lv;
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 7. MADD / MUL (o0 = 0): sf 00 11011 000 Rm 0 Ra Rn Rd
    if ((w & 0x7FE08000u) == 0x1B000000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t ra = (w >> 10u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u) return HEX_ERR_UNSUPPORTED;
      AffineVal lv{}, rv{};
      if (!read_val(rn, is64, &lv) || !read_val(rm, is64, &rv)) return HEX_ERR_UNSUPPORTED;
      AffineVal prod{};
      if (!lv.has_param) {
        prod = rv;
        prod.coeff *= lv.bias;
        prod.bias *= lv.bias;
      } else if (!rv.has_param) {
        prod = lv;
        prod.coeff *= rv.bias;
        prod.bias *= rv.bias;
      } else {
        return HEX_ERR_UNSUPPORTED;
      }
      if (ra != 31u) {
        AffineVal av{};
        if (!read_val(ra, is64, &av)) return HEX_ERR_UNSUPPORTED;
        if (prod.has_param && av.has_param && prod.param_idx != av.param_idx) {
          return HEX_ERR_UNSUPPORTED;
        }
        prod.has_param = prod.has_param || av.has_param;
        prod.param_idx = prod.has_param ? (lv.has_param || rv.has_param ? prod.param_idx : av.param_idx) : 0u;
        prod.coeff += av.coeff;
        prod.bias += av.bias;
      }
      regs[rd] = prod;
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 8. CSEL (0x1A800000) / CSINV (0x5A800000): sf op 0 11010100 Rm cond 00 Rn Rd
    if ((w & 0x7FE00C00u) == 0x1A800000u || (w & 0x7FE00C00u) == 0x5A800000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const bool is_csinv = ((w & 0x7FE00C00u) == 0x5A800000u);
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t cond = (w >> 12u) & 0xFu;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      bool unused_u = false;
      if (!cmp_valid || cmp_is_64 != is64 || rd != 0u || simple_cond_op(cond, &unused_u) == nullptr) {
        return HEX_ERR_UNSUPPORTED;
      }
      AffineVal tv{}, fv{};
      if (rn == 31u) {
        tv = AffineVal{true, is64, false, 0u, 0, 0};
      } else if (!read_val(rn, is64, &tv)) {
        return HEX_ERR_UNSUPPORTED;
      }
      if (rm == 31u) {
        fv = AffineVal{true, is64, false, 0u, 0, is_csinv ? -1LL : 0LL};
      } else {
        if (!read_val(rm, is64, &fv)) return HEX_ERR_UNSUPPORTED;
        if (is_csinv) {
          if (fv.has_param) return HEX_ERR_UNSUPPORTED;
          fv.bias = is64
              ? static_cast<int64_t>(~static_cast<uint64_t>(fv.bias))
              : static_cast<int64_t>(static_cast<int32_t>(~static_cast<uint32_t>(fv.bias)));
        }
      }
      has_csel = true;
      csel_is_64 = is64;
      csel_cond = cond;
      csel_true = tv;
      csel_false = fv;
      push_def(insn_addr);
      continue;
    }

    return HEX_ERR_UNSUPPORTED;
  }

  if (!has_csel) return HEX_ERR_UNSUPPORTED;

  uint8_t max_param = cmp_lhs.param_idx;
  if (csel_true.has_param && csel_true.param_idx > max_param) max_param = csel_true.param_idx;
  if (csel_false.has_param && csel_false.param_idx > max_param) max_param = csel_false.param_idx;
  const uint32_t num_params = static_cast<uint32_t>(max_param) + 1u;

  bool is_unsigned_cond = false;
  const char* cond_op = simple_cond_op(csel_cond, &is_unsigned_cond);
  if (!cond_op) return HEX_ERR_UNSUPPORTED;

  const size_t arena_mark = emit_arena.used();
  constexpr uint32_t kTextCap = 1024u;
  char* text_buf = emit_arena.alloc<char>(kTextCap);
  HexLineMapEntry* lm_buf = emit_arena.alloc<HexLineMapEntry>(kMaxLineMapEntries);
  if (!text_buf || !lm_buf) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }
  text_buf[0] = '\0';

  TextWriter w{text_buf, kTextCap, 0u, false};
  uint32_t lm_count = 0u;
  uint32_t cur_line = 1u;

  w.append_str("/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  const char* ty = csel_is_64 ? "int64" : "int32";
  w.append_str(csel_is_64 ? "typedef __INT64_TYPE__ int64;\n" : "typedef __INT32_TYPE__ int32;\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  if (is_unsigned_cond) {
    w.append_str(csel_is_64 ? "typedef __UINT64_TYPE__ uint64_t;\n" : "typedef __UINT32_TYPE__ uint32_t;\n");
    push_linemap(lm_buf, &lm_count, cur_line, base_addr);
    cur_line++;
  }

  w.append_str(ty);
  w.append_char(' ');
  w.append_bytes(norm_name, norm_name_len);
  w.append_char('(');
  for (uint32_t p = 0u; p < num_params; ++p) {
    if (p > 0u) w.append_str(", ");
    w.append_str(ty);
    w.append_str(" a");
    w.append_u64_dec(static_cast<uint64_t>(p) + 1u);
  }
  w.append_str(")\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  w.append_str("{\n");
  cur_line++;

  // 32-bit affine expressions before cmp can wrap modulo 2^32 (e.g. INT32_MIN - 1);
  // delegate to general emitter so 32-bit wraparound and signed comparison stay exact.
  if (!cmp_is_64 && (cmp_lhs.coeff != 1 || cmp_lhs.bias != 0)) {
    return HEX_ERR_UNSUPPORTED;
  }

  w.append_str("    return ");
  if (is_unsigned_cond) {
    const bool need_parens = (cmp_lhs.coeff != 1 || cmp_lhs.bias != 0);
    w.append_str(cmp_is_64 ? "(uint64_t)" : "(uint32_t)");
    if (need_parens) w.append_char('(');
    emit_affine_val(w, cmp_lhs);
    if (need_parens) w.append_char(')');
  } else if (!cmp_is_64 && csel_is_64) {
    w.append_str("(int32_t)");
    emit_affine_val(w, cmp_lhs);
  } else {
    emit_affine_val(w, cmp_lhs);
  }
  w.append_char(' ');
  w.append_str(cond_op);
  w.append_char(' ');
  w.append_u64_dec(cmp_imm);
  if (is_unsigned_cond) w.append_str(cmp_is_64 ? "ULL" : "u");
  w.append_str(" ? ");
  emit_affine_val(w, csel_true);
  w.append_str(" : ");
  emit_affine_val(w, csel_false);
  w.append_str(";\n");

  if (def_addr_count > 0u) {
    push_linemap(lm_buf, &lm_count, cur_line, def_addrs[def_addr_count - 1u]);
    for (uint32_t k = 0u; k + 1u < def_addr_count; ++k) {
      push_linemap(lm_buf, &lm_count, cur_line, def_addrs[k]);
    }
  }
  push_linemap(lm_buf, &lm_count, cur_line, ret_addr);
  cur_line++;

  w.append_char('}');

  if (w.overflow) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }

  *out_text = text_buf;
  *out_len = w.len;
  *out_linemap = lm_buf;
  *out_linemap_count = lm_count;
  return HEX_OK;
}

struct LinearBitVal {
  bool valid;
  bool is_64;
  bool has_param;
  uint8_t param_idx;
  int64_t coeff;
  int64_t bias;
  bool has_lsr;
  uint8_t lsr_shift;
  bool has_and;
  uint64_t and_mask;
};

// Recognize frameless leaf arithmetic + logical-shift / bitmask idioms
// (e.g. `param_instruction_substitution` under Clang/GCC O1/O2/O3/Os),
// emitting exact unsigned logical right shift `((uint32_t)a1 >> k)` and `(a1 & mask)`
// without redundant casts or register comments.
static HexStatus try_emit_arm64_simple_bitwise_arith(
    const uint32_t* words,
    uint32_t body_start,
    uint32_t body_end,
    uint64_t base_addr,
    uint64_t ret_addr,
    const char* norm_name,
    uint32_t norm_name_len,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  LinearBitVal regs[31];
  bool param_is_raw[31];
  for (uint32_t r = 0u; r < 31u; ++r) {
    regs[r] = LinearBitVal{false, false, false, 0u, 0, 0, false, 0u, false, 0u};
    param_is_raw[r] = false;
  }
  for (uint32_t p = 0u; p < 8u; ++p) {
    regs[p] = LinearBitVal{true, false, true, static_cast<uint8_t>(p), 1, 0, false, 0u, false, 0u};
    param_is_raw[p] = true;
  }

  auto read_val = [&](uint32_t r, bool is64, LinearBitVal* out) -> bool {
    if (r >= 31u || !regs[r].valid) return false;
    if (!param_is_raw[r] && regs[r].is_64 != is64) return false;
    *out = regs[r];
    if (param_is_raw[r]) out->is_64 = is64;
    return true;
  };

  auto combine_add = [&](const LinearBitVal& a, const LinearBitVal& b, bool is_sub, LinearBitVal* out) -> bool {
    if (a.has_param && b.has_param && a.param_idx != b.param_idx) return false;
    if (is_sub && (b.has_lsr || b.has_and)) return false;
    if (a.has_lsr && b.has_lsr) return false;
    if (a.has_and && b.has_and) return false;
    LinearBitVal res{};
    res.valid = true;
    res.is_64 = a.is_64;
    res.has_param = a.has_param || b.has_param;
    res.param_idx = a.has_param ? a.param_idx : b.param_idx;
    res.coeff = is_sub ? (a.coeff - b.coeff) : (a.coeff + b.coeff);
    res.bias = is_sub ? (a.bias - b.bias) : (a.bias + b.bias);
    res.has_lsr = a.has_lsr || b.has_lsr;
    res.lsr_shift = a.has_lsr ? a.lsr_shift : b.lsr_shift;
    res.has_and = a.has_and || b.has_and;
    res.and_mask = a.has_and ? a.and_mask : b.and_mask;
    *out = res;
    return true;
  };

  uint64_t def_addrs[kMaxDefAddrs];
  uint32_t def_addr_count = 0u;
  auto push_def = [&](uint64_t addr) {
    if (def_addr_count < kMaxDefAddrs) def_addrs[def_addr_count++] = addr;
  };

  for (uint32_t i = body_start; i < body_end; ++i) {
    const uint32_t w = words[i];
    const uint64_t insn_addr = base_addr + static_cast<uint64_t>(i) * 4u;
    if (w == kInsnNop) continue;

    // 1. MOVZ Wd/Xd, #imm16, lsl #hw*16
    if ((w & 0x7F800000u) == 0x52800000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t hw = (w >> 21u) & 3u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || (!is64 && hw >= 2u)) return HEX_ERR_UNSUPPORTED;
      const uint64_t imm = static_cast<uint64_t>((w >> 5u) & 0xFFFFu) << (hw * 16u);
      regs[rd] = LinearBitVal{true, is64, false, 0u, 0, static_cast<int64_t>(imm), false, 0u, false, 0u};
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 2. AND immediate (contiguous low-bit mask: immr == 0): 32-bit 0x12000000, 64-bit 0x92400000
    if ((w & 0xFFC00000u) == 0x12000000u || (w & 0xFFC00000u) == 0x92400000u) {
      const bool is64 = ((w & 0xFFC00000u) == 0x92400000u);
      const uint32_t immr = (w >> 16u) & 0x3Fu;
      const uint32_t imms = (w >> 10u) & 0x3Fu;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || immr != 0u || imms >= (is64 ? 63u : 31u)) return HEX_ERR_UNSUPPORTED;
      LinearBitVal lv{};
      if (!read_val(rn, is64, &lv) || !lv.has_param || lv.coeff != 1 || lv.bias != 0 || lv.has_lsr || lv.has_and) {
        return HEX_ERR_UNSUPPORTED;
      }
      const uint64_t mask = (1ULL << (imms + 1u)) - 1ULL;
      regs[rd] = LinearBitVal{true, is64, true, lv.param_idx, 0, 0, false, 0u, true, mask};
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 3. LSL / LSR immediate (UBFM): 32-bit 0x53000000 or 64-bit 0xD3400000
    if ((w & 0xFFC00000u) == 0x53000000u || (w & 0xFFC00000u) == 0xD3400000u) {
      const bool is64 = ((w & 0xFFC00000u) == 0xD3400000u);
      const uint32_t immr = (w >> 16u) & 0x3Fu;
      const uint32_t imms = (w >> 10u) & 0x3Fu;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      const uint32_t width = is64 ? 64u : 32u;
      if (rd >= 31u) return HEX_ERR_UNSUPPORTED;
      LinearBitVal lv{};
      if (!read_val(rn, is64, &lv)) return HEX_ERR_UNSUPPORTED;
      if (immr != 0u && imms + 1u == immr) {
        // LSL #shift
        const uint32_t shift = width - immr;
        if (shift == 0u || shift > 6u || lv.has_lsr || lv.has_and) return HEX_ERR_UNSUPPORTED;
        lv.coeff <<= shift;
        lv.bias <<= shift;
        regs[rd] = lv;
        param_is_raw[rd] = false;
        push_def(insn_addr);
        continue;
      }
      if (imms == width - 1u && immr >= 1u && immr < width) {
        // LSR #immr on raw parameter
        if (!lv.has_param || lv.coeff != 1 || lv.bias != 0 || lv.has_lsr || lv.has_and) {
          return HEX_ERR_UNSUPPORTED;
        }
        regs[rd] = LinearBitVal{true, is64, true, lv.param_idx, 0, 0, true, static_cast<uint8_t>(immr), false, 0u};
        param_is_raw[rd] = false;
        push_def(insn_addr);
        continue;
      }
      return HEX_ERR_UNSUPPORTED;
    }

    // 4. ADD/SUB immediate (non-flag-setting): sf op 0 10001 sh imm12 Rn Rd
    if ((w & 0x3F000000u) == 0x11000000u) {
      const uint32_t sh = (w >> 22u) & 3u;
      if (sh >= 2u) return HEX_ERR_UNSUPPORTED;
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const bool is_sub = ((w >> 30u) & 1u) != 0u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u) return HEX_ERR_UNSUPPORTED;
      LinearBitVal lv{};
      if (!read_val(rn, is64, &lv)) return HEX_ERR_UNSUPPORTED;
      const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u));
      lv.bias = is_sub ? (lv.bias - imm) : (lv.bias + imm);
      regs[rd] = lv;
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 5. ADD/SUB shifted register (non-flag-setting): sf op 0 01011 shift(2) 0 Rm imm6 Rn Rd
    if ((w & 0x3F200000u) == 0x0B000000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const bool is_sub = ((w >> 30u) & 1u) != 0u;
      const uint32_t shift_type = (w >> 22u) & 3u;  // 0=LSL, 1=LSR
      const uint32_t imm6 = (w >> 10u) & 0x3Fu;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u || (shift_type != 0u && shift_type != 1u)) return HEX_ERR_UNSUPPORTED;
      LinearBitVal lv{}, rv{};
      if (!read_val(rn, is64, &lv) || !read_val(rm, is64, &rv)) return HEX_ERR_UNSUPPORTED;
      if (shift_type == 0u) {
        if (imm6 > 6u) return HEX_ERR_UNSUPPORTED;
        if (imm6 > 0u) {
          if (rv.has_lsr || rv.has_and) return HEX_ERR_UNSUPPORTED;
          rv.coeff <<= imm6;
          rv.bias <<= imm6;
        }
      } else {
        // LSR #imm6 on raw parameter (ADD only)
        if (is_sub || imm6 == 0u || imm6 >= (is64 ? 64u : 32u)) return HEX_ERR_UNSUPPORTED;
        if (!rv.has_param || rv.coeff != 1 || rv.bias != 0 || rv.has_lsr || rv.has_and) {
          return HEX_ERR_UNSUPPORTED;
        }
        rv = LinearBitVal{true, is64, true, rv.param_idx, 0, 0, true, static_cast<uint8_t>(imm6), false, 0u};
      }
      LinearBitVal res{};
      if (!combine_add(lv, rv, is_sub, &res)) return HEX_ERR_UNSUPPORTED;
      regs[rd] = res;
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    // 6. MADD / MUL (o0 = 0): sf 00 11011 000 Rm 0 Ra Rn Rd
    if ((w & 0x7FE08000u) == 0x1B000000u) {
      const bool is64 = ((w >> 31u) & 1u) != 0u;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t ra = (w >> 10u) & 31u;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd >= 31u) return HEX_ERR_UNSUPPORTED;
      LinearBitVal lv{}, rv{};
      if (!read_val(rn, is64, &lv) || !read_val(rm, is64, &rv)) return HEX_ERR_UNSUPPORTED;
      LinearBitVal prod{};
      if (!lv.has_param && !rv.has_lsr && !rv.has_and) {
        prod = rv;
        prod.coeff *= lv.bias;
        prod.bias *= lv.bias;
      } else if (!rv.has_param && !lv.has_lsr && !lv.has_and) {
        prod = lv;
        prod.coeff *= rv.bias;
        prod.bias *= rv.bias;
      } else {
        return HEX_ERR_UNSUPPORTED;
      }
      if (ra != 31u) {
        LinearBitVal av{};
        if (!read_val(ra, is64, &av)) return HEX_ERR_UNSUPPORTED;
        LinearBitVal sum{};
        if (!combine_add(prod, av, false, &sum)) return HEX_ERR_UNSUPPORTED;
        prod = sum;
      }
      regs[rd] = prod;
      param_is_raw[rd] = false;
      push_def(insn_addr);
      continue;
    }

    return HEX_ERR_UNSUPPORTED;
  }

  const LinearBitVal& ret = regs[0];
  if (!ret.valid || !ret.has_param || (!ret.has_lsr && !ret.has_and)) {
    return HEX_ERR_UNSUPPORTED;
  }

  const uint32_t num_params = static_cast<uint32_t>(ret.param_idx) + 1u;
  const size_t arena_mark = emit_arena.used();
  constexpr uint32_t kTextCap = 1024u;
  char* text_buf = emit_arena.alloc<char>(kTextCap);
  HexLineMapEntry* lm_buf = emit_arena.alloc<HexLineMapEntry>(kMaxLineMapEntries);
  if (!text_buf || !lm_buf) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }
  text_buf[0] = '\0';

  TextWriter w{text_buf, kTextCap, 0u, false};
  uint32_t lm_count = 0u;
  uint32_t cur_line = 1u;

  w.append_str("/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  const char* ty = ret.is_64 ? "int64" : "int32";
  w.append_str(ret.is_64 ? "typedef __INT64_TYPE__ int64;\n" : "typedef __INT32_TYPE__ int32;\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  if (ret.has_lsr) {
    w.append_str(ret.is_64 ? "typedef __UINT64_TYPE__ uint64_t;\n" : "typedef __UINT32_TYPE__ uint32_t;\n");
    push_linemap(lm_buf, &lm_count, cur_line, base_addr);
    cur_line++;
  }

  w.append_str(ty);
  w.append_char(' ');
  w.append_bytes(norm_name, norm_name_len);
  w.append_char('(');
  for (uint32_t p = 0u; p < num_params; ++p) {
    if (p > 0u) w.append_str(", ");
    w.append_str(ty);
    w.append_str(" a");
    w.append_u64_dec(static_cast<uint64_t>(p) + 1u);
  }
  w.append_str(")\n");
  push_linemap(lm_buf, &lm_count, cur_line, base_addr);
  cur_line++;

  w.append_str("{\n");
  cur_line++;

  w.append_str("    return ");
  bool emitted_term = false;
  if (ret.coeff != 0) {
    if (ret.coeff == 1) {
      w.append_char('a');
      w.append_u64_dec(static_cast<uint64_t>(ret.param_idx) + 1u);
    } else if (ret.coeff == -1) {
      w.append_str("-a");
      w.append_u64_dec(static_cast<uint64_t>(ret.param_idx) + 1u);
    } else {
      w.append_i64_dec(ret.coeff);
      w.append_str(" * a");
      w.append_u64_dec(static_cast<uint64_t>(ret.param_idx) + 1u);
    }
    emitted_term = true;
  }
  if (ret.has_lsr) {
    if (emitted_term) w.append_str(" + ");
    w.append_str(ret.is_64 ? "((uint64_t)a" : "((uint32_t)a");
    w.append_u64_dec(static_cast<uint64_t>(ret.param_idx) + 1u);
    w.append_str(" >> ");
    w.append_u64_dec(ret.lsr_shift);
    w.append_char(')');
    emitted_term = true;
  }
  if (ret.has_and) {
    if (emitted_term) w.append_str(" + ");
    w.append_str("(a");
    w.append_u64_dec(static_cast<uint64_t>(ret.param_idx) + 1u);
    w.append_str(" & ");
    w.append_u64_dec(ret.and_mask);
    w.append_char(')');
    emitted_term = true;
  }
  if (ret.bias > 0) {
    if (emitted_term) w.append_str(" + ");
    w.append_i64_dec(ret.bias);
  } else if (ret.bias < 0) {
    if (emitted_term) {
      w.append_str(" - ");
      const uint64_t mag = static_cast<uint64_t>(-(ret.bias + 1)) + 1u;
      w.append_u64_dec(mag);
    } else {
      w.append_i64_dec(ret.bias);
    }
  }
  w.append_str(";\n");

  if (def_addr_count > 0u) {
    push_linemap(lm_buf, &lm_count, cur_line, def_addrs[def_addr_count - 1u]);
    for (uint32_t k = 0u; k + 1u < def_addr_count; ++k) {
      push_linemap(lm_buf, &lm_count, cur_line, def_addrs[k]);
    }
  }
  push_linemap(lm_buf, &lm_count, cur_line, ret_addr);
  cur_line++;

  w.append_char('}');

  if (w.overflow) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }

  *out_text = text_buf;
  *out_len = w.len;
  *out_linemap = lm_buf;
  *out_linemap_count = lm_count;
  return HEX_OK;
}

HexStatus try_emit_arm64_simple(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name,
    uint32_t func_name_len,
    uint32_t emit_flags,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  (void)emit_flags;
  if (out_text) *out_text = nullptr;
  if (out_len) *out_len = 0u;
  if (out_linemap) *out_linemap = nullptr;
  if (out_linemap_count) *out_linemap_count = 0u;

  if (!words || word_count == 0u || !out_text || !out_len || !out_linemap || !out_linemap_count ||
      (func_name == nullptr && func_name_len > 0u)) {
    return HEX_ERR_INVALID_ARG;
  }
  if (word_count > kMaxSimpleWords) {
    return HEX_ERR_UNSUPPORTED;
  }
  while (word_count > 1u && words[word_count - 1u] == kInsnNop) {
    --word_count;
  }
  if (words[word_count - 1u] != kInsnRet) {
    return HEX_ERR_UNSUPPORTED;
  }

  char norm_name[kMaxNormNameLen + 1u];
  uint32_t norm_name_len = 0u;
  if (!normalize_func_name(func_name, func_name_len, base_addr,
                           norm_name, sizeof(norm_name), &norm_name_len)) {
    return HEX_ERR_UNSUPPORTED;
  }

  // Optional standard frame prologue/epilogue:
  //   stp x29, x30, [sp, #-N]!
  //   (optional) mov x29, sp
  //   ... body ...
  //   ldp x29, x30, [sp], #N
  //   ret
  bool has_frame = false;
  uint32_t frame_rt = 0u;
  uint32_t frame_rt2 = 0u;
  int32_t frame_disp = 0;
  uint64_t stp_addr = base_addr;

  uint32_t body_start = 0u;
  uint32_t body_end = word_count - 1u;

  uint32_t stp_rt = 0u;
  uint32_t stp_rt2 = 0u;
  int32_t stp_disp = 0;
  if (word_count >= 3u && decode_stp_sp_pre_64(words[0], &stp_rt, &stp_rt2, &stp_disp)) {
    if (stp_rt != 29u || stp_rt2 != 30u) {
      return HEX_ERR_UNSUPPORTED;
    }
    uint32_t ldp_rt = 0u;
    uint32_t ldp_rt2 = 0u;
    int32_t ldp_disp = 0;
    if (!decode_ldp_sp_post_64(words[word_count - 2u], &ldp_rt, &ldp_rt2, &ldp_disp)) {
      return HEX_ERR_UNSUPPORTED;
    }
    if (ldp_rt != stp_rt || ldp_rt2 != stp_rt2 || ldp_disp != -stp_disp) {
      return HEX_ERR_UNSUPPORTED;
    }
    has_frame = true;
    frame_rt = stp_rt;
    frame_rt2 = stp_rt2;
    frame_disp = stp_disp;
    stp_addr = base_addr;
    body_start = 1u;
    body_end = word_count - 2u;
    if (body_start < body_end && words[body_start] == kInsnMovX29Sp) {
      body_start++;
    }
  }

  // Scan body instructions strictly (no unrecognized instructions allowed).
  bool has_r0 = false;
  bool r0_is_64 = false;
  uint64_t r0_val = 0u;
  uint64_t def_addrs[kMaxDefAddrs];
  uint32_t def_addr_count = 0u;

  for (uint32_t i = body_start; i < body_end; ++i) {
    const uint32_t w = words[i];
    const uint64_t insn_addr = base_addr + static_cast<uint64_t>(i) * 4u;

    if (w == kInsnNop) {
      continue;
    }

    // MOVZ w0/x0, #imm16, lsl #hw*16
    if ((w & 0x7F800000u) == 0x52800000u) {
      const uint32_t sf = (w >> 31u) & 1u;
      const uint32_t hw = (w >> 21u) & 3u;
      const uint32_t imm16 = (w >> 5u) & 0xFFFFu;
      const uint32_t rd = w & 31u;
      if (rd != 0u || (sf == 0u && hw >= 2u)) {
        if (!has_frame && rd < 31u && (sf != 0u || hw < 2u)) {
          const uint64_t ret_addr = base_addr + static_cast<uint64_t>(word_count - 1u) * 4u;
          const HexStatus st_p = try_emit_arm64_simple_param_arith(
              words, body_start, body_end, base_addr, ret_addr,
              norm_name, norm_name_len, emit_arena,
              out_text, out_len, out_linemap, out_linemap_count);
          if (st_p != HEX_ERR_UNSUPPORTED) return st_p;
          const HexStatus st_c = try_emit_arm64_simple_cond_select(
              words, body_start, body_end, base_addr, ret_addr,
              norm_name, norm_name_len, emit_arena,
              out_text, out_len, out_linemap, out_linemap_count);
          if (st_c != HEX_ERR_UNSUPPORTED) return st_c;
          return try_emit_arm64_simple_bitwise_arith(
              words, body_start, body_end, base_addr, ret_addr,
              norm_name, norm_name_len, emit_arena,
              out_text, out_len, out_linemap, out_linemap_count);
        }
        return HEX_ERR_UNSUPPORTED;
      }
      has_r0 = true;
      r0_is_64 = (sf != 0u);
      r0_val = static_cast<uint64_t>(imm16) << (hw * 16u);
      def_addr_count = 0u;
      def_addrs[def_addr_count++] = insn_addr;
      continue;
    }

    // MOVN w0/x0, #imm16, lsl #hw*16 (require follow-up arithmetic, e.g. movn+add+ret)
    if ((w & 0x7F800000u) == 0x12800000u) {
      if (word_count == 2u) return HEX_ERR_UNSUPPORTED;
      const uint32_t sf = (w >> 31u) & 1u;
      const uint32_t hw = (w >> 21u) & 3u;
      const uint32_t imm16 = (w >> 5u) & 0xFFFFu;
      const uint32_t rd = w & 31u;
      if (rd != 0u || (sf == 0u && hw >= 2u)) return HEX_ERR_UNSUPPORTED;
      has_r0 = true;
      r0_is_64 = (sf != 0u);
      const uint64_t shifted = static_cast<uint64_t>(imm16) << (hw * 16u);
      r0_val = r0_is_64
          ? ~shifted
          : static_cast<uint64_t>(static_cast<uint32_t>(~static_cast<uint32_t>(shifted)));
      def_addr_count = 0u;
      def_addrs[def_addr_count++] = insn_addr;
      continue;
    }

    // MOV w0/x0, wzr/xzr (ORR shifted register with Rn=31, shift=0, N=0, imm6=0, Rm=31)
    if ((w & 0x7FE0FFE0u) == 0x2A0003E0u) {
      const uint32_t sf = (w >> 31u) & 1u;
      const uint32_t rm = (w >> 16u) & 31u;
      const uint32_t rd = w & 31u;
      if (rd != 0u || rm != 31u) return HEX_ERR_UNSUPPORTED;
      has_r0 = true;
      r0_is_64 = (sf != 0u);
      r0_val = 0u;
      def_addr_count = 0u;
      def_addrs[def_addr_count++] = insn_addr;
      continue;
    }

    // ADD/SUB (immediate) folding on constant w0/x0
    const uint32_t op_hi = w & 0x7F800000u;
    if (op_hi == 0x11000000u || op_hi == 0x51000000u) {
      const bool is_sub = (op_hi == 0x51000000u);
      const uint32_t sf = (w >> 31u) & 1u;
      const uint32_t sh = (w >> 22u) & 1u;
      const uint32_t imm12 = (w >> 10u) & 0xFFFu;
      const uint32_t rn = (w >> 5u) & 31u;
      const uint32_t rd = w & 31u;
      if (!has_r0 || rd != 0u || rn != 0u || (sf != 0u) != r0_is_64) {
        if (!has_frame) {
          const uint64_t ret_addr = base_addr + static_cast<uint64_t>(word_count - 1u) * 4u;
          const HexStatus st_c = try_emit_arm64_simple_cond_select(
              words, body_start, body_end, base_addr, ret_addr,
              norm_name, norm_name_len, emit_arena,
              out_text, out_len, out_linemap, out_linemap_count);
          if (st_c != HEX_ERR_UNSUPPORTED) return st_c;
        }
        return HEX_ERR_UNSUPPORTED;
      }
      const uint64_t imm = static_cast<uint64_t>(imm12) << (sh ? 12u : 0u);
      if (r0_is_64) {
        r0_val = is_sub ? (r0_val - imm) : (r0_val + imm);
      } else {
        const uint32_t lhs = static_cast<uint32_t>(r0_val);
        const uint32_t rhs = static_cast<uint32_t>(imm);
        r0_val = static_cast<uint64_t>(is_sub ? static_cast<uint32_t>(lhs - rhs)
                                              : static_cast<uint32_t>(lhs + rhs));
      }
      if (def_addr_count < kMaxDefAddrs) {
        def_addrs[def_addr_count++] = insn_addr;
      }
      continue;
    }

    // Any other instruction: try clean leaf parameter-arithmetic idioms (LSL #1, BFI, MUL)
    // before failing closed.
    if (!has_frame) {
      const uint64_t ret_addr = base_addr + static_cast<uint64_t>(word_count - 1u) * 4u;
      const HexStatus st_p = try_emit_arm64_simple_param_arith(
          words, body_start, body_end, base_addr, ret_addr,
          norm_name, norm_name_len, emit_arena,
          out_text, out_len, out_linemap, out_linemap_count);
      if (st_p != HEX_ERR_UNSUPPORTED) return st_p;
      const HexStatus st_c = try_emit_arm64_simple_cond_select(
          words, body_start, body_end, base_addr, ret_addr,
          norm_name, norm_name_len, emit_arena,
          out_text, out_len, out_linemap, out_linemap_count);
      if (st_c != HEX_ERR_UNSUPPORTED) return st_c;
      return try_emit_arm64_simple_bitwise_arith(
          words, body_start, body_end, base_addr, ret_addr,
          norm_name, norm_name_len, emit_arena,
          out_text, out_len, out_linemap, out_linemap_count);
    }
    return HEX_ERR_UNSUPPORTED;
  }

  // Frame-wrapped void return is not verified; fail closed.
  if (has_frame && !has_r0) {
    return HEX_ERR_UNSUPPORTED;
  }
  // Under JS_PARITY, 64-bit constant returns (uint64 vs int64) and constants >= 100 (hex vs dec,
  // including negative/wrapped values like 0xFFFFFFFF) diverge from JS; fail closed.
  if ((emit_flags & HEX_EMIT_FLAG_JS_PARITY) != 0u && has_r0) {
    if (r0_is_64) {
      return HEX_ERR_UNSUPPORTED;
    }
    const uint32_t masked32 = static_cast<uint32_t>(r0_val);
    if (masked32 >= 100u) {
      return HEX_ERR_UNSUPPORTED;
    }
  }

  const uint64_t ret_addr = base_addr + static_cast<uint64_t>(word_count - 1u) * 4u;

  // Allocate text buffer and linemap on emit_arena (with rollback on OOM).
  const size_t arena_mark = emit_arena.used();
  constexpr uint32_t kTextCap = 1024u;
  char* text_buf = emit_arena.alloc<char>(kTextCap);
  HexLineMapEntry* lm_buf = emit_arena.alloc<HexLineMapEntry>(kMaxLineMapEntries);
  if (!text_buf || !lm_buf) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }
  text_buf[0] = '\0';

  TextWriter w{text_buf, kTextCap, 0u, false};
  uint32_t lm_count = 0u;
  uint32_t cur_line = 1u;

  if (!has_r0) {
    // Pattern A: trivial void return
    // Line 1: void <name>(void)
    w.append_str("void ");
    w.append_bytes(norm_name, norm_name_len);
    w.append_str("(void)\n");
    push_linemap(lm_buf, &lm_count, cur_line, base_addr);
    cur_line++;

    // Line 2: {
    w.append_str("{\n");
    cur_line++;

    // Line 3:     return;
    w.append_str("    return;\n");
    push_linemap(lm_buf, &lm_count, cur_line, ret_addr);
    cur_line++;

    // Line 4: }
    w.append_char('}');
  } else {
    // Pattern B / C: constant-folded integer return (with optional saved frame)
    // Line 1: fixed-width header comment
    w.append_str("/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n");
    push_linemap(lm_buf, &lm_count, cur_line, base_addr);
    cur_line++;

    // Line 2: return type typedef
    if (r0_is_64) {
      w.append_str("typedef __INT64_TYPE__ int64;\n");
    } else {
      w.append_str("typedef __INT32_TYPE__ int32;\n");
    }
    push_linemap(lm_buf, &lm_count, cur_line, base_addr);
    cur_line++;

    if (has_frame) {
      // Line 3: uint64 typedef for frame register save slots
      w.append_str("typedef __UINT64_TYPE__ uint64;\n");
      push_linemap(lm_buf, &lm_count, cur_line, base_addr);
      cur_line++;
    }

    // Signature line
    w.append_str(r0_is_64 ? "int64 " : "int32 ");
    w.append_bytes(norm_name, norm_name_len);
    w.append_str("(void)\n");
    push_linemap(lm_buf, &lm_count, cur_line, base_addr);
    cur_line++;

    // Open brace
    w.append_str("{\n");
    cur_line++;

    if (has_frame) {
      const uint64_t slot0 = static_cast<uint64_t>(-frame_disp);
      const uint64_t slot1 = slot0 - 8u;

      // 4 local declarations
      w.append_str("    uint64 local_m");
      w.append_u64_hex(slot0);
      w.append_str(";\n");
      push_linemap(lm_buf, &lm_count, cur_line, stp_addr);
      cur_line++;

      w.append_str("    uint64 local_x");
      w.append_u64_dec(frame_rt);
      w.append_str(";\n");
      push_linemap(lm_buf, &lm_count, cur_line, stp_addr);
      cur_line++;

      w.append_str("    uint64 local_m");
      w.append_u64_hex(slot1);
      w.append_str(";\n");
      push_linemap(lm_buf, &lm_count, cur_line, stp_addr);
      cur_line++;

      w.append_str("    uint64 local_x");
      w.append_u64_dec(frame_rt2);
      w.append_str(";\n");
      push_linemap(lm_buf, &lm_count, cur_line, stp_addr);
      cur_line++;

      // 2 frame save assignments
      w.append_str("    local_m");
      w.append_u64_hex(slot0);
      w.append_str(" = local_x");
      w.append_u64_dec(frame_rt);
      w.append_str(";\n");
      push_linemap(lm_buf, &lm_count, cur_line, stp_addr);
      cur_line++;

      w.append_str("    local_m");
      w.append_u64_hex(slot1);
      w.append_str(" = local_x");
      w.append_u64_dec(frame_rt2);
      w.append_str(";\n");
      push_linemap(lm_buf, &lm_count, cur_line, stp_addr);
      cur_line++;
    }

    // Return statement line
    w.append_str("    return ");
    if (r0_is_64) {
      w.append_i64_dec(static_cast<int64_t>(r0_val));
    } else {
      w.append_i64_dec(static_cast<int64_t>(static_cast<int32_t>(static_cast<uint32_t>(r0_val))));
    }
    w.append_str(";\n");

    // Record contributing addresses in JS order: last def, earlier defs, then ret
    if (def_addr_count > 0u) {
      push_linemap(lm_buf, &lm_count, cur_line, def_addrs[def_addr_count - 1u]);
      for (uint32_t k = 0u; k + 1u < def_addr_count; ++k) {
        push_linemap(lm_buf, &lm_count, cur_line, def_addrs[k]);
      }
    }
    push_linemap(lm_buf, &lm_count, cur_line, ret_addr);
    cur_line++;

    // Close brace
    w.append_char('}');
  }

  if (w.overflow) {
    emit_arena.restore(arena_mark);
    return HEX_ERR_OOM;
  }

  *out_text = text_buf;
  *out_len = w.len;
  *out_linemap = lm_buf;
  *out_linemap_count = lm_count;
  return HEX_OK;
}

}  // namespace passes
}  // namespace decompiler
}  // namespace hex
