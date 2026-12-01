#ifndef HEX_DECOMPILER_PASSES_ARM64_FRAME_HELPERS_HPP
#define HEX_DECOMPILER_PASSES_ARM64_FRAME_HELPERS_HPP

#include <stddef.h>
#include <stdint.h>

#include <hex_core/hex_core.hpp>
#include "hex_region_decomp.hpp"

namespace hex {
namespace decompiler {
namespace passes {
namespace frame_util {

namespace detail {

constexpr uint32_t kMaxSymbolNameLen = 256u;

constexpr int64_t sign_extend(uint32_t value, uint32_t bits) noexcept {
  const uint64_t mask = (1ULL << bits) - 1ULL;
  const uint64_t sign = 1ULL << (bits - 1u);
  const uint64_t v = static_cast<uint64_t>(value) & mask;
  return static_cast<int64_t>((v ^ sign) - sign);
}

constexpr uint64_t abs_i64_u64(int64_t v) noexcept {
  return (v < 0) ? (static_cast<uint64_t>(-(v + 1)) + 1ULL)
                 : static_cast<uint64_t>(v);
}

constexpr bool is_ascii_alpha(char c) noexcept {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

constexpr bool is_ascii_digit(char c) noexcept {
  return c >= '0' && c <= '9';
}

inline uint32_t write_prefix_and_upper_hex(
    const char* prefix, uint64_t mag, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  static constexpr char kHex[] = "0123456789ABCDEF";

  char digits[16];
  uint32_t dn = 0u;
  do {
    digits[dn++] = kHex[mag & 0xFULL];
    mag >>= 4u;
  } while (mag != 0ULL && dn < 16u);

  uint32_t plen = 0u;
  while (prefix[plen] != '\0') ++plen;

  if (plen + dn + 1u > cap) {
    out[0] = '\0';
    return 0u;
  }

  uint32_t pos = 0u;
  for (uint32_t i = 0u; i < plen; ++i) out[pos++] = prefix[i];
  while (dn > 0u) out[pos++] = digits[--dn];
  out[pos] = '\0';
  return pos;
}

}  // namespace detail

// Decode `stp x29, x30, [sp, #-N]!` (64-bit pre-indexed, N >= 16, 16-byte aligned).
inline bool decode_stp_fp_lr_pre(uint32_t w, uint32_t* out_frame_bytes) noexcept {
  if ((w & 0xFFC00000u) != 0xA9800000u) return false;
  const uint32_t rt = w & 31u;
  const uint32_t rn = (w >> 5u) & 31u;
  const uint32_t rt2 = (w >> 10u) & 31u;
  if (rt != 29u || rt2 != 30u || rn != 31u) return false;
  const int64_t imm7 = detail::sign_extend((w >> 15u) & 0x7Fu, 7u);
  if (imm7 >= 0) return false;
  const uint64_t bytes = static_cast<uint64_t>(-imm7) * 8ULL;
  if (bytes < 16ULL || (bytes & 15ULL) != 0ULL || bytes > 512ULL) return false;
  if (out_frame_bytes) *out_frame_bytes = static_cast<uint32_t>(bytes);
  return true;
}

// Decode `ldp x29, x30, [sp], #N` (64-bit post-indexed, N >= 16, 16-byte aligned).
inline bool decode_ldp_fp_lr_post(uint32_t w, uint32_t* out_frame_bytes) noexcept {
  if ((w & 0xFFC00000u) != 0xA8C00000u) return false;
  const uint32_t rt = w & 31u;
  const uint32_t rn = (w >> 5u) & 31u;
  const uint32_t rt2 = (w >> 10u) & 31u;
  if (rt != 29u || rt2 != 30u || rn != 31u) return false;
  const int64_t imm7 = detail::sign_extend((w >> 15u) & 0x7Fu, 7u);
  if (imm7 <= 0) return false;
  const uint64_t bytes = static_cast<uint64_t>(imm7) * 8ULL;
  if (bytes < 16ULL || (bytes & 15ULL) != 0ULL || bytes > 512ULL) return false;
  if (out_frame_bytes) *out_frame_bytes = static_cast<uint32_t>(bytes);
  return true;
}

// Decode direct branch-with-link `bl #imm26` (strictly rejects unconditional `b`).
inline bool decode_bl_target(uint32_t w, uint64_t pc, uint64_t* out_target) noexcept {
  if ((w & 0xFC000000u) != 0x94000000u) return false;
  const int64_t delta = detail::sign_extend(w & 0x03FFFFFFu, 26u) * 4LL;
  if (out_target) *out_target = pc + static_cast<uint64_t>(delta);
  return true;
}

// Decode `adrp xd, #page` (strictly rejects `adr` and xzr/sp destination).
inline bool decode_adrp_target(
    uint32_t w, uint64_t pc, uint8_t* out_rd, uint64_t* out_page) noexcept {
  if ((w & 0x9F000000u) != 0x90000000u) return false;
  const uint8_t rd = static_cast<uint8_t>(w & 31u);
  if (rd >= 31u) return false;
  const uint32_t raw_imm = (((w >> 5u) & 0x7FFFFu) << 2u) | ((w >> 29u) & 3u);
  const int64_t imm = detail::sign_extend(raw_imm, 21u);
  if (out_rd) *out_rd = rd;
  if (out_page) *out_page = (pc & ~0xFFFULL) + (static_cast<uint64_t>(imm) << 12u);
  return true;
}

// Decode canonical indirect call `blr xn` (strictly rejects PAC blraa/blrab/blraaz/blrabz, br, ret, xzr).
inline bool decode_blr_reg(uint32_t w, uint8_t* out_rn) noexcept {
  if ((w & 0xFFFFFC1Fu) != 0xD63F0000u) return false;
  const uint8_t rn = static_cast<uint8_t>((w >> 5u) & 31u);
  if (rn >= 31u) return false;
  if (out_rn) *out_rn = rn;
  return true;
}

// Validate a C identifier symbol name (rejects ObjC selectors, newlines, NULs, leading digits, non-ident chars).
inline bool is_valid_c_symbol_name(const char* s, uint32_t len) noexcept {
  if (!s || len == 0u || len > detail::kMaxSymbolNameLen) return false;
  const char c0 = s[0];
  if (!detail::is_ascii_alpha(c0) && c0 != '_') return false;
  for (uint32_t i = 1u; i < len; ++i) {
    const char c = s[i];
    if (!detail::is_ascii_alpha(c) && !detail::is_ascii_digit(c) && c != '_') {
      return false;
    }
  }
  return true;
}

// Format signed stack coordinate matching JS oracle (`local_0`, `local_m<HEX>`, `local_p<HEX>`).
// Returns bytes written (excluding NUL), or 0 on invalid arguments / insufficient capacity.
inline uint32_t format_signed_stack_slot(int64_t signed_off, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  if (signed_off == 0) {
    static constexpr char kZero[] = "local_0";
    if (8u > cap) {
      out[0] = '\0';
      return 0u;
    }
    for (uint32_t i = 0u; i < 8u; ++i) out[i] = kZero[i];
    return 7u;
  }
  const uint64_t mag = detail::abs_i64_u64(signed_off);
  return detail::write_prefix_and_upper_hex(signed_off < 0 ? "local_m" : "local_p", mag, out, cap);
}

// Format signed stack variable name matching JS semantic-core (`var_<HEX>`, `var_m<HEX>`).
inline uint32_t format_var_stack_slot(int64_t signed_off, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  const uint64_t mag = detail::abs_i64_u64(signed_off);
  return detail::write_prefix_and_upper_hex(signed_off < 0 ? "var_m" : "var_", mag, out, cap);
}

// Decode 64-bit `add xd, sp, #imm12{, lsl #12}` (stack slot address-of `&slot`).
// Strictly rejects `Rd == 31` (SP) and reserved shift encodings (`shift[1] == 1`).
inline bool decode_add_sp_imm(
    uint32_t w, uint8_t* out_rd, uint32_t* out_imm) noexcept {
  if ((w & 0xFF800000u) != 0x91000000u) return false;
  const uint32_t rn = (w >> 5u) & 31u;
  const uint32_t rd = w & 31u;
  if (rn != 31u || rd >= 31u) return false;
  const uint32_t imm12 = (w >> 10u) & 0xFFFu;
  const uint32_t sh = (w >> 22u) & 1u;
  if (out_rd) *out_rd = static_cast<uint8_t>(rd);
  if (out_imm) *out_imm = sh ? (imm12 << 12u) : imm12;
  return true;
}

// Decode 64-bit `add/sub xd, x29, #imm12{, lsl #12}` (frame-pointer slot address-of).
inline bool decode_fp_imm_addr(
    uint32_t w, uint8_t* out_rd, int32_t* out_signed_off) noexcept {
  const uint32_t op = w & 0xFF800000u;
  if (op != 0x91000000u && op != 0xD1000000u) return false;
  const uint32_t rn = (w >> 5u) & 31u;
  const uint32_t rd = w & 31u;
  if (rn != 29u || rd >= 31u) return false;
  const uint32_t imm12 = (w >> 10u) & 0xFFFu;
  const uint32_t sh = (w >> 22u) & 1u;
  const int32_t mag = static_cast<int32_t>(sh ? (imm12 << 12u) : imm12);
  if (out_rd) *out_rd = static_cast<uint8_t>(rd);
  if (out_signed_off) *out_signed_off = (op == 0xD1000000u) ? -mag : mag;
  return true;
}

// Decode 64-bit `sub sp, sp, #imm12{, lsl #12}` (fixed-frame prologue).
inline bool decode_sub_sp_imm(uint32_t w, uint32_t* out_bytes) noexcept {
  if ((w & 0xFF800000u) != 0xD1000000u) return false;
  const uint32_t rn = (w >> 5u) & 31u;
  const uint32_t rd = w & 31u;
  if (rn != 31u || rd != 31u) return false;
  const uint32_t imm12 = (w >> 10u) & 0xFFFu;
  const uint32_t sh = (w >> 22u) & 1u;
  const uint32_t bytes = sh ? (imm12 << 12u) : imm12;
  if (bytes == 0u) return false;
  if (out_bytes) *out_bytes = bytes;
  return true;
}

// Decode 64-bit `add sp, sp, #imm12{, lsl #12}` (fixed-frame epilogue).
inline bool decode_add_sp_sp_imm(uint32_t w, uint32_t* out_bytes) noexcept {
  if ((w & 0xFF800000u) != 0x91000000u) return false;
  const uint32_t rn = (w >> 5u) & 31u;
  const uint32_t rd = w & 31u;
  if (rn != 31u || rd != 31u) return false;
  const uint32_t imm12 = (w >> 10u) & 0xFFFu;
  const uint32_t sh = (w >> 22u) & 1u;
  const uint32_t bytes = sh ? (imm12 << 12u) : imm12;
  if (bytes == 0u) return false;
  if (out_bytes) *out_bytes = bytes;
  return true;
}

// Decode `add x29, sp, #imm12{, lsl #12}` (includes `mov x29, sp` when imm12 == 0).
inline bool decode_set_fp_from_sp(uint32_t w, uint32_t* out_fp_off) noexcept {
  uint8_t rd = 0u;
  uint32_t imm = 0u;
  if (!decode_add_sp_imm(w, &rd, &imm) || rd != 29u) return false;
  if (out_fp_off) *out_fp_off = imm;
  return true;
}

// Detect dynamic SP mutations used by VLA / alloca (`sub sp, sp, xN{, uxtx}`,
// `add sp, sp, xN`, `and sp, sp, #imm`, or `mov sp, xN` where xN != x29).
// Constant `sub/add sp, sp, #imm` and `mov sp, x29` return false.
inline bool is_dynamic_sp_mutation(uint32_t w) noexcept {
  // 1. 64-bit ADD/SUB (extended register) writing SP (Rd == 31):
  //    encoding: 1 op 0 01011 00 1 Rm(5) opt(3) imm3(3) Rn(5) Rd(5)
  if ((w & 0x9FE0001Fu) == 0x8B20001Fu) {
    return true;
  }
  // 2. 64-bit AND (immediate) writing SP for VLA alignment: `and sp, sp, #imm`
  //    encoding: 1 00 100100 N(1) immr(6) imms(6) Rn(5)=31 Rd(5)=31
  if ((w & 0xFF8003FFu) == 0x920003FFu) {
    return true;
  }
  // 3. `mov sp, xn` (`add sp, xn, #0`) where Rn != 29 (x29) and Rn != 31 (sp)
  if ((w & 0xFF80001Fu) == 0x9100001Fu) {
    const uint32_t rn = (w >> 5u) & 31u;
    if (rn != 29u && rn != 31u) return true;
  }
  return false;
}

// Normalize a frame-pointer-relative offset (`x29 + fp_rel_off`) into the unified
// entry-SP-relative signed coordinate (`sp_rel_off - frame_size`), where
// `x29 == sp + fp_from_sp` and `sp == entry_sp - frame_size`.
constexpr int64_t normalize_fp_offset_to_entry_sp(
    int64_t fp_rel_off, int64_t fp_from_sp, int64_t frame_size) noexcept {
  return (fp_from_sp - frame_size) + fp_rel_off;
}

// Normalize a stack/frame-pointer alias access (`alias = sp + alias_sp_off`,
// `*(T *)(alias + disp)`) into a constant SP-relative offset `alias_sp_off + disp`,
// returning false on signed 32-bit overflow.
inline bool normalize_alias_stack_offset(
    int64_t alias_sp_off, int64_t access_disp, int32_t* out_sp_off) noexcept {
  const int64_t sum = alias_sp_off + access_disp;
  if (sum < -0x7FFFFFFFll || sum > 0x7FFFFFFFll) return false;
  if (out_sp_off) *out_sp_off = static_cast<int32_t>(sum);
  return true;
}

// Fold chained fixed-frame prologue instructions (`stp x29, x30, [sp, #-N]!`,
// `sub sp, sp, #N`, `add x29, sp, #C`) into unified entry-SP-relative coordinates.
// Returns false (fail-closed) if any dynamic SP mutation (VLA/alloca) is present.
inline bool fold_fixed_frame_prologues(
    const uint32_t* insns, uint32_t count,
    int32_t* out_sp_from_entry, int32_t* out_fp_from_entry,
    uint8_t* out_has_fp) noexcept {
  int64_t sp_from_entry = 0ll;
  int64_t fp_from_entry = 0ll;
  bool has_fp = false;
  for (uint32_t i = 0u; i < count; ++i) {
    const uint32_t w = insns[i];
    if (is_dynamic_sp_mutation(w)) {
      if (out_has_fp) *out_has_fp = 0u;
      return false;
    }
    uint32_t bytes = 0u;
    if (decode_stp_fp_lr_pre(w, &bytes) || decode_sub_sp_imm(w, &bytes)) {
      sp_from_entry -= static_cast<int64_t>(bytes);
      continue;
    }
    if (decode_ldp_fp_lr_post(w, &bytes) || decode_add_sp_sp_imm(w, &bytes)) {
      sp_from_entry += static_cast<int64_t>(bytes);
      continue;
    }
    uint32_t fp_off = 0u;
    if (decode_set_fp_from_sp(w, &fp_off)) {
      fp_from_entry = sp_from_entry + static_cast<int64_t>(fp_off);
      has_fp = true;
    }
  }
  if (sp_from_entry < -0x7FFFFFFFll || sp_from_entry > 0x7FFFFFFFll ||
      fp_from_entry < -0x7FFFFFFFll || fp_from_entry > 0x7FFFFFFFll) {
    return false;
  }
  if (out_sp_from_entry) *out_sp_from_entry = static_cast<int32_t>(sp_from_entry);
  if (out_fp_from_entry) *out_fp_from_entry = static_cast<int32_t>(fp_from_entry);
  if (out_has_fp) *out_has_fp = has_fp ? 1u : 0u;
  return true;
}

// Map width_bytes + HEX_STACK_TYPE_HINT_* to natural C type declaration prefix (with trailing space).
inline bool format_natural_c_type(
    uint16_t width_bytes, uint32_t type_id,
    const char** out_ctype, uint32_t* out_len) noexcept {
  const char* ctype = nullptr;
  uint32_t tlen = 0u;
  if (type_id == HEX_STACK_TYPE_HINT_FLOAT && width_bytes == 4u) {
    ctype = "float "; tlen = 6u;
  } else if (type_id == HEX_STACK_TYPE_HINT_DOUBLE && width_bytes == 8u) {
    ctype = "double "; tlen = 7u;
  } else if (type_id == HEX_STACK_TYPE_HINT_PTR && width_bytes == 8u) {
    ctype = "uintptr_t "; tlen = 10u;
  } else {
    const bool is_signed = (type_id == HEX_STACK_TYPE_HINT_SIGNED);
    switch (width_bytes) {
      case 1u:  ctype = is_signed ? "int8_t "  : "uint8_t ";  tlen = is_signed ? 7u : 8u; break;
      case 2u:  ctype = is_signed ? "int16_t " : "uint16_t "; tlen = is_signed ? 8u : 9u; break;
      case 4u:  ctype = is_signed ? "int32_t " : "uint32_t "; tlen = is_signed ? 8u : 9u; break;
      case 8u:  ctype = is_signed ? "int64_t " : "uint64_t "; tlen = is_signed ? 8u : 9u; break;
      case 16u: ctype = "uint128 ";  tlen = 8u; break;
      default:  return false;
    }
  }
  if (out_ctype) *out_ctype = ctype;
  if (out_len) *out_len = tlen;
  return true;
}


// Map standard C integer/float type token to byte width and signedness.
inline bool parse_c_scalar_type(
    const char* s, uint32_t len, uint16_t* out_width, bool* out_signed) noexcept {
  if (!s || len == 0u) return false;
  auto eq = [&](const char* lit) -> bool {
    uint32_t i = 0u;
    while (lit[i] != '\0' && i < len) {
      if (s[i] != lit[i]) return false;
      ++i;
    }
    return lit[i] == '\0' && i == len;
  };
  if (eq("uint8_t") || eq("unsigned char")) {
    if (out_width) *out_width = 1u;
    if (out_signed) *out_signed = false;
    return true;
  }
  if (eq("int8_t") || eq("char") || eq("signed char")) {
    if (out_width) *out_width = 1u;
    if (out_signed) *out_signed = true;
    return true;
  }
  if (eq("uint16_t") || eq("unsigned short")) {
    if (out_width) *out_width = 2u;
    if (out_signed) *out_signed = false;
    return true;
  }
  if (eq("int16_t") || eq("short")) {
    if (out_width) *out_width = 2u;
    if (out_signed) *out_signed = true;
    return true;
  }
  if (eq("uint32_t") || eq("uint32") || eq("unsigned int") || eq("float")) {
    if (out_width) *out_width = 4u;
    if (out_signed) *out_signed = false;
    return true;
  }
  if (eq("int32_t") || eq("int32") || eq("int")) {
    if (out_width) *out_width = 4u;
    if (out_signed) *out_signed = true;
    return true;
  }
  if (eq("uint64_t") || eq("uint64") || eq("uintptr_t") || eq("size_t") || eq("double")) {
    if (out_width) *out_width = 8u;
    if (out_signed) *out_signed = false;
    return true;
  }
  if (eq("int64_t") || eq("int64") || eq("ssize_t")) {
    if (out_width) *out_width = 8u;
    if (out_signed) *out_signed = true;
    return true;
  }
  if (eq("uint128")) {
    if (out_width) *out_width = 16u;
    if (out_signed) *out_signed = false;
    return true;
  }
  return false;
}

// Format concise `v_<HEX>` / `v_m<HEX>` local variable name for promoted stack slots.
inline uint32_t format_v_stack_web(
    int64_t signed_off, uint32_t web_id, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  const uint64_t mag = detail::abs_i64_u64(signed_off);
  const uint32_t base_len = detail::write_prefix_and_upper_hex(
      signed_off < 0 ? "v_m" : "v_", mag, out, cap);
  if (base_len == 0u || web_id == 0u) return base_len;
  char digits[10];
  uint32_t dn = 0u;
  uint32_t v = web_id;
  do {
    digits[dn++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  } while (v != 0u && dn < 10u);
  if (dn + 2u > cap || base_len > cap - dn - 2u) {
    out[0] = '\0';
    return 0u;
  }
  uint32_t pos = base_len;
  out[pos++] = '_';
  while (dn > 0u) out[pos++] = digits[--dn];
  out[pos] = '\0';
  return pos;
}

// Format clean IDA-style local variable name (`local_<HEX>`, `local_m<HEX>`)
// matching `local_...` convention for promoted stack slots.
inline uint32_t format_local_stack_web(
    int64_t signed_off, uint32_t web_id, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  const uint64_t mag = detail::abs_i64_u64(signed_off);
  const uint32_t base_len = detail::write_prefix_and_upper_hex(
      signed_off < 0 ? "local_m" : "local_", mag, out, cap);
  if (base_len == 0u || web_id == 0u) return base_len;
  char digits[10];
  uint32_t dn = 0u;
  uint32_t v = web_id;
  do {
    digits[dn++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  } while (v != 0u && dn < 10u);
  if (dn + 2u > cap || base_len > cap - dn - 2u) {
    out[0] = '\0';
    return 0u;
  }
  uint32_t pos = base_len;
  out[pos++] = '_';
  while (dn > 0u) out[pos++] = digits[--dn];
  out[pos] = '\0';
  return pos;
}

// Emission classification for a stack web produced by `hex_stack_web_split`.
enum class StackSlotEmitKind : uint8_t {
  Scalar = 0u,
  ByrefScalar = 1u,
  ArrayBuffer = 2u,
  TypedArray = 3u,
  StructLocal = 4u,
};

inline bool is_scalar_slot_width(uint16_t width_bytes) noexcept {
  return width_bytes == 1u || width_bytes == 2u || width_bytes == 4u ||
         width_bytes == 8u || width_bytes == 16u;
}

// Normalize a scaled pointer-subscript access `((T *)alias)[elem_idx]`
// (e.g. `((uint32_t *)var4)[-2]` -> disp = -8, `((uint32_t *)stack_ptr)[8]` -> disp = +32)
// into a constant SP-relative offset `alias_sp_off + elem_idx * elem_width`.
inline bool normalize_scaled_alias_subscript(
    int64_t alias_sp_off, int64_t elem_idx, uint16_t elem_width,
    int32_t* out_sp_off) noexcept {
  if (!is_scalar_slot_width(elem_width)) return false;
  const int64_t disp = elem_idx * static_cast<int64_t>(elem_width);
  return normalize_alias_stack_offset(alias_sp_off, disp, out_sp_off);
}

inline uint16_t decode_stack_web_elem_width(uint16_t web_flags) noexcept {
  const uint16_t code = static_cast<uint16_t>(
      (web_flags & HEX_STACK_WEB_ELEM_WIDTH_MASK) >> HEX_STACK_WEB_ELEM_WIDTH_SHIFT);
  switch (code) {
    case 1u: return 1u;
    case 2u: return 2u;
    case 3u: return 4u;
    case 4u: return 8u;
    case 5u: return 16u;
    default: return 0u;
  }
}

inline StackSlotEmitKind classify_stack_web_emit_kind(
    uint16_t web_flags, uint16_t width_bytes) noexcept {
  if ((web_flags & HEX_STACK_WEB_FLAG_TYPED_ARRAY) != 0u) {
    const uint16_t ew = decode_stack_web_elem_width(web_flags);
    if (is_scalar_slot_width(ew) && width_bytes >= ew && (width_bytes % ew) == 0u) {
      return StackSlotEmitKind::TypedArray;
    }
  }
  if ((web_flags & HEX_STACK_WEB_FLAG_STRUCT_LOCAL) != 0u && width_bytes > 0u) {
    return StackSlotEmitKind::StructLocal;
  }
  if ((web_flags & HEX_STACK_WEB_FLAG_ARRAY_BUFFER) != 0u ||
      (web_flags & HEX_STACK_WEB_FLAG_PARTIAL_OVERLAP) != 0u ||
      (web_flags & HEX_STACK_WEB_FLAG_WIDTH_MISMATCH) != 0u) {
    return StackSlotEmitKind::ArrayBuffer;
  }
  if ((web_flags & HEX_STACK_WEB_FLAG_BYREF_SCALAR) != 0u &&
      is_scalar_slot_width(width_bytes)) {
    return StackSlotEmitKind::ByrefScalar;
  }
  if ((web_flags & HEX_STACK_WEB_FLAG_ESCAPED) != 0u) {
    return StackSlotEmitKind::ArrayBuffer;
  }
  return is_scalar_slot_width(width_bytes) ? StackSlotEmitKind::Scalar
                                           : StackSlotEmitKind::ArrayBuffer;
}

// Format typed local array name (`arr_<HEX>`, `arr_m<HEX>`).
inline uint32_t format_typed_array_name(
    int64_t signed_off, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  const uint64_t mag = detail::abs_i64_u64(signed_off);
  return detail::write_prefix_and_upper_hex(
      signed_off < 0 ? "arr_m" : "arr_", mag, out, cap);
}

// Format C local typed array declaration (e.g. `uint32_t arr_10[12] = {0};`).
inline uint32_t format_typed_array_decl(
    int64_t signed_off, uint16_t elem_width, uint16_t total_bytes, bool is_signed,
    char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u || !is_scalar_slot_width(elem_width) ||
      total_bytes < elem_width || (total_bytes % elem_width) != 0u) {
    if (out && cap > 0u) out[0] = '\0';
    return 0u;
  }
  const char* ctype = nullptr;
  switch (elem_width) {
    case 1u:  ctype = is_signed ? "int8_t " : "uint8_t "; break;
    case 2u:  ctype = is_signed ? "int16_t " : "uint16_t "; break;
    case 4u:  ctype = is_signed ? "int32_t " : "uint32_t "; break;
    case 8u:  ctype = is_signed ? "int64_t " : "uint64_t "; break;
    case 16u: ctype = "uint128 "; break;
    default:  out[0] = '\0'; return 0u;
  }
  char name[32];
  const uint32_t nlen = format_typed_array_name(signed_off, name, sizeof(name));
  if (nlen == 0u) {
    out[0] = '\0';
    return 0u;
  }
  const uint32_t count = static_cast<uint32_t>(total_bytes / elem_width);
  char digits[10];
  uint32_t dn = 0u;
  uint32_t v = count;
  do {
    digits[dn++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  } while (v != 0u && dn < 10u);
  static constexpr char kSuffix[] = "] = {0};";
  uint32_t tlen = 0u;
  while (ctype[tlen] != '\0') ++tlen;
  const uint32_t total = tlen + nlen + 1u + dn + 8u;
  if (total + 1u > cap) {
    out[0] = '\0';
    return 0u;
  }
  uint32_t pos = 0u;
  for (uint32_t i = 0u; i < tlen; ++i) out[pos++] = ctype[i];
  for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
  out[pos++] = '[';
  while (dn > 0u) out[pos++] = digits[--dn];
  for (uint32_t i = 0u; i < 8u; ++i) out[pos++] = kSuffix[i];
  out[pos] = '\0';
  return pos;
}

// Format a constant-offset element access into a promoted TypedArray:
// - ADDR_OF at base_off -> `arr_<HEX>`
// - ADDR_OF at base_off + k*elem_width -> `&arr_<HEX>[k]`
// - LOAD/STORE at base_off + k*elem_width -> `arr_<HEX>[k]`
inline uint32_t format_typed_array_elem_access(
    int64_t base_off, int64_t access_off, uint16_t elem_width, uint16_t total_bytes,
    uint16_t access_kind, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u || !is_scalar_slot_width(elem_width)) {
    if (out && cap > 0u) out[0] = '\0';
    return 0u;
  }
  const int64_t rel = access_off - base_off;
  if (rel < 0ll || rel >= static_cast<int64_t>(total_bytes) ||
      (rel % static_cast<int64_t>(elem_width)) != 0ll) {
    out[0] = '\0';
    return 0u;
  }
  char name[32];
  const uint32_t nlen = format_typed_array_name(base_off, name, sizeof(name));
  if (nlen == 0u) {
    out[0] = '\0';
    return 0u;
  }
  const uint32_t idx = static_cast<uint32_t>(rel / static_cast<int64_t>(elem_width));
  if (access_kind == HEX_STACK_ACCESS_ADDR_OF && idx == 0u) {
    if (nlen + 1u > cap) {
      out[0] = '\0';
      return 0u;
    }
    for (uint32_t i = 0u; i < nlen; ++i) out[i] = name[i];
    out[nlen] = '\0';
    return nlen;
  }
  char digits[10];
  uint32_t dn = 0u;
  uint32_t v = idx;
  do {
    digits[dn++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  } while (v != 0u && dn < 10u);
  const bool need_amp = (access_kind == HEX_STACK_ACCESS_ADDR_OF);
  const uint32_t total = (need_amp ? 1u : 0u) + nlen + 1u + dn + 1u;
  if (total + 1u > cap) {
    out[0] = '\0';
    return 0u;
  }
  uint32_t pos = 0u;
  if (need_amp) out[pos++] = '&';
  for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
  out[pos++] = '[';
  while (dn > 0u) out[pos++] = digits[--dn];
  out[pos++] = ']';
  out[pos] = '\0';
  return pos;
}

// Format stack variable name with optional web_id suffix for split live ranges
// (`var_10` when web_id == 0, `var_10_1` when web_id == 1, preventing redefinition).
inline uint32_t format_var_stack_web(
    int64_t signed_off, uint32_t web_id, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  const uint32_t base_len = format_var_stack_slot(signed_off, out, cap);
  if (base_len == 0u || web_id == 0u) return base_len;
  char digits[10];
  uint32_t dn = 0u;
  uint32_t v = web_id;
  do {
    digits[dn++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  } while (v != 0u && dn < 10u);
  if (dn + 2u > cap || base_len > cap - dn - 2u) {
    out[0] = '\0';
    return 0u;
  }
  uint32_t pos = base_len;
  out[pos++] = '_';
  while (dn > 0u) out[pos++] = digits[--dn];
  out[pos] = '\0';
  return pos;
}

// Format address-of expression for a BYREF scalar stack local (`&var_<HEX>`, `&var_m<HEX>`).
inline uint32_t format_byref_scalar_addr(
    int64_t signed_off, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  const uint64_t mag = detail::abs_i64_u64(signed_off);
  return detail::write_prefix_and_upper_hex(
      signed_off < 0 ? "&var_m" : "&var_", mag, out, cap);
}

// GCC-14 `-Wint-conversion`-safe address-of expression for integer-register assignment:
// `(uintptr_t)&var_<HEX>` / `(uintptr_t)&var_m<HEX>`.
inline uint32_t format_byref_scalar_addr_uintptr(
    int64_t signed_off, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u) return 0u;
  const uint64_t mag = detail::abs_i64_u64(signed_off);
  return detail::write_prefix_and_upper_hex(
      signed_off < 0 ? "(uintptr_t)&var_m" : "(uintptr_t)&var_", mag, out, cap);
}

// Format 16-byte aligned local struct byte-storage declaration (`_Alignas(16) uint8_t arr_<HEX>[N] = {0};`)
// so 64-bit / 128-bit field accesses inside StructLocal never suffer unaligned UB/crashes.
inline uint32_t format_aligned_struct_local_decl(
    int64_t signed_off, uint16_t total_bytes, char* out, uint32_t cap) noexcept {
  if (!out || cap == 0u || total_bytes == 0u) {
    if (out && cap > 0u) out[0] = '\0';
    return 0u;
  }
  static constexpr char kAlign[] = "_Alignas(16) ";
  constexpr uint32_t kAlignLen = 13u;
  if (cap <= kAlignLen + 1u) {
    out[0] = '\0';
    return 0u;
  }
  char inner[64];
  const uint32_t ilen = format_typed_array_decl(
      signed_off, 1u, total_bytes, false, inner, sizeof(inner));
  if (ilen == 0u || ilen > cap - kAlignLen - 1u) {
    out[0] = '\0';
    return 0u;
  }
  uint32_t pos = 0u;
  for (uint32_t i = 0u; i < kAlignLen; ++i) out[pos++] = kAlign[i];
  for (uint32_t i = 0u; i < ilen; ++i) out[pos++] = inner[i];
  out[pos] = '\0';
  return pos;
}

// Format C local variable declaration for a promoted scalar or BYREF scalar slot
// (e.g. `uint32_t var_10 = 0;`, `int32_t var_14 = 0;`, `uint64_t var_18 = 0;`).
inline uint32_t format_byref_scalar_decl(
    int64_t signed_off, uint16_t width_bytes, bool is_signed,
    char* out, uint32_t cap, uint32_t web_id = 0u, bool zero_init = true) noexcept {
  if (!out || cap == 0u || !is_scalar_slot_width(width_bytes)) {
    if (out && cap > 0u) out[0] = '\0';
    return 0u;
  }
  const char* ctype = nullptr;
  switch (width_bytes) {
    case 1u:  ctype = is_signed ? "int8_t " : "uint8_t "; break;
    case 2u:  ctype = is_signed ? "int16_t " : "uint16_t "; break;
    case 4u:  ctype = is_signed ? "int32_t " : "uint32_t "; break;
    case 8u:  ctype = is_signed ? "int64_t " : "uint64_t "; break;
    case 16u: ctype = "uint128 "; break;
    default:  out[0] = '\0'; return 0u;
  }
  char name[48];
  const uint32_t nlen = format_var_stack_web(signed_off, web_id, name, sizeof(name));
  if (nlen == 0u) {
    out[0] = '\0';
    return 0u;
  }
  const char* suffix = zero_init ? " = 0;" : ";";
  const uint32_t slen = zero_init ? 5u : 1u;
  uint32_t tlen = 0u;
  while (ctype[tlen] != '\0') ++tlen;
  const uint32_t total = tlen + nlen + slen;
  if (total + 1u > cap) {
    out[0] = '\0';
    return 0u;
  }
  uint32_t pos = 0u;
  for (uint32_t i = 0u; i < tlen; ++i) out[pos++] = ctype[i];
  for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
  for (uint32_t i = 0u; i < slen; ++i) out[pos++] = suffix[i];
  out[pos] = '\0';
  return pos;
}

// Format a stack slot access expression using its web classification:
// - ByrefScalar + ADDR_OF -> `&var_<HEX>`
// - ByrefScalar + LOAD/STORE -> `var_<HEX>`
// - Scalar -> `var_<HEX>` (or `var_<HEX>_<web_id>` when split)
// - ArrayBuffer -> returns 0 (caller falls back to array/stack_buf emission)
inline uint32_t format_stack_slot_access_ex(
    int64_t signed_off, uint16_t web_flags, uint16_t access_kind,
    uint16_t width_bytes, bool cast_addr_to_uintptr,
    char* out, uint32_t cap, uint32_t web_id = 0u) noexcept {
  if (!out || cap == 0u) return 0u;
  const StackSlotEmitKind kind = classify_stack_web_emit_kind(web_flags, width_bytes);
  if (kind == StackSlotEmitKind::ArrayBuffer) {
    out[0] = '\0';
    return 0u;
  }
  if (kind == StackSlotEmitKind::StructLocal) {
    if (access_kind != HEX_STACK_ACCESS_ADDR_OF) {
      out[0] = '\0';
      return 0u;
    }
    char name[32];
    const uint32_t nlen = format_typed_array_name(signed_off, name, sizeof(name));
    if (nlen == 0u) { out[0] = '\0'; return 0u; }
    if (!cast_addr_to_uintptr) {
      if (nlen + 1u > cap) { out[0] = '\0'; return 0u; }
      for (uint32_t i = 0u; i < nlen; ++i) out[i] = name[i];
      out[nlen] = '\0';
      return nlen;
    }
    static constexpr char kCast[] = "(uintptr_t)";
    constexpr uint32_t kCastLen = 11u;
    if (nlen + kCastLen + 1u > cap) { out[0] = '\0'; return 0u; }
    uint32_t pos = 0u;
    for (uint32_t i = 0u; i < kCastLen; ++i) out[pos++] = kCast[i];
    for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
    out[pos] = '\0';
    return pos;
  }
  if (kind == StackSlotEmitKind::TypedArray) {
    const uint16_t ew = decode_stack_web_elem_width(web_flags);
    if (!cast_addr_to_uintptr || access_kind != HEX_STACK_ACCESS_ADDR_OF) {
      return format_typed_array_elem_access(
          signed_off, signed_off, ew, width_bytes, access_kind, out, cap);
    }
    char inner[48];
    const uint32_t ilen = format_typed_array_elem_access(
        signed_off, signed_off, ew, width_bytes, access_kind, inner, sizeof(inner));
    static constexpr char kCast[] = "(uintptr_t)";
    constexpr uint32_t kCastLen = 11u;
    if (ilen == 0u || ilen + kCastLen + 1u > cap) { out[0] = '\0'; return 0u; }
    uint32_t pos = 0u;
    for (uint32_t i = 0u; i < kCastLen; ++i) out[pos++] = kCast[i];
    for (uint32_t i = 0u; i < ilen; ++i) out[pos++] = inner[i];
    out[pos] = '\0';
    return pos;
  }
  if (kind == StackSlotEmitKind::ByrefScalar &&
      access_kind == HEX_STACK_ACCESS_ADDR_OF) {
    return cast_addr_to_uintptr
        ? format_byref_scalar_addr_uintptr(signed_off, out, cap)
        : format_byref_scalar_addr(signed_off, out, cap);
  }
  return format_var_stack_web(signed_off, web_id, out, cap);
}

inline uint32_t format_stack_slot_access(
    int64_t signed_off, uint16_t web_flags, uint16_t access_kind,
    uint16_t width_bytes, char* out, uint32_t cap, uint32_t web_id = 0u) noexcept {
  return format_stack_slot_access_ex(
      signed_off, web_flags, access_kind, width_bytes, false, out, cap, web_id);
}

// Format a stack slot access at an arbitrary byte offset `access_off` within a web
// rooted at `base_off` (supports TypedArray element indexing `arr_<HEX>[k]` and
// StructLocal base/offset without raw `local_buf` or `((uint32_t *)var4)` casts).
inline uint32_t format_stack_slot_access_at(
    int64_t base_off, int64_t access_off, uint16_t web_flags, uint16_t access_kind,
    uint16_t web_width_bytes, uint16_t access_width_bytes,
    bool cast_addr_to_uintptr, char* out, uint32_t cap, uint32_t web_id = 0u) noexcept {
  if (!out || cap == 0u) return 0u;
  const StackSlotEmitKind kind = classify_stack_web_emit_kind(web_flags, web_width_bytes);
  if (kind == StackSlotEmitKind::TypedArray) {
    const uint16_t ew = decode_stack_web_elem_width(web_flags);
    if (!cast_addr_to_uintptr || access_kind != HEX_STACK_ACCESS_ADDR_OF) {
      return format_typed_array_elem_access(
          base_off, access_off, ew, web_width_bytes, access_kind, out, cap);
    }
    char inner[48];
    const uint32_t ilen = format_typed_array_elem_access(
        base_off, access_off, ew, web_width_bytes, access_kind, inner, sizeof(inner));
    static constexpr char kCast[] = "(uintptr_t)";
    constexpr uint32_t kCastLen = 11u;
    if (ilen == 0u || ilen + kCastLen + 1u > cap) { out[0] = '\0'; return 0u; }
    uint32_t pos = 0u;
    for (uint32_t i = 0u; i < kCastLen; ++i) out[pos++] = kCast[i];
    for (uint32_t i = 0u; i < ilen; ++i) out[pos++] = inner[i];
    out[pos] = '\0';
    return pos;
  }
  if (kind == StackSlotEmitKind::StructLocal) {
    const int64_t rel = access_off - base_off;
    if (rel < 0ll || rel >= static_cast<int64_t>(web_width_bytes)) {
      out[0] = '\0';
      return 0u;
    }
    if (access_kind == HEX_STACK_ACCESS_ADDR_OF && rel == 0ll) {
      return format_stack_slot_access_ex(
          base_off, web_flags, access_kind, web_width_bytes,
          cast_addr_to_uintptr, out, cap, web_id);
    }
    char name[32];
    const uint32_t nlen = format_typed_array_name(base_off, name, sizeof(name));
    if (nlen == 0u) { out[0] = '\0'; return 0u; }
    if (access_kind == HEX_STACK_ACCESS_ADDR_OF) {
      // `&arr_<HEX>[rel]` (or `(uintptr_t)(arr_<HEX> + rel)`)
      char digits[10];
      uint32_t dn = 0u;
      uint32_t v = static_cast<uint32_t>(rel);
      do { digits[dn++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v != 0u && dn < 10u);
      const uint32_t prefix_len = cast_addr_to_uintptr ? 11u : 1u;
      if (prefix_len + nlen + 2u + dn + 1u > cap) { out[0] = '\0'; return 0u; }
      uint32_t pos = 0u;
      if (cast_addr_to_uintptr) {
        static constexpr char kCast[] = "(uintptr_t)";
        for (uint32_t i = 0u; i < 11u; ++i) out[pos++] = kCast[i];
        for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
        out[pos++] = '[';
        out[pos++] = '\0'; // overwritten below
        pos--;
      } else {
        out[pos++] = '&';
        for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
        out[pos++] = '[';
      }
      while (dn > 0u) out[pos++] = digits[--dn];
      out[pos++] = ']';
      out[pos] = '\0';
      return pos;
    }
    if (!is_scalar_slot_width(access_width_bytes) ||
        rel + static_cast<int64_t>(access_width_bytes) > static_cast<int64_t>(web_width_bytes)) {
      out[0] = '\0';
      return 0u;
    }
    const char* elem_t = nullptr;
    switch (access_width_bytes) {
      case 1u:  elem_t = "uint8_t"; break;
      case 2u:  elem_t = "uint16_t"; break;
      case 4u:  elem_t = "uint32_t"; break;
      case 8u:  elem_t = "uint64_t"; break;
      case 16u: elem_t = "uint128"; break;
      default:  out[0] = '\0'; return 0u;
    }
    uint32_t tlen = 0u;
    while (elem_t[tlen] != '\0') ++tlen;
    if (rel == 0ll) {
      // `*(T *)arr_<HEX>`
      const uint32_t total = 2u + tlen + 3u + nlen;
      if (total + 1u > cap) { out[0] = '\0'; return 0u; }
      uint32_t pos = 0u;
      out[pos++] = '*'; out[pos++] = '(';
      for (uint32_t i = 0u; i < tlen; ++i) out[pos++] = elem_t[i];
      out[pos++] = ' '; out[pos++] = '*'; out[pos++] = ')';
      for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
      out[pos] = '\0';
      return pos;
    }
    if ((rel % static_cast<int64_t>(access_width_bytes)) == 0ll) {
      // `((T *)arr_<HEX>)[idx]`
      const uint32_t idx = static_cast<uint32_t>(rel / static_cast<int64_t>(access_width_bytes));
      char digits[10];
      uint32_t dn = 0u;
      uint32_t v = idx;
      do { digits[dn++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v != 0u && dn < 10u);
      const uint32_t total = 2u + tlen + 3u + nlen + 2u + dn + 1u;
      if (total + 1u > cap) { out[0] = '\0'; return 0u; }
      uint32_t pos = 0u;
      out[pos++] = '('; out[pos++] = '(';
      for (uint32_t i = 0u; i < tlen; ++i) out[pos++] = elem_t[i];
      out[pos++] = ' '; out[pos++] = '*'; out[pos++] = ')';
      for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
      out[pos++] = ')'; out[pos++] = '[';
      while (dn > 0u) out[pos++] = digits[--dn];
      out[pos++] = ']';
      out[pos] = '\0';
      return pos;
    }
    // `*(T *)(arr_<HEX> + rel)`
    char digits[10];
    uint32_t dn = 0u;
    uint32_t v = static_cast<uint32_t>(rel);
    do { digits[dn++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v != 0u && dn < 10u);
    const uint32_t total = 2u + tlen + 4u + nlen + 3u + dn + 1u;
    if (total + 1u > cap) { out[0] = '\0'; return 0u; }
    uint32_t pos = 0u;
    out[pos++] = '*'; out[pos++] = '(';
    for (uint32_t i = 0u; i < tlen; ++i) out[pos++] = elem_t[i];
    out[pos++] = ' '; out[pos++] = '*'; out[pos++] = ')'; out[pos++] = '(';
    for (uint32_t i = 0u; i < nlen; ++i) out[pos++] = name[i];
    out[pos++] = ' '; out[pos++] = '+'; out[pos++] = ' ';
    while (dn > 0u) out[pos++] = digits[--dn];
    out[pos++] = ')';
    out[pos] = '\0';
    return pos;
  }
  return format_stack_slot_access_ex(
      base_off, web_flags, access_kind, web_width_bytes,
      cast_addr_to_uintptr, out, cap, web_id);
}

// RAII rollback guard for hex::Arena: restores arena cursor on scope exit unless commit() is called.
class ArenaRollbackGuard {
 public:
  explicit ArenaRollbackGuard(hex::Arena& arena) noexcept
      : arena_(arena), mark_(arena.used()), active_(true) {}

  ~ArenaRollbackGuard() noexcept { rollback(); }

  ArenaRollbackGuard(const ArenaRollbackGuard&) = delete;
  ArenaRollbackGuard& operator=(const ArenaRollbackGuard&) = delete;
  ArenaRollbackGuard(ArenaRollbackGuard&&) = delete;
  ArenaRollbackGuard& operator=(ArenaRollbackGuard&&) = delete;

  void commit() noexcept { active_ = false; }
  void dismiss() noexcept { active_ = false; }

  void rollback() noexcept {
    if (active_) {
      arena_.restore(mark_);
      active_ = false;
    }
  }

  size_t mark() const noexcept { return mark_; }
  bool active() const noexcept { return active_; }

 private:
  hex::Arena& arena_;
  size_t mark_;
  bool active_;
};

}  // namespace frame_util
}  // namespace passes
}  // namespace decompiler
}  // namespace hex

#endif  // HEX_DECOMPILER_PASSES_ARM64_FRAME_HELPERS_HPP
