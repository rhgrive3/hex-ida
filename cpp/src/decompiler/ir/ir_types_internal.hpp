#ifndef HEX_DECOMPILER_IR_TYPES_INTERNAL_HPP
#define HEX_DECOMPILER_IR_TYPES_INTERNAL_HPP

// Internal helpers shared by the Resident-IR type solver (ir_types.cpp) and the
// SSA-IR type solver (ir_ssa_types.cpp). Pure, freestanding, header-only.
// Not part of the public API: include only from those two translation units.

#include <stddef.h>
#include <stdint.h>

#include "../../../include/hex_core/types.hpp"
#include "ir_type_env.hpp"

#ifdef __cplusplus

namespace hex {
namespace decompiler {
namespace ir {
namespace detail {

inline uint32_t cstr_len_bounded(const char* s, uint32_t max_len) {
  if (s == nullptr) return 0u;
  uint32_t n = 0u;
  while (n < max_len && s[n] != '\0') {
    ++n;
  }
  return n;
}

inline uint32_t format_u32(uint32_t v, char* buf, uint32_t cap) {
  if (cap == 0u) return 0u;
  char tmp[12];
  uint32_t n = 0u;
  do {
    tmp[n++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  } while (v > 0u && n < sizeof(tmp));
  const uint32_t out_n = n < cap ? n : cap;
  for (uint32_t i = 0u; i < out_n; ++i) {
    buf[i] = tmp[n - 1u - i];
  }
  return out_n;
}

inline uint32_t format_ssa_name(uint32_t ssa_id, char* buf, uint32_t cap) {
  if (buf == nullptr || cap < 3u) return 0u;
  buf[0] = 'v';
  const uint32_t dlen = format_u32(ssa_id, buf + 1u, cap - 2u);
  buf[1u + dlen] = '\0';
  return 1u + dlen;
}

inline bool str_eq_n(const char* a, uint32_t a_len, const char* b, uint32_t b_len) {
  if (a_len != b_len) return false;
  if (a_len == 0u) return true;
  return hex::mem_cmp(a, b, a_len) == 0;
}

inline void copy_bounded(
    char* dst,
    uint32_t dst_cap,
    uint16_t* out_len,
    const char* src,
    uint32_t src_len) {
  if (dst == nullptr || dst_cap == 0u) {
    if (out_len != nullptr) *out_len = 0u;
    return;
  }
  hex::mem_set(dst, 0, dst_cap);
  if (src == nullptr || src_len == 0u) {
    if (out_len != nullptr) *out_len = 0u;
    return;
  }
  const uint32_t max_copy = dst_cap - 1u;
  const uint32_t copy_n = src_len < max_copy ? src_len : max_copy;
  hex::mem_copy(dst, src, copy_n);
  dst[copy_n] = '\0';
  if (out_len != nullptr) *out_len = static_cast<uint16_t>(copy_n);
}

// Compute specificity score for compatible types so refinement is strictly monotone.
inline uint32_t type_specificity(const IrType& t) {
  if (t.is_unknown()) return 0u;
  uint32_t score = 1u;
  if (t.bit_width > 0u) score += 2u;
  if (t.name_len > 0u) score += 4u;
  if (t.til_tid != TIL_TYPE_UNKNOWN) score += 4u;
  if (t.is_const != 0u) score += 1u;
  if (t.kind == TypeKind::STRUCT_OFFSET) score += 2u;
  return score;
}

// Record a TypeConflict directly into TypeEnv with deduplication, preserving
// the exact deduplication and capacity semantics of TypeEnv::add_constraint.
inline void record_env_conflict(
    TypeEnv& env,
    uint32_t var_id,
    const char* sym,
    uint32_t sym_len,
    TypeSource winner_src,
    const IrType& winner_ty,
    TypeSource loser_src,
    const IrType& loser_ty) {
  for (uint32_t i = 0u; i < env.conflict_count; ++i) {
    const TypeConflict& c = env.conflicts[i];
    if (c.var_id == var_id &&
        c.winner_source == winner_src &&
        c.loser_source == loser_src &&
        str_eq_n(c.symbol, c.symbol_len, sym, sym_len) &&
        c.winner_type.equals(winner_ty) &&
        c.loser_type.equals(loser_ty)) {
      return;
    }
  }
  if (env.conflict_count >= kTypeEnvMaxConflicts) return;
  TypeConflict& dst = env.conflicts[env.conflict_count++];
  hex::mem_set(&dst, 0, sizeof(dst));
  dst.var_id = var_id;
  dst.winner_source = winner_src;
  dst.loser_source = loser_src;
  copy_bounded(dst.symbol, HEX_USER_CTX_IDENT_CAP, &dst.symbol_len, sym, sym_len);
  dst.winner_type = winner_ty;
  dst.loser_type = loser_ty;
}

inline bool is_pointer_like(const IrType& t) {
  return t.kind == TypeKind::PTR ||
         (t.kind == TypeKind::STRUCT_OFFSET && t.ptr_depth > 0u);
}

inline bool is_float_like(const IrType& t) {
  return t.kind == TypeKind::FLOAT || t.kind == TypeKind::DOUBLE;
}

inline bool add_i64_checked(int64_t a, int64_t b, int64_t* out) {
  if ((b > 0 && a > INT64_MAX - b) || (b < 0 && a < INT64_MIN - b)) return false;
  *out = a + b;
  return true;
}

inline bool add_i32_checked(int32_t base, int64_t delta, int32_t* out) {
  int64_t sum = 0;
  if (!add_i64_checked(static_cast<int64_t>(base), delta, &sum)) return false;
  if (sum < -2147483648LL || sum > 2147483647LL) return false;
  *out = static_cast<int32_t>(sum);
  return true;
}

// Derive a dereferenced type from a typed pointer when no struct field overrides it.
inline IrType deref_pointer_type(const IrType& ptr_ty) {
  if (ptr_ty.kind != TypeKind::PTR) return IrType::unknown();
  if (ptr_ty.ptr_depth > 1u) {
    uint32_t new_len = ptr_ty.name_len;
    if (new_len > 0u) {
      auto is_sp = [](char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; };
      auto trim_r = [&](uint32_t& len) {
        while (len > 0u && is_sp(ptr_ty.name[len - 1u])) --len;
      };
      auto strip_qual = [&](uint32_t& len, const char* q, uint32_t qlen) -> bool {
        if (len >= qlen && hex::mem_cmp(ptr_ty.name + len - qlen, q, qlen) == 0 &&
            (len == qlen || is_sp(ptr_ty.name[len - qlen - 1u]) || ptr_ty.name[len - qlen - 1u] == '*')) {
          len -= qlen;
          trim_r(len);
          return true;
        }
        return false;
      };
      trim_r(new_len);
      while (strip_qual(new_len, "const", 5u) ||
             strip_qual(new_len, "volatile", 8u) ||
             strip_qual(new_len, "restrict", 8u)) {}
      if (new_len > 0u && ptr_ty.name[new_len - 1u] == '*') {
        --new_len;
        trim_r(new_len);
      }
    }
    return IrType::ptr(
        static_cast<uint8_t>(ptr_ty.ptr_depth - 1u),
        new_len > 0u ? ptr_ty.name : nullptr,
        new_len,
        ptr_ty.til_tid,
        ptr_ty.is_const);
  }
  return IrType::unknown();
}

}  // namespace detail
}  // namespace ir
}  // namespace decompiler
}  // namespace hex

#endif  // __cplusplus

#endif  // HEX_DECOMPILER_IR_TYPES_INTERNAL_HPP
