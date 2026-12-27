#include "arm64_abi_classifier.hpp"

namespace hex {
namespace abi {

namespace {

inline char ascii_lower(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
}

inline size_t cstr_len(const char* s) {
  if (!s) return 0u;
  size_t n = 0u;
  while (s[n] != '\0') ++n;
  return n;
}

inline bool is_ident_char(char c) {
  const char lc = ascii_lower(c);
  return (lc >= 'a' && lc <= 'z') || (c >= '0' && c <= '9') || c == '_';
}

inline bool is_space(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

inline bool str_eq_ci(const char* a, const char* b) {
  if (!a || !b) return false;
  size_t i = 0u;
  while (a[i] != '\0' && b[i] != '\0') {
    if (ascii_lower(a[i]) != ascii_lower(b[i])) return false;
    ++i;
  }
  return a[i] == '\0' && b[i] == '\0';
}

inline bool str_starts_with_ci(const char* s, const char* prefix) {
  if (!s || !prefix) return false;
  size_t i = 0u;
  while (prefix[i] != '\0') {
    if (s[i] == '\0' || ascii_lower(s[i]) != ascii_lower(prefix[i])) return false;
    ++i;
  }
  return true;
}

inline bool str_contains_ci(const char* hay, const char* needle) {
  if (!hay || !needle) return false;
  const size_t nlen = cstr_len(needle);
  if (nlen == 0u) return true;
  const size_t hlen = cstr_len(hay);
  if (hlen < nlen) return false;
  for (size_t i = 0u; i + nlen <= hlen; ++i) {
    bool ok = true;
    for (size_t j = 0u; j < nlen; ++j) {
      if (ascii_lower(hay[i + j]) != ascii_lower(needle[j])) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

inline bool str_contains_word_ci(const char* hay, const char* word) {
  if (!hay || !word) return false;
  const size_t wlen = cstr_len(word);
  if (wlen == 0u) return false;
  const size_t hlen = cstr_len(hay);
  if (hlen < wlen) return false;
  for (size_t i = 0u; i + wlen <= hlen; ++i) {
    if (i > 0u && is_ident_char(hay[i - 1u])) continue;
    if (i + wlen < hlen && is_ident_char(hay[i + wlen])) continue;
    bool ok = true;
    for (size_t j = 0u; j < wlen; ++j) {
      if (ascii_lower(hay[i + j]) != ascii_lower(word[j])) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

inline bool has_char(const char* s, char ch) {
  if (!s) return false;
  for (size_t i = 0u; s[i] != '\0'; ++i) {
    if (s[i] == ch) return true;
  }
  return false;
}

inline bool has_pointer_spelling_one(const char* s) {
  if (!s) return false;
  if (has_char(s, '*')) return true;
  return str_contains_word_ci(s, "pointer") ||
         str_contains_word_ci(s, "ptr") ||
         str_contains_word_ci(s, "object") ||
         str_contains_word_ci(s, "class") ||
         str_contains_word_ci(s, "block") ||
         str_contains_word_ci(s, "closure");
}

inline bool has_pointer_spelling(const char* type, const char* cls) {
  return has_pointer_spelling_one(type) || has_pointer_spelling_one(cls);
}

// AUDIT-R2-D-01: a 24-byte struct Block is passed by indirect copy and
// returned through x8, just like struct Chunk. Generic name hints are a
// fallback, not a reason to reinterpret an explicit by-value aggregate.
// Regression: cpp/tests/test_arm64_abi_classifier_native.cpp.
inline bool is_pointer_type(const TypeDesc& desc, const char* type, const char* cls) {
  if (desc.is_pointer != TriBool::UNSET) return desc.is_pointer == TriBool::TRUE_VAL;
  if (desc.is_aggregate == TriBool::TRUE_VAL) return false;
  return has_pointer_spelling(type, cls);
}

inline bool has_long_double_spelling(const char* s) {
  if (!s) return false;
  for (size_t i = 0u; s[i] != '\0'; ++i) {
    if (i > 0u && !is_space(s[i - 1u])) continue;
    if (!str_starts_with_ci(s + i, "long") || !is_space(s[i + 4u])) continue;
    const char* p = s + i + 4u;
    while (is_space(*p)) ++p;
    if (str_starts_with_ci(p, "double") && (p[6] == '\0' || is_space(p[6]))) return true;
  }
  return false;
}

inline bool strip_type_qualifiers_span(const char* raw, const char*& out_p, size_t& out_len);
inline bool span_eq_ci(const char* p, size_t len, const char* lit);

inline bool complex_keyword(const char* text) {
  return str_contains_word_ci(text, "_complex") || str_contains_word_ci(text, "complex") ||
         str_contains_word_ci(text, "__complex__") || str_contains_word_ci(text, "__complex");
}
inline bool has_complex_spelling(const char* type, const char* cls, bool aggregate_evidence = false) {
  if (complex_keyword(cls)) return true;
  if (!complex_keyword(type)) return false;
  if (str_contains_word_ci(type, "struct") || str_contains_word_ci(type, "union") ||
      str_contains_word_ci(type, "enum") || str_contains_word_ci(type, "record")) return false;
  if (aggregate_evidence) {
    if (has_char(type, ':') || has_char(type, '<') || has_char(type, '>')) return false;
    const char* p = nullptr;
    size_t len = 0u;
    if (strip_type_qualifiers_span(type, p, len) && span_eq_ci(p, len, "complex")) return false;
  }
  return true;
}

inline uint32_t parse_complex_fp_elem_bits(const char* type, bool long_double_64) {
  if (!type) return 0u;
  char base[32];
  size_t out_len = 0u;
  const char* p = type;
  while (*p != '\0') {
    while (is_space(*p)) ++p;
    if (*p == '\0') break;
    const char* start = p;
    while (*p != '\0' && !is_space(*p)) ++p;
    const size_t len = static_cast<size_t>(p - start);
    auto tok_eq = [&](const char* kw) -> bool {
      const size_t kw_len = cstr_len(kw);
      if (len != kw_len) return false;
      for (size_t i = 0u; i < len; ++i) {
        if (ascii_lower(start[i]) != ascii_lower(kw[i])) return false;
      }
      return true;
    };
    if (tok_eq("const") || tok_eq("volatile") || tok_eq("restrict") ||
        tok_eq("__restrict") || tok_eq("__restrict__") ||
        tok_eq("_complex") || tok_eq("complex") || tok_eq("__complex__") || tok_eq("__complex")) {
      continue;
    }
    if (out_len > 0u) {
      if (out_len + 1u >= sizeof(base)) return 0u;
      base[out_len++] = ' ';
    }
    if (out_len + len >= sizeof(base)) return 0u;
    for (size_t i = 0u; i < len; ++i) {
      base[out_len++] = ascii_lower(start[i]);
    }
  }
  base[out_len] = '\0';
  if (str_eq_ci(base, "float")) return 32u;
  if (str_eq_ci(base, "double")) return 64u;
  if (str_eq_ci(base, "long double")) return long_double_64 ? 64u : 128u;
  return 0u;
}

inline bool is_apple_long_double_scalar(const char* type, const char* cls) {
  if (has_pointer_spelling(type, cls) || has_complex_spelling(type, cls)) return false;
  return has_long_double_spelling(type) || has_long_double_spelling(cls);
}

inline bool has_aggregate_spelling(const char* type, const char* cls) {
  const char* kWords[6] = {"aggregate", "struct", "union", "record", "array", "composite"};
  for (uint32_t i = 0u; i < 6u; ++i) {
    if (str_contains_word_ci(type, kWords[i]) || str_contains_ci(cls, kWords[i])) return true;
  }
  return false;
}

inline const char* skip_cv_qualifiers(const char* s) {
  if (!s) return nullptr;
  while (true) {
    while (is_space(*s)) ++s;
    if (str_starts_with_ci(s, "const") && (s[5] == '\0' || is_space(s[5]))) {
      s += 5;
    } else if (str_starts_with_ci(s, "volatile") && (s[8] == '\0' || is_space(s[8]))) {
      s += 8;
    } else if (str_starts_with_ci(s, "restrict") && (s[8] == '\0' || is_space(s[8]))) {
      s += 8;
    } else if (str_starts_with_ci(s, "__restrict__") && (s[12] == '\0' || is_space(s[12]))) {
      s += 12;
    } else if (str_starts_with_ci(s, "__restrict") && (s[10] == '\0' || is_space(s[10]))) {
      s += 10;
    } else {
      break;
    }
  }
  return s;
}

// ARM64-ABI-R1-001/004: float_bits and VectorClock are identifiers,
// not FP or vector type tokens (test_arm64_abi_classifier_native.cpp).
inline bool starts_type_token(const char* text, const char* token) {
  return str_starts_with_ci(text, token) && !is_ident_char(text[cstr_len(token)]);
}

inline bool has_fp_prefix(const char* type) {
  if (has_complex_spelling(type, "")) return false;
  const char* t = skip_cv_qualifiers(type);
  if (!t) return false;
  return starts_type_token(t, "float") ||
         starts_type_token(t, "double") ||
         // C <math.h> typedefs use FP registers on both ARM64 targets.
         starts_type_token(t, "float_t") || starts_type_token(t, "double_t") ||
         starts_type_token(t, "float16_t") || starts_type_token(t, "float32_t") ||
         starts_type_token(t, "float64_t") || starts_type_token(t, "float128_t") ||
         starts_type_token(t, "__fp16") ||
         has_long_double_spelling(t);
}

inline bool is_vec_leaf_type(const MemberDesc& m);
inline bool has_vector_spelling(const char* type, const char* cls) {
  if (str_contains_ci(cls, "vector") || str_contains_word_ci(type, "vector") ||
      str_contains_word_ci(type, "simd")) return true;
  MemberDesc lane{};
  lane.type_name = type;
  lane.bits = 64u;
  if (is_vec_leaf_type(lane)) return true;
  lane.bits = 128u;
  return is_vec_leaf_type(lane);
}

inline bool has_fp128_prefix(const char* type) {
  if (has_complex_spelling(type, "")) return false;
  const char* t = skip_cv_qualifiers(type);
  if (!t) return false;
  return starts_type_token(t, "_Float128") ||
         starts_type_token(t, "__float128");
}

inline bool has_wide_int128_spelling(const char* type, const char* cls) {
  return str_contains_ci(type, "__int128") ||
         str_contains_ci(type, "int128_t") ||
         str_contains_ci(type, "uint128_t") ||
         str_contains_ci(cls, "__int128") ||
         str_contains_ci(cls, "int128_t") ||
         str_contains_ci(cls, "uint128_t");
}

inline AbiClass check_scalable_class(const char* type, const char* cls) {
  if (str_contains_word_ci(type, "svbool_t") || str_contains_word_ci(cls, "svbool_t") ||
      str_contains_word_ci(type, "predicate") || str_contains_word_ci(cls, "predicate")) {
    return AbiClass::SVE_PREDICATE;
  }
  if (str_contains_word_ci(type, "sve") || str_contains_word_ci(cls, "sve") ||
      str_contains_ci(type, "scalable-vector") || str_contains_ci(cls, "scalable-vector") ||
      str_contains_ci(type, "scalable_vector") || str_contains_ci(cls, "scalable_vector")) {
    return AbiClass::SVE_SCALABLE_VECTOR;
  }
  return AbiClass::NONE;
}

inline bool is_power_of_two(uint32_t v) {
  return v != 0u && (v & (v - 1u)) == 0u;
}

inline uint32_t ceil_div(uint32_t a, uint32_t b) {
  return (b == 0u) ? 0u
                   : static_cast<uint32_t>((static_cast<uint64_t>(a) + static_cast<uint64_t>(b) - 1ULL) /
                                           static_cast<uint64_t>(b));
}

inline uint32_t align_up(uint32_t value, uint32_t alignment) {
  if (alignment <= 1u) return value;
  const uint32_t rem = value % alignment;
  if (rem == 0u) return value;
  const uint32_t add = alignment - rem;
  if (value > 0xFFFFFFFFu - add) return 0xFFFFFFFFu;
  return value + add;
}

inline uint32_t u32_min(uint32_t a, uint32_t b) { return a < b ? a : b; }
inline uint32_t u32_max(uint32_t a, uint32_t b) { return a > b ? a : b; }

struct SpanPair {
  uint32_t offset;
  uint32_t end;
};

bool has_nested_or_array_members(const TypeDesc& desc) {
  if (!desc.members || desc.member_count == 0u) return false;
  for (uint32_t i = 0u; i < desc.member_count; ++i) {
    const MemberDesc& m = desc.members[i];
    if ((m.sub_members != nullptr && m.sub_member_count > 0u) || m.array_count > 1u) {
      return true;
    }
  }
  return false;
}

// A nested C union is one physical member whose alternatives start at zero.
inline bool is_union_member(const MemberDesc& member) {
  const char* type = member.type_name;
  const char* p = nullptr;
  size_t len = 0u;
  return type && !has_char(type, '*') && strip_type_qualifiers_span(type, p, len) &&
      len >= 5u && span_eq_ci(p, 5u, "union") && (len == 5u || is_space(p[5]));
}

// Validate each nested member against its own declared storage extent before
// flattening. Array metadata describes the element size, not the whole array.
bool validate_member_extents(const MemberDesc* members, uint32_t count,
                             uint32_t parent_bytes, uint32_t depth,
                             bool require_tiling, uint64_t parent_offset = 0u,
                             uint32_t parent_alignment = 0u,
                             uint32_t* out_max_align = nullptr,
                             bool union_members = false) {
  if (!members || count == 0u || count > 64u || depth > kMaxFlattenDepth) return false;
  uint64_t cursor = 0u;
  for (uint32_t i = 0u; i < count; ++i) {
    const MemberDesc& m = members[i];
    const uint32_t bytes = m.bytes > 0u ? m.bytes : ceil_div(m.bits, 8u);
    if (m.bits == 0u || bytes == 0u || ceil_div(m.bits, 8u) > bytes) return false;
    const uint32_t repeat = m.array_count > 1u ? m.array_count : 1u;
    const uint32_t stride = m.element_stride > 0u ? m.element_stride : bytes;
    if (repeat > 1u && (stride < bytes || (require_tiling && stride != bytes))) return false;
    if (m.alignment > 0u) {
      if (!is_power_of_two(m.alignment) || (parent_offset + m.byte_offset) % m.alignment != 0u ||
          (parent_alignment > 0u && parent_alignment < m.alignment) ||
          (repeat > 1u && stride % m.alignment != 0u)) return false;
      if (out_max_align != nullptr && m.alignment > *out_max_align) *out_max_align = m.alignment;
    }
    const uint64_t start = m.byte_offset;
    const uint64_t end = start + static_cast<uint64_t>(repeat - 1u) * stride + bytes;
    if ((union_members ? start != 0u : (start < cursor || (require_tiling && start != cursor))) ||
        end > UINT32_MAX || (parent_bytes > 0u && end > parent_bytes)) return false;
    if ((m.sub_members == nullptr) != (m.sub_member_count == 0u)) return false;
    // A missing intermediate alignment must not erase known ancestor or
    // array-stride constraints. All repeats must satisfy descendants, not
    // just element zero. Alignment values are powers of two.
    uint32_t effective_alignment = parent_alignment;
    auto constrain_alignment = [&](uint32_t bound) {
      if (bound != 0u && (effective_alignment == 0u || bound < effective_alignment))
        effective_alignment = bound;
    };
    constrain_alignment(m.alignment);
    if (m.byte_offset != 0u) constrain_alignment(m.byte_offset & (0u - m.byte_offset));
    if (repeat > 1u) constrain_alignment(stride & (0u - stride));
    if (m.sub_member_count > 0u &&
        !validate_member_extents(m.sub_members, m.sub_member_count, bytes,
                                 depth + 1u, require_tiling, parent_offset + start,
                                 effective_alignment, out_max_align, is_union_member(m))) return false;
    cursor = union_members && cursor > end ? cursor : end;
  }
  return !require_tiling || parent_bytes == 0u || cursor == parent_bytes;
}

struct ValidatedLayout {
  bool valid;
  uint32_t bits;
  uint32_t bytes;
  uint32_t member_count;
  uint32_t first_member_bits;
  uint32_t first_member_bytes;
  uint32_t max_member_alignment;
  bool all_members_have_alignment;
  bool members_homogeneous;
};

inline bool is_fp_leaf_type(const MemberDesc& m, bool long_double_64 = false);

// Validates canonical aggregate layout matching aggregate-layout.js.
ValidatedLayout validate_canonical_layout(const TypeDesc& desc, uint32_t override_bits = 0u, bool long_double_64 = false, bool legacy_homogeneous_alignment = false) {
  ValidatedLayout out{};
  out.valid = false;
  if (!desc.members || desc.member_count == 0u) return out;
  const uint32_t bits = override_bits > 0u ? override_bits : desc.bits;
  if (bits == 0u) return out;
  const uint32_t total_bytes = desc.bytes > 0u ? desc.bytes : ceil_div(bits, 8u);
  if (total_bytes == 0u || ceil_div(bits, 8u) > total_bytes) return out;

  const bool nested = has_nested_or_array_members(desc);
  uint32_t nested_max_align = 0u;
  if (nested && !validate_member_extents(desc.members, desc.member_count, total_bytes, 0u, false, 0u, legacy_homogeneous_alignment ? 0u : desc.alignment, &nested_max_align)) return out;
  if (desc.padding_count == 0u && nested) {
    MemberDesc leaves[4];
    uint32_t leaf_count = 0u;
    bool is_hfa_flat = false;
    bool is_hva_flat = false;
    uint32_t elem_bits = 0u;
    uint32_t elem_bytes = 0u;
    if (flatten_homogeneous_aggregate(
            desc.members, desc.member_count, total_bytes, leaves, 4u,
            &leaf_count, &is_hfa_flat, &is_hva_flat, &elem_bits, &elem_bytes,
            long_double_64)) {
      if (leaf_count >= 1u && leaf_count <= 4u && elem_bits > 0u &&
          static_cast<uint64_t>(leaf_count) * static_cast<uint64_t>(elem_bits) <= bits) {
        const uint32_t natural_align = elem_bytes > 0u ? elem_bytes : 1u;
        const uint32_t eff_nested_align = u32_max(natural_align, nested_max_align);
        if ((total_bytes % eff_nested_align) != 0u) return out;
        if (desc.alignment > 0u && is_power_of_two(desc.alignment) && (total_bytes % desc.alignment) != 0u) return out;
        out.valid = true;
        out.bits = bits;
        out.bytes = total_bytes;
        out.member_count = leaf_count;
        out.first_member_bits = elem_bits;
        out.first_member_bytes = elem_bytes;
        out.max_member_alignment = eff_nested_align;
        out.all_members_have_alignment = true;
        const char* flat_hint = desc.abi_class_hint ? desc.abi_class_hint : "";
        const bool wants_hfa = desc.is_hfa == TriBool::TRUE_VAL ||
            str_contains_ci(flat_hint, "hfa") || str_contains_ci(flat_hint, "homogeneous");
        const bool wants_hva = desc.is_hva == TriBool::TRUE_VAL ||
            str_contains_ci(flat_hint, "hva");
        // #9993: the bridge scan propagates any nested FP contradiction
        // (including on container nodes flatten itself ignores) to the
        // top-level member's explicit_non_fp. An HFA/complex parent must
        // not flatten over it. An HVA parent ignores explicit_non_fp
        // (kind:'vector'/'hva' is correct HVA evidence there, mirroring
        // JS where the member-tree FP check is gated on !hva) but must
        // not flatten over explicit_non_vector: an enum/integer/pointer
        // hint or known scalar type on a nested leaf or container
        // (e.g. float32x4_t with kind:'enum' under hva:true, exact
        // baseline native hva-unproven) is not a vector lane.
        const bool complex_parent_flat =
            has_complex_spelling(desc.type_name ? desc.type_name : "", flat_hint,
                                 desc.has_layout || desc.members != nullptr ||
                                     desc.is_aggregate == TriBool::TRUE_VAL);
        bool top_explicit_non_fp = false;
        for (uint32_t i = 0u; i < desc.member_count; ++i) {
          if (desc.members[i].explicit_non_fp) { top_explicit_non_fp = true; break; }
        }
        bool top_explicit_non_vector = false;
        for (uint32_t i = 0u; i < desc.member_count; ++i) {
          if (desc.members[i].explicit_non_vector) { top_explicit_non_vector = true; break; }
        }
        bool complex_leaves_ok = true;
        if (complex_parent_flat) {
          for (uint32_t i = 0u; i < leaf_count; ++i) {
            const char* effective_type = nullptr;
            if (leaves[i].type_name != nullptr && leaves[i].type_name[0] != '\0') {
              effective_type = leaves[i].type_name;
            } else {
              effective_type = leaves[i].type_name ? leaves[i].type_name : leaves[i].member_name;
            }
            if (effective_type != nullptr) {
              MemberDesc effective = leaves[i];
              effective.type_name = effective_type;
              if (!is_fp_leaf_type(effective, long_double_64)) { complex_leaves_ok = false; break; }
            }
          }
        }
        out.members_homogeneous = (!wants_hfa || is_hfa_flat) && (!wants_hva || is_hva_flat) &&
            !(wants_hfa && top_explicit_non_fp) && !(wants_hva && top_explicit_non_vector) &&
            !(complex_parent_flat && (top_explicit_non_fp || !complex_leaves_ok));
        return out;
      }
    }
  }

  static constexpr uint32_t kMaxSpans = 64u;
  if (desc.member_count > kMaxSpans || desc.padding_count > kMaxSpans - desc.member_count) return out;
  if (desc.padding_count > 0u && !desc.padding) return out;
  SpanPair spans[kMaxSpans];
  uint32_t span_count = 0u;

  uint64_t member_bits_total = 0ULL;
  uint32_t prev_offset = 0u;
  uint32_t max_align = u32_max(1u, nested_max_align);
  bool all_have_align = true;
  bool homogeneous = true;
  uint32_t first_bits = 0u;
  uint32_t first_bytes = 0u;
  const char* cls_hint = desc.abi_class_hint ? desc.abi_class_hint : "";
  const bool complex_parent =
      has_complex_spelling(desc.type_name ? desc.type_name : "", cls_hint, desc.has_layout || desc.members != nullptr || desc.is_aggregate == TriBool::TRUE_VAL);
  const bool check_hfa_types =
      (desc.is_hfa == TriBool::TRUE_VAL ||
       str_contains_ci(cls_hint, "hfa") ||
       str_contains_ci(cls_hint, "homogeneous") ||
       complex_parent);
  const bool check_hva_types =
      (desc.is_hva == TriBool::TRUE_VAL || str_contains_ci(cls_hint, "hva"));

  for (uint32_t i = 0u; i < desc.member_count; ++i) {
    const MemberDesc& m = desc.members[i];
    if (m.bits == 0u) return out;
    const uint32_t m_bytes = m.bytes > 0u ? m.bytes : ceil_div(m.bits, 8u);
    if (m_bytes == 0u || ceil_div(m.bits, 8u) > m_bytes) return out;
    const uint32_t repeat = m.array_count > 1u ? m.array_count : 1u;
    const uint32_t stride = m.element_stride > 0u ? m.element_stride : m_bytes;
    if (repeat > 1u && stride < m_bytes) return out;
    const uint64_t m_span_bytes64 =
        static_cast<uint64_t>(repeat - 1u) * static_cast<uint64_t>(stride) + static_cast<uint64_t>(m_bytes);
    const uint32_t m_off = m.byte_offset;
    if (m_off > total_bytes || m_span_bytes64 > static_cast<uint64_t>(total_bytes - m_off)) return out;
    const uint32_t m_end = m_off + static_cast<uint32_t>(m_span_bytes64);
    if (i > 0u && m_off < prev_offset) return out;
    const bool strided_array = (repeat > 1u && stride > m_bytes);
    if (strided_array) {
      if (repeat > kMaxSpans - span_count || span_count + repeat > kMaxSpans - desc.padding_count) return out;
      homogeneous = false;
      for (uint32_t k = 0u; k < repeat; ++k) {
        const uint32_t elem_off = m_off + k * stride;
        const uint32_t elem_end = elem_off + m_bytes;
        for (uint32_t j = 0u; j < span_count; ++j) {
          if (elem_off < spans[j].end && spans[j].offset < elem_end) return out;
        }
      }
    } else {
      if (span_count >= kMaxSpans - desc.padding_count) return out;
      for (uint32_t j = 0u; j < span_count; ++j) {
        if (m_off < spans[j].end && spans[j].offset < m_end) return out;
      }
    }
    if (m.alignment > 0u) {
      if (!is_power_of_two(m.alignment) || (m_off % m.alignment) != 0u ||
          (repeat > 1u && (stride % m.alignment) != 0u) ||
          (!legacy_homogeneous_alignment && desc.alignment > 0u && is_power_of_two(desc.alignment) && desc.alignment < m.alignment)) {
        return out;
      }
      if (m.alignment > max_align) max_align = m.alignment;
    } else {
      all_have_align = false;
    }
    if (check_hfa_types && m.explicit_non_fp) homogeneous = false;
    // #9993: a member field name is not a type for ordinary aggregates
    // ({name:'uint64_t',bits:64} under an HFA struct stays register/FP by
    // its bits alone), but complex components are unnamed, so legacy
    // complex descriptors carry the component type in name. Consult the
    // captured name only when this classifier proves the parent complex,
    // and validate that spelling with the same is_fp_leaf_type whitelist
    // as an explicit type: 'double _Complex' + {name:'double'} -> v0,v1,
    // + {name:'uint64_t'} or {name:'f32',bits:64} -> partial. A present
    // type always wins (mirroring JS `type ?? name`); a present-but-empty
    // type also stays present and fails validation under a complex parent.
    const char* effective_type = nullptr;
    if (m.type_name != nullptr && m.type_name[0] != '\0') {
      effective_type = m.type_name;
    } else if (complex_parent) {
      effective_type = m.type_name ? m.type_name : m.member_name;
    }
    if (effective_type != nullptr) {
      MemberDesc effective = m;
      effective.type_name = effective_type;
      if (check_hfa_types && !is_fp_leaf_type(effective, long_double_64)) {
        homogeneous = false;
      }
      if (check_hva_types && !is_vec_leaf_type(effective)) {
        homogeneous = false;
      }
    }
    if (i == 0u) {
      first_bits = m.bits;
      first_bytes = m_bytes;
    } else {
      if (m.bits != first_bits || m_bytes != first_bytes ||
          static_cast<uint64_t>(m_off) != static_cast<uint64_t>(i) * static_cast<uint64_t>(first_bytes)) {
        homogeneous = false;
      }
    }
    if (static_cast<uint64_t>(m_off) != static_cast<uint64_t>(i) * static_cast<uint64_t>(first_bytes)) {
      homogeneous = false;
    }
    if (strided_array) {
      for (uint32_t k = 0u; k < repeat; ++k) {
        const uint32_t elem_off = m_off + k * stride;
        spans[span_count++] = SpanPair{elem_off, elem_off + m_bytes};
      }
    } else {
      spans[span_count++] = SpanPair{m_off, m_end};
    }
    prev_offset = m_off;
    member_bits_total += static_cast<uint64_t>(repeat) * static_cast<uint64_t>(m.bits);
  }

  for (uint32_t i = 0u; i < desc.padding_count; ++i) {
    const PaddingSpan& p = desc.padding[i];
    if (p.bytes == 0u) return out;
    if (p.byte_offset > total_bytes || p.bytes > total_bytes - p.byte_offset) return out;
    if (span_count >= kMaxSpans) return out;
    spans[span_count++] = SpanPair{p.byte_offset, p.byte_offset + p.bytes};
  }

  // Insertion sort spans by (offset, end).
  for (uint32_t i = 1u; i < span_count; ++i) {
    const SpanPair key = spans[i];
    uint32_t j = i;
    while (j > 0u && (spans[j - 1u].offset > key.offset ||
                      (spans[j - 1u].offset == key.offset && spans[j - 1u].end > key.end))) {
      spans[j] = spans[j - 1u];
      --j;
    }
    spans[j] = key;
  }

  uint32_t cursor = 0u;
  for (uint32_t i = 0u; i < span_count; ++i) {
    if (spans[i].offset != cursor || spans[i].end <= spans[i].offset) return out;
    cursor = spans[i].end;
  }
  if (cursor != total_bytes) return out;
  if (member_bits_total > static_cast<uint64_t>(bits)) return out;
  if (max_align > 0u && (total_bytes % max_align) != 0u) return out;
  if (desc.alignment > 0u && is_power_of_two(desc.alignment) && (total_bytes % desc.alignment) != 0u) return out;

  out.valid = true;
  out.bits = bits;
  out.bytes = total_bytes;
  out.member_count = desc.member_count;
  out.first_member_bits = first_bits;
  out.first_member_bytes = first_bytes;
  out.max_member_alignment = max_align;
  out.all_members_have_alignment = all_have_align;
  out.members_homogeneous = !nested && homogeneous && (desc.padding_count == 0u) &&
                            (static_cast<uint64_t>(total_bytes) ==
                             static_cast<uint64_t>(desc.member_count) * static_cast<uint64_t>(first_bytes));
  return out;
}

bool flatten_recursive(
    const MemberDesc* members,
    uint32_t member_count,
    uint32_t base_offset,
    uint32_t depth,
    MemberDesc* out_leaves,
    uint32_t max_leaves,
    uint32_t* io_count,
    bool long_double_64) {
  if (depth > kMaxFlattenDepth || !members || member_count == 0u) return false;
  for (uint32_t i = 0u; i < member_count; ++i) {
    const MemberDesc& m = members[i];
    const uint32_t repeat = (m.array_count > 1u) ? m.array_count : 1u;
    const uint32_t stride = (m.element_stride > 0u)
                                ? m.element_stride
                                : (m.bytes > 0u ? m.bytes : ceil_div(m.bits, 8u));
    for (uint32_t r = 0u; r < repeat; ++r) {
      if (stride > 0u && r > UINT32_MAX / stride) return false;
      const uint32_t step = r * stride;
      if (m.byte_offset > UINT32_MAX - base_offset) return false;
      const uint32_t base_plus = base_offset + m.byte_offset;
      if (step > UINT32_MAX - base_plus) return false;
      const uint32_t elem_off = base_plus + step;
      if (m.sub_members != nullptr && m.sub_member_count > 0u) {
        if (is_union_member(m)) {
          // The union alternatives describe overlapping values. An HFA/HVA
          // contributes the largest homogeneous alternative, provided every
          // alternative has the same base width and compatible lane kind.
          MemberDesc largest[4]{};
          uint32_t largest_count = 0u;
          uint32_t union_bits = 0u;
          uint32_t union_bytes = 0u;
          bool union_fp = true;
          bool union_vec = true;
          for (uint32_t j = 0u; j < m.sub_member_count; ++j) {
            MemberDesc variant[4]{};
            uint32_t variant_count = 0u;
            if (!flatten_recursive(m.sub_members + j, 1u, elem_off, depth + 1u,
                                   variant, 4u, &variant_count, long_double_64) ||
                variant_count == 0u) return false;
            if (union_bits == 0u) {
              union_bits = variant[0].bits;
              union_bytes = variant[0].bytes;
            }
            if (union_bytes == 0u) return false;
            const MemberDesc& alt = m.sub_members[j];
            const uint32_t alt_bytes = alt.bytes > 0u ? alt.bytes : ceil_div(alt.bits, 8u);
            const uint32_t alt_repeat = alt.array_count > 1u ? alt.array_count : 1u;
            const uint32_t alt_stride = alt.element_stride > 0u ? alt.element_stride : alt_bytes;
            const uint64_t alt_extent = static_cast<uint64_t>(alt_repeat - 1u) * alt_stride + alt_bytes;
            if (static_cast<uint64_t>(variant_count) * union_bytes != alt_extent) return false;
            for (uint32_t k = 0u; k < variant_count; ++k) {
              const MemberDesc& leaf = variant[k];
              if (leaf.bits != union_bits || leaf.bytes != union_bytes ||
                  static_cast<uint64_t>(leaf.byte_offset) !=
                      static_cast<uint64_t>(elem_off) + static_cast<uint64_t>(k) * union_bytes) return false;
              union_fp = union_fp && is_fp_leaf_type(leaf, long_double_64);
              const bool vec = !leaf.explicit_non_vector && (is_vec_leaf_type(leaf) ||
                  (leaf.type_name == nullptr && (leaf.bits == 64u || leaf.bits == 128u) &&
                   static_cast<uint64_t>(leaf.bytes) * 8u == leaf.bits));
              union_vec = union_vec && vec;
            }
            if (variant_count > largest_count) {
              largest_count = variant_count;
              for (uint32_t k = 0u; k < largest_count; ++k) largest[k] = variant[k];
            }
          }
          const uint32_t member_bytes = m.bytes > 0u ? m.bytes : ceil_div(m.bits, 8u);
          if ((!union_fp && !union_vec) || largest_count > max_leaves - *io_count ||
              static_cast<uint64_t>(largest_count) * union_bytes != member_bytes) return false;
          for (uint32_t k = 0u; k < largest_count; ++k) {
            largest[k].explicit_non_fp = largest[k].explicit_non_fp || !union_fp;
            largest[k].explicit_non_vector = largest[k].explicit_non_vector || !union_vec;
            out_leaves[(*io_count)++] = largest[k];
          }
        } else if (!flatten_recursive(
                       m.sub_members, m.sub_member_count, elem_off, depth + 1u,
                       out_leaves, max_leaves, io_count, long_double_64)) {
          return false;
        }
      } else {
        if (*io_count >= max_leaves) return false;
        MemberDesc leaf = m;
        leaf.byte_offset = elem_off;
        leaf.sub_members = nullptr;
        leaf.sub_member_count = 0u;
        leaf.array_count = 1u;
        leaf.element_stride = 0u;
        if (leaf.bytes == 0u && leaf.bits > 0u) {
          leaf.bytes = ceil_div(leaf.bits, 8u);
        }
        out_leaves[(*io_count)++] = leaf;
      }
    }
  }
  return true;
}

inline bool strip_type_qualifiers_span(const char* raw, const char*& out_p, size_t& out_len) {
  if (!raw) return false;
  const char* p = raw;
  while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') ++p;
  size_t len = 0u;
  while (p[len] != '\0') ++len;
  while (len > 0u && (p[len - 1u] == ' ' || p[len - 1u] == '\t' || p[len - 1u] == '\n' || p[len - 1u] == '\r')) {
    --len;
  }
  auto eq_ci_n = [](const char* s, size_t n, const char* lit) -> bool {
    size_t i = 0u;
    while (lit[i] != '\0') {
      if (i >= n || ascii_lower(s[i]) != ascii_lower(lit[i])) return false;
      ++i;
    }
    return i == n;
  };
  auto is_space = [](char c) -> bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r'; };
  // Strip leading cvr qualifiers
  for (;;) {
    bool stripped = false;
    static const char* kQuals[] = {"const", "volatile", "restrict", "__restrict", "__restrict__"};
    for (const char* q : kQuals) {
      size_t ql = 0u;
      while (q[ql] != '\0') ++ql;
      if (len > ql && is_space(p[ql]) && eq_ci_n(p, ql, q)) {
        p += ql;
        len -= ql;
        while (len > 0u && is_space(*p)) { ++p; --len; }
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  // Strip trailing cvr qualifiers
  for (;;) {
    bool stripped = false;
    static const char* kQuals[] = {"const", "volatile", "restrict", "__restrict", "__restrict__"};
    for (const char* q : kQuals) {
      size_t ql = 0u;
      while (q[ql] != '\0') ++ql;
      if (len > ql && is_space(p[len - ql - 1u]) && eq_ci_n(p + len - ql, ql, q)) {
        len -= ql;
        while (len > 0u && is_space(p[len - 1u])) --len;
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  out_p = p;
  out_len = len;
  return len > 0u;
}

inline bool span_eq_ci(const char* p, size_t len, const char* lit) {
  size_t i = 0u;
  while (lit[i] != '\0') {
    if (i >= len || ascii_lower(p[i]) != ascii_lower(lit[i])) return false;
    ++i;
  }
  return i == len;
}

inline bool span_is_long_double(const char* p, size_t len) {
  // Matches "long double" with arbitrary internal ASCII whitespace.
  if (len < 11u) return false;
  if (!span_eq_ci(p, 4u, "long")) return false;
  size_t i = 4u;
  if (i >= len || (p[i] != ' ' && p[i] != '\t')) return false;
  while (i < len && (p[i] == ' ' || p[i] == '\t')) ++i;
  return span_eq_ci(p + i, len - i, "double");
}

inline bool is_fp_leaf_type(const MemberDesc& m, bool long_double_64) {
  if (m.explicit_non_fp) return false;
  if (m.bits != 16u && m.bits != 32u && m.bits != 64u && m.bits != 128u) return false;
  if (m.bytes > 0u && static_cast<uint64_t>(m.bytes) * 8u != m.bits) return false;
  // #9993: an absent type spelling proves nothing against an FP lane,
  // mirroring the direct-member loop (effective_type == nullptr skips the
  // check) and JS explicitNonFpMember. A present-but-empty spelling is not
  // absent: it falls through and fails below, as a complex parent requires
  // (its effective type is "" rather than the captured member_name).
  // Explicit contradictions still fail above via explicit_non_fp.
  if (!m.type_name) return true;
  if (has_pointer_spelling(m.type_name, "")) return false;
  const char* p = nullptr;
  size_t len = 0u;
  if (!strip_type_qualifiers_span(m.type_name, p, len)) return false;
  if (m.bits == 16u) {
    return span_eq_ci(p, len, "_Float16") || span_eq_ci(p, len, "__fp16") ||
           span_eq_ci(p, len, "float16_t") || span_eq_ci(p, len, "half") ||
           span_eq_ci(p, len, "fp16") || span_eq_ci(p, len, "f16");
  }
  if (m.bits == 32u) {
    return span_eq_ci(p, len, "float") || span_eq_ci(p, len, "float_t") || span_eq_ci(p, len, "float32_t") ||
           span_eq_ci(p, len, "f32") || span_eq_ci(p, len, "binary32");
  }
  if (m.bits == 64u) {
    return span_eq_ci(p, len, "double") || span_eq_ci(p, len, "double_t") || span_eq_ci(p, len, "float64_t") ||
           span_eq_ci(p, len, "f64") || span_eq_ci(p, len, "binary64") ||
           (long_double_64 && span_is_long_double(p, len));
  }
  // m.bits == 128u
  return (!long_double_64 && span_is_long_double(p, len)) ||
         span_eq_ci(p, len, "_Float128") || span_eq_ci(p, len, "__float128") ||
         span_eq_ci(p, len, "float128_t") || span_eq_ci(p, len, "f128") ||
         span_eq_ci(p, len, "binary128");
}

inline bool is_vec_leaf_type(const MemberDesc& m) {
  if (m.bits != 64u && m.bits != 128u) return false;
  if (m.bytes > 0u && static_cast<uint64_t>(m.bytes) * 8u != m.bits) return false;
  if (!m.type_name) return false;
  if (has_pointer_spelling(m.type_name, "")) return false;
  const char* p = nullptr;
  size_t len = 0u;
  if (!strip_type_qualifiers_span(m.type_name, p, len)) return false;
  for (size_t i = 0u; i < len; ++i) {
    const char c = p[i];
    if (c == '&' || c == '[' || c == ']' || c == '(' || c == ')' ||
        c == '*' || c == ' ' || c == '\t' || c == '\n' || c == '\r') {
      return false;
    }
  }
  if (m.bits == 64u) {
    return span_eq_ci(p, len, "int8x8_t") || span_eq_ci(p, len, "uint8x8_t") ||
           span_eq_ci(p, len, "poly8x8_t") ||
           span_eq_ci(p, len, "int16x4_t") || span_eq_ci(p, len, "uint16x4_t") ||
           span_eq_ci(p, len, "poly16x4_t") || span_eq_ci(p, len, "float16x4_t") ||
           span_eq_ci(p, len, "bfloat16x4_t") ||
           span_eq_ci(p, len, "int32x2_t") || span_eq_ci(p, len, "uint32x2_t") ||
           span_eq_ci(p, len, "float32x2_t") ||
           span_eq_ci(p, len, "int64x1_t") || span_eq_ci(p, len, "uint64x1_t") ||
           span_eq_ci(p, len, "float64x1_t") || span_eq_ci(p, len, "poly64x1_t") ||
           span_eq_ci(p, len, "simd_char8") || span_eq_ci(p, len, "simd_uchar8") ||
           span_eq_ci(p, len, "simd_short4") || span_eq_ci(p, len, "simd_ushort4") ||
           span_eq_ci(p, len, "simd_half4") || span_eq_ci(p, len, "simd_int2") ||
           span_eq_ci(p, len, "simd_uint2") || span_eq_ci(p, len, "simd_float2") ||
           span_eq_ci(p, len, "simd_long1") || span_eq_ci(p, len, "simd_ulong1") ||
           span_eq_ci(p, len, "simd_double1") ||
           span_eq_ci(p, len, "v64") || span_eq_ci(p, len, "vec64") ||
           span_eq_ci(p, len, "vector64") || span_eq_ci(p, len, "__simd64_t");
  }
  // m.bits == 128u
  return span_eq_ci(p, len, "int8x16_t") || span_eq_ci(p, len, "uint8x16_t") ||
         span_eq_ci(p, len, "poly8x16_t") ||
         span_eq_ci(p, len, "int16x8_t") || span_eq_ci(p, len, "uint16x8_t") ||
         span_eq_ci(p, len, "poly16x8_t") || span_eq_ci(p, len, "float16x8_t") ||
         span_eq_ci(p, len, "bfloat16x8_t") ||
         span_eq_ci(p, len, "int32x4_t") || span_eq_ci(p, len, "uint32x4_t") ||
         span_eq_ci(p, len, "float32x4_t") ||
         span_eq_ci(p, len, "int64x2_t") || span_eq_ci(p, len, "uint64x2_t") ||
         span_eq_ci(p, len, "float64x2_t") || span_eq_ci(p, len, "poly64x2_t") ||
         span_eq_ci(p, len, "simd_char16") || span_eq_ci(p, len, "simd_uchar16") ||
         span_eq_ci(p, len, "simd_short8") || span_eq_ci(p, len, "simd_ushort8") ||
         span_eq_ci(p, len, "simd_half8") || span_eq_ci(p, len, "simd_int4") ||
         span_eq_ci(p, len, "simd_uint4") || span_eq_ci(p, len, "simd_float4") ||
         span_eq_ci(p, len, "simd_long2") || span_eq_ci(p, len, "simd_ulong2") ||
         span_eq_ci(p, len, "simd_double2") ||
         span_eq_ci(p, len, "v128") || span_eq_ci(p, len, "vec128") ||
         span_eq_ci(p, len, "vector128") || span_eq_ci(p, len, "__n128") ||
         span_eq_ci(p, len, "__simd128_t");
}

// ARM64-ABI-R1-002: three contiguous float members imply v0..v2 even
// without an HFA hint. An untyped or mixed lane cannot prove that bank
// (test_arm64_abi_classifier_native.cpp).
void scan_union_lane_types(const MemberDesc* members, uint32_t count, uint32_t depth,
                           bool long_double_64, bool& has_union, bool& fp, bool& vec) {
  if (depth > kMaxFlattenDepth || !members) { fp = false; vec = false; return; }
  for (uint32_t i = 0u; i < count; ++i) {
    const MemberDesc& m = members[i];
    if (m.explicit_non_fp) fp = false;
    if (m.explicit_non_vector) vec = false;
    if (m.sub_member_count > 0u) {
      if (is_union_member(m)) has_union = true;
      scan_union_lane_types(m.sub_members, m.sub_member_count, depth + 1u, long_double_64, has_union, fp, vec);
    } else {
      fp = fp && m.type_name != nullptr && is_fp_leaf_type(m,long_double_64);
      vec = vec && m.type_name != nullptr && is_vec_leaf_type(m);
    }
  }
}
AbiClass infer_typed_homogeneous(const TypeDesc& desc, bool long_double_64) {
  if (desc.is_hfa != TriBool::UNSET || desc.is_hva != TriBool::UNSET || desc.padding_count ||
      !desc.members || !desc.member_count) return AbiClass::NONE;
  const bool flat = !has_nested_or_array_members(desc);
  if (flat && (!desc.has_layout || desc.member_count > 4u)) return AbiClass::NONE;
  const char* cls = desc.abi_class_hint ? desc.abi_class_hint : "";
  if (str_contains_ci(cls,"hfa") || str_contains_ci(cls,"hva") || str_contains_ci(cls,"homogeneous")) return AbiClass::NONE;
  bool has_union = false, fp = true, vec = true;
  scan_union_lane_types(desc.members,desc.member_count,0u,long_double_64,has_union,fp,vec);
  if ((!has_union && !(flat && fp)) || (!fp && !vec)) return AbiClass::NONE;
  const ValidatedLayout layout = validate_canonical_layout(desc,0u,long_double_64);
  if (!layout.valid || !layout.members_homogeneous || layout.member_count == 0u ||
      layout.member_count > 4u ||
      static_cast<uint64_t>(layout.member_count) * layout.first_member_bits != layout.bits ||
      static_cast<uint64_t>(layout.member_count) * layout.first_member_bytes != layout.bytes)
    return AbiClass::NONE;
  return fp ? AbiClass::HFA : AbiClass::HVA;
}
inline void push_src(ClassifiedCallArgs& out, const AbiRegSrc& src) {
  if (out.src_count < kMaxClassifierSrcs) {
    out.srcs[out.src_count++] = src;
  }
}

inline void push_arg(ClassifiedCallArgs& out, const ClassifiedArg& arg, bool is_stack) {
  if (out.arg_count < kMaxClassifierArgs) {
    const uint32_t idx = out.arg_count;
    out.args[out.arg_count++] = arg;
    if (is_stack && out.stack_arg_count < kMaxClassifierArgs) {
      out.stack_arg_indices[out.stack_arg_count++] = idx;
    }
  }
}

void init_default_call_args(ClassifiedCallArgs& out) {
  __builtin_memset(&out, 0, sizeof(out));
}

void init_default_return(ClassifiedReturn& out) {
  __builtin_memset(&out, 0, sizeof(out));
  out.is_void = true;
  out.hidden_result_ptr_reg = kNoReg;
  out.swift_error_reg = kNoReg;
  out.abi_class = AbiClass::VOID;
}

void fill_conservative_args(Arm64AbiVariant variant, ClassifiedCallArgs& out) {
  for (uint8_t i = 0u; i < 8u; ++i) {
    AbiRegSrc s{};
    s.reg = RegRef{RegBank::GP, i};
    s.bits = 64u;
    s.possible = true;
    s.must_use = false;
    s.exact = false;
    s.abi_class = AbiClass::UNKNOWN_GP;
    push_src(out, s);

    ClassifiedArg a{};
    a.index = static_cast<int32_t>(i);
    a.location = ArgLocation::REGISTER;
    a.regs[0] = s.reg;
    a.reg_count = 1u;
    a.bits = 64u;
    a.abi_class = AbiClass::UNKNOWN_GP;
    a.possible = true;
    a.must_use = false;
    a.exact = false;
    a.may_contain_pointers = true;
    push_arg(out, a, false);
  }
  for (uint8_t i = 0u; i < 8u; ++i) {
    AbiRegSrc s{};
    s.reg = RegRef{RegBank::FP, i};
    s.bits = 128u;
    s.possible = true;
    s.must_use = false;
    s.exact = false;
    s.abi_class = AbiClass::UNKNOWN_FP_VECTOR;
    push_src(out, s);

    ClassifiedArg a{};
    a.index = static_cast<int32_t>(8u + i);
    a.location = ArgLocation::REGISTER;
    a.regs[0] = s.reg;
    a.reg_count = 1u;
    a.bits = 128u;
    a.abi_class = AbiClass::UNKNOWN_FP_VECTOR;
    a.possible = true;
    a.must_use = false;
    a.exact = false;
    push_arg(out, a, false);
  }
  if (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
    const struct { uint8_t reg; AbiClass cls; SwiftParamRole role; } kSwift[3] = {
      {20u, AbiClass::SWIFT_SELF, SwiftParamRole::SWIFT_SELF},
      {21u, AbiClass::SWIFT_ERROR, SwiftParamRole::SWIFT_ERROR},
      {22u, AbiClass::SWIFT_ASYNC, SwiftParamRole::SWIFT_ASYNC},
    };
    for (uint32_t i = 0u; i < 3u; ++i) {
      AbiRegSrc s{};
      s.reg = RegRef{RegBank::GP, kSwift[i].reg};
      s.bits = 64u;
      s.possible = true;
      s.must_use = false;
      s.exact = false;
      s.abi_class = kSwift[i].cls;
      s.swift_role = kSwift[i].role;
      push_src(out, s);

      ClassifiedArg a{};
      a.index = static_cast<int32_t>(16u + i);
      a.location = ArgLocation::REGISTER;
      a.regs[0] = s.reg;
      a.reg_count = 1u;
      a.bits = 64u;
      a.abi_class = kSwift[i].cls;
      a.swift_role = kSwift[i].role;
      a.pointer = true;
      a.possible = true;
      a.must_use = false;
      a.exact = false;
      a.may_contain_pointers = true;
      push_arg(out, a, false);
    }
    out.swift_self = true;
    out.swift_throws = true;
    out.swift_async = true;
  }
  out.stack_args_unknown = true;
  out.stack_args_may_contain_pointers = true;
  out.partial = true;
  out.evidence = (variant == Arm64AbiVariant::AAPCS64)
                     ? "conservative-aapcs64"
                     : (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64
                            ? "conservative-darwin-swift-arm64"
                            : "conservative-darwin-arm64");
}

void classify_aapcs64_arguments(const CallPrototype& proto, ClassifiedCallArgs& out) {
  init_default_call_args(out);
  if (!proto.has_args || (proto.arg_count > 0u && !proto.args)) {
    fill_conservative_args(Arm64AbiVariant::AAPCS64, out);
    return;
  }

  uint32_t gp = 0u;
  uint32_t fp = 0u;
  uint32_t stack_offset = 0u;
  bool allocation_uncertain = false;
  bool stack_may_contain_ptrs = false;
  bool has_unsupported = false;
  bool has_scalable = false;

  for (uint32_t index = 0u; index < proto.arg_count; ++index) {
    const TypeDesc& param = proto.args[index];
    const char* type = param.type_name ? param.type_name : "";
    const char* cls = param.abi_class_hint ? param.abi_class_hint : "";

    const AbiClass scalable = check_scalable_class(type, cls);
    const bool pointer = is_pointer_type(param, type, cls);
    const bool is_complex = !pointer && has_complex_spelling(type, cls, param.has_layout || param.members != nullptr || param.is_aggregate == TriBool::TRUE_VAL);
    const bool complex_fast = is_complex && !param.has_layout && param.members == nullptr;
    const uint32_t complex_elem = is_complex ? parse_complex_fp_elem_bits(type, false) : 0u;
    const uint32_t complex_bits = complex_elem * 2u;
    const uint32_t complex_bytes = complex_bits / 8u;
    const uint32_t complex_nat_align = complex_elem / 8u;
    const bool complex_fast_proven = complex_fast && complex_elem > 0u &&
        (param.bits > 0u || param.bytes > 0u) &&
        (param.bits == 0u || param.bits == complex_bits) &&
        (param.bytes == 0u || param.bytes == complex_bytes) &&
        (param.alignment == 0u || (is_power_of_two(param.alignment) && param.alignment == complex_nat_align)) &&
        param.is_hfa == TriBool::UNSET && param.is_hva == TriBool::UNSET &&
        !str_contains_ci(cls, "hva") &&
        param.member_count == 0u && param.element_bits == 0u;
    const bool agg_meta_invalid =
        (param.is_hfa == TriBool::INVALID) || (param.is_hva == TriBool::INVALID);
    const AbiClass inferred = !pointer && !is_complex && scalable == AbiClass::NONE ? infer_typed_homogeneous(param,false) : AbiClass::NONE;
    const bool hfa = !pointer &&
                     (complex_fast_proven ||
                      (is_complex && !complex_fast) ||
                      param.is_hfa == TriBool::TRUE_VAL ||
                      str_contains_ci(cls, "hfa") ||
                      str_contains_ci(cls, "homogeneous") || inferred == AbiClass::HFA);
    const bool hva = !pointer &&
                     (param.is_hva == TriBool::TRUE_VAL || str_contains_ci(cls, "hva") || inferred == AbiClass::HVA);
    const bool homogeneous = hfa || hva;
    const bool vector = (scalable == AbiClass::NONE) && !pointer &&
                        (param.is_vector == TriBool::TRUE_VAL || has_vector_spelling(type, cls));
    const bool aggregate = (scalable == AbiClass::NONE) && !pointer && !homogeneous &&
                           (param.is_aggregate == TriBool::TRUE_VAL ||
                            param.has_layout || param.members != nullptr ||
                            has_aggregate_spelling(type, cls));
    const bool fp_class = (scalable == AbiClass::NONE) && !aggregate && !pointer &&
                          (homogeneous || vector ||
                           str_contains_ci(cls, "float") || str_contains_ci(cls, "fp") ||
                           (has_fp_prefix(type) || has_fp128_prefix(type)));

    const ValidatedLayout layout = (homogeneous || aggregate)
                                       ? validate_canonical_layout(param, 0u, false, homogeneous && !agg_meta_invalid && !(hfa && hva))
                                       : ValidatedLayout{};

    uint32_t members = 1u;
    if (homogeneous) {
      if (complex_fast_proven) {
        members = 2u;
      } else if (layout.valid && layout.member_count >= 1u && layout.member_count <= 4u) {
        members = layout.member_count;
      } else {
        members = 0u;
      }
    }
    const uint32_t explicit_bits = complex_fast_proven ? complex_bits : (layout.valid ? layout.bits : param.bits);
    const uint32_t elem_bits = homogeneous
                                   ? (complex_fast_proven ? complex_elem : (layout.valid ? layout.first_member_bits : param.element_bits))
                                   : 0u;
    const uint32_t elem_bytes = homogeneous
                                    ? (complex_fast_proven ? complex_nat_align : (layout.valid ? layout.first_member_bytes : 0u))
                                    : 0u;
    const bool hom_size_matches = !homogeneous || explicit_bits == 0u ||
                                  (members >= 1u && elem_bits > 0u &&
                                   static_cast<uint64_t>(explicit_bits) == static_cast<uint64_t>(members) * static_cast<uint64_t>(elem_bits));
    const bool complex_layout_ok = !is_complex || complex_fast_proven ||
                                   (complex_elem > 0u && members == 2u && elem_bits == complex_elem &&
                                    param.is_hfa != TriBool::FALSE_VAL && param.is_hva != TriBool::TRUE_VAL &&
                                    !str_contains_ci(cls, "hva"));
    const bool hom_proven = (!homogeneous && !agg_meta_invalid) ||
                            complex_fast_proven ||
                            (layout.valid && members >= 1u && members <= 4u && elem_bits >= 8u &&
                             elem_bytes > 0u && elem_bytes * 8u == elem_bits &&
                             hom_size_matches && layout.members_homogeneous && complex_layout_ok &&
                             !(param.is_hfa == TriBool::TRUE_VAL && param.is_hva == TriBool::TRUE_VAL) &&
                             !(hfa && hva));
    const bool agg_proven = !agg_meta_invalid && (!aggregate || layout.valid);

    bool scalar_proven = true;
    uint32_t scalar_bits = 0u;
    uint32_t scalar_bytes = 0u;
    if (!homogeneous && !aggregate) {
      scalar_bits = pointer ? 64u : param.bits;
      if (complex_fast || scalar_bits == 0u || (scalar_bits > 64u && scalar_bits != 128u)) {
        scalar_proven = false;
      } else if (param.bytes > 0u && param.bytes != ceil_div(scalar_bits, 8u)) {
        scalar_proven = false;
      } else {
        scalar_bytes = pointer ? 8u : (param.bytes > 0u ? param.bytes : ceil_div(scalar_bits, 8u));
      }
    }

    const uint32_t bits = homogeneous
                              ? (hom_proven ? elem_bits * members : explicit_bits)
                              : (aggregate ? (agg_proven ? explicit_bits : 0u) : scalar_bits);
    const bool wide_integral = !pointer && !aggregate && !fp_class && bits == 128u;
    const bool alignment_invalid =
        (homogeneous || aggregate) && param.alignment > 0u && !is_power_of_two(param.alignment);
    uint32_t effective_align =
        (param.alignment > 0u && is_power_of_two(param.alignment)) ? param.alignment : 0u;
    if ((aggregate || homogeneous) && layout.valid && layout.max_member_alignment > effective_align) {
      effective_align = layout.max_member_alignment;
    }
    const uint32_t alignment = (effective_align > 0u)
                                   ? u32_min(16u, u32_max(1u, effective_align))
                                   : (wide_integral ? 16u : 8u);
    const uint32_t aggregate_bytes = aggregate
                                         ? (layout.valid ? layout.bytes : (bits > 0u ? ceil_div(bits, 8u) : 0u))
                                         : 0u;

    if (allocation_uncertain || alignment_invalid || (scalable == AbiClass::NONE && !scalar_proven)) {
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = allocation_uncertain
                        ? AbiClass::ARGUMENT_LAYOUT_UNPROVEN
                        : (alignment_invalid ? AbiClass::AGGREGATE_ALIGNMENT_UNPROVEN
                                             : AbiClass::SCALAR_LAYOUT_UNPROVEN);
      a.partial = true;
      a.possible = true;
      a.must_use = false;
      a.exact = false;
      a.reason = allocation_uncertain
                     ? "preceding-argument-layout-not-proven"
                     : (alignment_invalid ? "aggregate-alignment-unproven"
                                          : "scalar-width-size-not-proven");
      allocation_uncertain = true;
      has_unsupported = true;
      push_arg(out, a, false);
      continue;
    }

    if (scalable != AbiClass::NONE) {
      allocation_uncertain = true;
      has_unsupported = true;
      has_scalable = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNSUPPORTED;
      a.abi_class = scalable;
      a.reason = "unsupported-aapcs64-sve";
      push_arg(out, a, false);
      continue;
    }

    if (agg_meta_invalid) {
      allocation_uncertain = true;
      has_unsupported = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::AGGREGATE_METADATA_UNPROVEN;
      a.aggregate = true;
      a.partial = true;
      a.possible = true;
      a.reason = "aggregate-hfa-hva-metadata-invalid";
      push_arg(out, a, false);
      continue;
    }

    if (homogeneous && !hom_proven) {
      allocation_uncertain = true;
      has_unsupported = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = hfa ? AbiClass::HFA_UNPROVEN : AbiClass::HVA_UNPROVEN;
      a.aggregate = true;
      a.partial = true;
      a.possible = true;
      a.reason = "homogeneous-aggregate-member-layout-not-proven";
      push_arg(out, a, false);
      continue;
    }

    if (aggregate && !agg_proven) {
      allocation_uncertain = true;
      has_unsupported = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::AGGREGATE_UNPROVEN;
      a.aggregate = true;
      a.partial = true;
      a.possible = true;
      a.reason = "aggregate-size-layout-not-proven";
      push_arg(out, a, false);
      continue;
    }

    const uint32_t regs_needed = homogeneous ? members : 1u;
    if (fp_class && fp + regs_needed <= 8u) {
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::REGISTER;
      a.abi_class = hfa ? AbiClass::HFA : (hva ? AbiClass::HVA : (vector ? AbiClass::VECTOR : AbiClass::FP));
      a.pointer = pointer;
      a.bits = bits;
      a.bytes = homogeneous ? (elem_bytes * members) : scalar_bytes;
      a.possible = false;
      a.must_use = true;
      a.exact = true;
      for (uint32_t n = 0u; n < regs_needed; ++n) {
        const RegRef r{RegBank::FP, static_cast<uint8_t>(fp++)};
        a.regs[a.reg_count++] = r;
        AbiRegSrc s{};
        s.reg = r;
        s.bits = homogeneous ? elem_bits : (vector ? 128u : bits);
        s.possible = false;
        s.must_use = true;
        s.exact = true;
        s.abi_class = a.abi_class;
        push_src(out, s);
      }
      if (homogeneous) {
        a.aggregate = true;
        a.members = static_cast<uint8_t>(members);
        a.element_bits = elem_bits;
        a.element_bytes = elem_bytes;
        a.homogeneous_layout_proven = true;
        a.piece_count = static_cast<uint8_t>(regs_needed);
        for (uint8_t p = 0u; p < a.piece_count; ++p) {
          a.pieces[p] = AbiPiece{
              p, p, false, a.regs[p], 0u, 0u, elem_bits, elem_bytes,
              static_cast<uint32_t>(p) * elem_bytes, hfa ? AbiClass::HFA : AbiClass::HVA};
        }
      }
      push_arg(out, a, false);
      continue;
    }

    if (aggregate && aggregate_bytes > 16u) {
      const uint32_t ptr_bits = 64u;
      const uint32_t ptr_bytes = 8u;
      if (gp < 8u) {
        const RegRef r{RegBank::GP, static_cast<uint8_t>(gp++)};
        AbiRegSrc s{};
        s.reg = r;
        s.bits = 64u;
        s.possible = false;
        s.must_use = true;
        s.exact = true;
        s.abi_class = AbiClass::AGGREGATE_INDIRECT_COPY;
        push_src(out, s);

        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::REGISTER;
        a.regs[0] = r;
        a.reg_count = 1u;
        a.abi_class = AbiClass::AGGREGATE_INDIRECT_COPY;
        a.pointer = true;
        a.bits = ptr_bits;
        a.bytes = ptr_bytes;
        a.pointee_bits = bits;
        a.aggregate = true;
        a.caller_copy = true;
        a.may_contain_pointers = param.may_contain_pointers;
        a.must_use = true;
        a.exact = true;
        a.piece_count = 1u;
        a.pieces[0] = AbiPiece{0u, 0u, false, r, 0u, 0u, ptr_bits, ptr_bytes, 0u,
                               AbiClass::AGGREGATE_INDIRECT_COPY};
        push_arg(out, a, false);
      } else {
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::STACK;
        a.stack_offset = stack_offset;
        a.bytes = ptr_bytes;
        a.abi_class = AbiClass::AGGREGATE_INDIRECT_COPY;
        a.pointer = true;
        a.bits = ptr_bits;
        a.pointee_bits = bits;
        a.aggregate = true;
        a.caller_copy = true;
        a.may_contain_pointers = param.may_contain_pointers;
        a.must_use = true;
        a.exact = true;
        a.piece_count = 1u;
        a.pieces[0] = AbiPiece{0u, 0u, true, RegRef{RegBank::NONE, kNoReg}, stack_offset, 8u,
                               ptr_bits, ptr_bytes, 0u, AbiClass::AGGREGATE_INDIRECT_COPY};
        push_arg(out, a, true);
        stack_offset += u32_max(8u, ptr_bytes);
        // AUDIT-R2-D-02: an indirect copy in a GP register is not a
        // stack pointer; mark only the stack spill (native ABI regression).
        stack_may_contain_ptrs = true;
      }
      continue;
    }

    if (wide_integral) {
      if ((gp & 1u) != 0u) gp += 1u;
      if (gp <= 6u) {
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::REGISTERS;
        a.regs[0] = RegRef{RegBank::GP, static_cast<uint8_t>(gp)};
        a.regs[1] = RegRef{RegBank::GP, static_cast<uint8_t>(gp + 1u)};
        a.reg_count = 2u;
        gp += 2u;
        for (uint8_t p = 0u; p < 2u; ++p) {
          AbiRegSrc s{};
          s.reg = a.regs[p];
          s.bits = 64u;
          s.must_use = true;
          s.exact = true;
          s.abi_class = AbiClass::WIDE_INTEGER;
          push_src(out, s);
        }
        a.abi_class = AbiClass::WIDE_INTEGER;
        a.bits = 128u;
        a.bytes = scalar_bytes;
        a.alignment_bytes = 16u;
        a.must_use = true;
        a.exact = true;
        if (scalar_bytes > 0u) {
          a.piece_count = 2u;
          a.pieces[0] = AbiPiece{0u, 0u, false, a.regs[0], 0u, 0u, 64u, 8u, 0u, AbiClass::WIDE_INTEGER};
          a.pieces[1] = AbiPiece{1u, 1u, false, a.regs[1], 0u, 0u, 64u, 8u, 8u, AbiClass::WIDE_INTEGER};
        }
        push_arg(out, a, false);
        continue;
      }
      gp = 8u;
      stack_offset = align_up(stack_offset, 16u);
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::STACK;
      a.stack_offset = stack_offset;
      a.bytes = 16u;
      a.abi_class = AbiClass::WIDE_INTEGER;
      a.bits = 128u;
      a.alignment_bytes = 16u;
      a.must_use = true;
      a.exact = true;
      a.piece_count = 1u;
      a.pieces[0] = AbiPiece{0u, 0u, true, RegRef{RegBank::NONE, kNoReg}, stack_offset, 16u,
                             128u, 16u, 0u, AbiClass::WIDE_INTEGER};
      push_arg(out, a, true);
      stack_offset += 16u;
      continue;
    }

    if (aggregate) {
      const uint32_t bytes = u32_max(8u, align_up(aggregate_bytes, 8u));
      if (alignment >= 16u && (gp & 1u) != 0u) gp += 1u;
      const uint32_t needed = ceil_div(bytes, 8u);
      if (aggregate_bytes > ceil_div(bits, 8u) && gp < 8u) {
        allocation_uncertain = true;
        has_unsupported = true;
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::UNKNOWN;
        a.abi_class = AbiClass::AGGREGATE_PADDING_REGISTER_LAYOUT_UNPROVEN;
        a.aggregate = true;
        a.partial = true;
        a.possible = true;
        a.reason = "aggregate-physical-padding-register-layout-not-represented";
        push_arg(out, a, false);
        continue;
      }
      if (gp + needed <= 8u) {
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::REGISTERS;
        a.aggregate = true;
        a.abi_class = AbiClass::AGGREGATE;
        a.bits = bits;
        a.bytes = bytes;
        a.alignment_bytes = alignment;
        a.may_contain_pointers = param.may_contain_pointers;
        a.must_use = true;
        a.exact = true;
        a.piece_count = static_cast<uint8_t>(needed);
        for (uint8_t n = 0u; n < static_cast<uint8_t>(needed); ++n) {
          const RegRef r{RegBank::GP, static_cast<uint8_t>(gp++)};
          a.regs[a.reg_count++] = r;
          AbiRegSrc s{};
          s.reg = r;
          s.bits = 64u;
          s.must_use = true;
          s.exact = true;
          s.abi_class = AbiClass::AGGREGATE;
          push_src(out, s);
          const uint32_t rem = (bits > static_cast<uint32_t>(n) * 64u)
                                   ? (bits - static_cast<uint32_t>(n) * 64u)
                                   : 1u;
          a.pieces[n] = AbiPiece{n, n, false, r, 0u, 0u, u32_min(64u, rem), 8u,
                                 static_cast<uint32_t>(n) * 8u, AbiClass::AGGREGATE};
        }
        push_arg(out, a, false);
        continue;
      }
      gp = 8u;
      if (alignment >= 16u) stack_offset = align_up(stack_offset, 16u);
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::STACK;
      a.stack_offset = stack_offset;
      a.bytes = bytes;
      a.aggregate = true;
      a.abi_class = AbiClass::AGGREGATE;
      a.bits = bits;
      a.alignment_bytes = alignment;
      a.may_contain_pointers = param.may_contain_pointers;
      a.must_use = true;
      a.exact = true;
      a.piece_count = 1u;
      a.pieces[0] = AbiPiece{0u, 0u, true, RegRef{RegBank::NONE, kNoReg}, stack_offset, alignment,
                             bits, bytes, 0u, AbiClass::AGGREGATE};
      push_arg(out, a, true);
      stack_offset += bytes;
      if (param.may_contain_pointers) stack_may_contain_ptrs = true;
      continue;
    }

    if (!fp_class && gp < 8u) {
      const RegRef r{RegBank::GP, static_cast<uint8_t>(gp++)};
      AbiRegSrc s{};
      s.reg = r;
      s.bits = 64u;
      s.must_use = true;
      s.exact = true;
      s.abi_class = pointer ? AbiClass::POINTER : AbiClass::INTEGER;
      push_src(out, s);

      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::REGISTER;
      a.regs[0] = r;
      a.reg_count = 1u;
      a.abi_class = s.abi_class;
      a.pointer = pointer;
      a.bits = bits;
      a.bytes = scalar_bytes;
      a.must_use = true;
      a.exact = true;
      push_arg(out, a, false);
      continue;
    }

    // Stack spill path (scalar GP/FP overflow or HFA/HVA NSRN overflow).
    const uint32_t slots = u32_max(1u, ceil_div(bits, 64u));
    if (homogeneous && fp + regs_needed > 8u) fp = 8u;
    const uint32_t natural_align = homogeneous
                                       ? (effective_align > 0u
                                              ? u32_max(elem_bytes, alignment)
                                              : (elem_bytes > 0u ? elem_bytes : 8u))
                                       : (bits >= 128u ? u32_max(16u, alignment) : alignment);
    const uint32_t stack_align = u32_max(8u, u32_min(16u, natural_align));
    stack_offset = align_up(stack_offset, stack_align);
    const uint32_t stack_bytes = homogeneous
                                     ? align_up(elem_bytes * members, 8u)
                                     : (slots * 8u);
    ClassifiedArg a{};
    a.index = static_cast<int32_t>(index);
    a.location = ArgLocation::STACK;
    a.stack_offset = stack_offset;
    a.bytes = stack_bytes;
    a.alignment_bytes = stack_align;
    a.abi_class = hfa ? AbiClass::HFA
                      : (hva ? AbiClass::HVA
                             : (vector ? AbiClass::VECTOR
                                       : (fp_class ? AbiClass::FP
                                                   : (pointer ? AbiClass::POINTER : AbiClass::INTEGER))));
    a.pointer = pointer;
    a.bits = bits;
    a.must_use = true;
    a.exact = true;
    if (homogeneous) {
      a.aggregate = true;
      a.members = static_cast<uint8_t>(members);
      a.element_bits = elem_bits;
      a.element_bytes = elem_bytes;
      a.stack_element_bytes = elem_bytes;
      a.homogeneous_layout_proven = true;
      a.piece_count = static_cast<uint8_t>(members);
      for (uint8_t p = 0u; p < a.piece_count; ++p) {
        a.pieces[p] = AbiPiece{
            p, p, true, RegRef{RegBank::NONE, kNoReg},
            stack_offset + static_cast<uint32_t>(p) * elem_bytes,
            elem_bytes, elem_bits, elem_bytes,
            static_cast<uint32_t>(p) * elem_bytes,
            hfa ? AbiClass::HFA : AbiClass::HVA};
      }
    }
    push_arg(out, a, true);
    stack_offset += stack_bytes;
    if (pointer || param.may_contain_pointers) stack_may_contain_ptrs = true;
  }

  if (proto.variadic) {
    for (uint8_t i = static_cast<uint8_t>(gp); i < 8u; ++i) {
      const RegRef r{RegBank::GP, i};
      AbiRegSrc s{};
      s.reg = r;
      s.bits = 64u;
      s.possible = true;
      s.must_use = false;
      s.exact = false;
      s.abi_class = AbiClass::VARIADIC_UNKNOWN_GP;
      push_src(out, s);

      ClassifiedArg a{};
      a.index = -1;
      a.location = ArgLocation::REGISTER;
      a.regs[0] = r;
      a.reg_count = 1u;
      a.bits = 64u;
      a.abi_class = AbiClass::VARIADIC_UNKNOWN_GP;
      a.possible = true;
      a.may_contain_pointers = true;
      push_arg(out, a, false);
    }
    for (uint8_t i = static_cast<uint8_t>(fp); i < 8u; ++i) {
      const RegRef r{RegBank::FP, i};
      AbiRegSrc s{};
      s.reg = r;
      s.bits = 128u;
      s.possible = true;
      s.must_use = false;
      s.exact = false;
      s.abi_class = AbiClass::VARIADIC_UNKNOWN_FP_VECTOR;
      push_src(out, s);

      ClassifiedArg a{};
      a.index = -1;
      a.location = ArgLocation::REGISTER;
      a.regs[0] = r;
      a.reg_count = 1u;
      a.bits = 128u;
      a.abi_class = AbiClass::VARIADIC_UNKNOWN_FP_VECTOR;
      a.possible = true;
      push_arg(out, a, false);
    }
  }

  out.total_stack_bytes = stack_offset;
  out.stack_args_unknown = proto.variadic || allocation_uncertain;
  out.stack_args_may_contain_pointers = stack_may_contain_ptrs || proto.variadic || allocation_uncertain;
  out.partial = proto.variadic || has_unsupported;
  out.unsupported = has_unsupported;
  out.evidence = has_scalable
                     ? "partial-aapcs64-unsupported-sve"
                     : (allocation_uncertain
                            ? "partial-aapcs64-unproven-layout"
                            : (has_unsupported
                                   ? "partial-aapcs64-unsupported-sve"
                                   : (proto.variadic ? "prototype-aapcs64-variadic" : "prototype-aapcs64")));
}

void classify_darwin_arguments(const CallPrototype& proto, ClassifiedCallArgs& out) {
  init_default_call_args(out);
  if (!proto.has_args || (proto.arg_count > 0u && !proto.args)) {
    fill_conservative_args(Arm64AbiVariant::DARWIN_ARM64, out);
    return;
  }

  static constexpr uint32_t kDarwinVariadicSlotAlign = 8u;

  uint32_t gp = 0u;
  uint32_t fp = 0u;
  uint32_t stack_offset = 0u;
  bool stack_may_contain_ptrs = false;
  bool aggregate_partial = false;
  bool allocation_uncertain = false;

  for (uint32_t index = 0u; index < proto.arg_count; ++index) {
    const TypeDesc& param = proto.args[index];
    const char* type = param.type_name ? param.type_name : "";
    const char* cls = param.abi_class_hint ? param.abi_class_hint : "";

    const bool anonymous_vararg = proto.variadic &&
                                  (param.variadic_param ||
                                   (proto.fixed_param_count >= 0 &&
                                    static_cast<int32_t>(index) >= proto.fixed_param_count));
    const bool force_stack = anonymous_vararg;

    if (allocation_uncertain) {
      aggregate_partial = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::ARGUMENT_LAYOUT_UNPROVEN;
      a.partial = true;
      a.possible = true;
      a.reason = "preceding-argument-layout-not-proven";
      push_arg(out, a, false);
      continue;
    }

    const bool pointer = is_pointer_type(param, type, cls);
    const bool is_complex = !pointer && has_complex_spelling(type, cls, param.has_layout || param.members != nullptr || param.is_aggregate == TriBool::TRUE_VAL);
    const bool complex_fast = is_complex && !param.has_layout && param.members == nullptr;
    const uint32_t complex_elem = is_complex ? parse_complex_fp_elem_bits(type, true) : 0u;
    const uint32_t complex_bits = complex_elem * 2u;
    const uint32_t complex_bytes = complex_bits / 8u;
    const uint32_t complex_nat_align = complex_elem / 8u;
    const bool apple_ld = !pointer && is_apple_long_double_scalar(type, cls);
    const bool agg_meta_invalid =
        (param.is_hfa == TriBool::INVALID) || (param.is_hva == TriBool::INVALID);
    const bool complex_fast_proven = complex_fast && complex_elem > 0u &&
        (param.bits > 0u || param.bytes > 0u) &&
        (param.bits == 0u || param.bits == complex_bits) &&
        (param.bytes == 0u || param.bytes == complex_bytes) &&
        (param.alignment == 0u || (is_power_of_two(param.alignment) && param.alignment >= complex_nat_align && (complex_bytes % param.alignment) == 0u)) &&
        !agg_meta_invalid && param.is_hfa != TriBool::FALSE_VAL &&
        param.is_hva != TriBool::TRUE_VAL && !str_contains_ci(cls, "hva") &&
        param.member_count == 0u && param.element_bits == 0u;
    const AbiClass inferred = !pointer && !is_complex ? infer_typed_homogeneous(param,true) : AbiClass::NONE;
    const bool hfa = !pointer &&
                     (complex_fast_proven ||
                      is_complex ||
                      param.is_hfa == TriBool::TRUE_VAL ||
                      str_contains_ci(cls, "hfa") ||
                      str_contains_ci(cls, "homogeneous") || inferred == AbiClass::HFA);
    const bool hva = !pointer &&
                     (param.is_hva == TriBool::TRUE_VAL || str_contains_ci(cls, "hva") || inferred == AbiClass::HVA);
    const bool homogeneous = hfa || hva;
    const bool agg_hint = (param.is_aggregate == TriBool::TRUE_VAL) ||
                          param.has_layout || param.members != nullptr ||
                          has_aggregate_spelling(type, cls);
    const bool vector = !pointer && !agg_hint &&
                        (param.is_vector == TriBool::TRUE_VAL || has_vector_spelling(type, cls));
    const bool aggregate = !pointer && !homogeneous && !apple_ld && agg_hint;
    const bool fp_class = !pointer && !aggregate &&
                          (apple_ld || hfa || vector ||
                           str_contains_ci(cls, "float") || str_contains_ci(cls, "fp") ||
                           (has_fp_prefix(type) || has_fp128_prefix(type)));

    const ValidatedLayout layout = (homogeneous || aggregate)
                                       ? validate_canonical_layout(param, 0u, true)
                                       : ValidatedLayout{};

    uint32_t members = 1u;
    if (homogeneous) {
      if (complex_fast_proven) {
        members = 2u;
      } else if (layout.valid && layout.member_count >= 1u && layout.member_count <= 4u) {
        members = layout.member_count;
      } else {
        members = 0u;
      }
    }
    const uint32_t declared_bits = complex_fast_proven ? complex_bits : (layout.valid ? layout.bits : param.bits);
    const uint32_t elem_bits = homogeneous
                                   ? (complex_fast_proven ? complex_elem : (layout.valid ? layout.first_member_bits : param.element_bits))
                                   : 0u;
    const uint32_t elem_bytes = homogeneous
                                    ? (complex_fast_proven ? complex_nat_align
                                                           : (layout.valid ? layout.first_member_bytes
                                                                           : (elem_bits > 0u ? ceil_div(elem_bits, 8u) : 0u)))
                                    : 0u;
    const bool explicit_bits_proven = declared_bits > 0u;
    const bool hom_size_matches = !homogeneous || !explicit_bits_proven ||
                                  (members > 0u && elem_bits > 0u &&
                                   static_cast<uint64_t>(declared_bits) == static_cast<uint64_t>(members) * static_cast<uint64_t>(elem_bits));
    const bool complex_layout_ok = !is_complex || complex_fast_proven ||
                                   (complex_elem > 0u && members == 2u && elem_bits == complex_elem &&
                                    param.is_hfa != TriBool::FALSE_VAL && param.is_hva != TriBool::TRUE_VAL &&
                                    !str_contains_ci(cls, "hva"));
    const bool hom_proven = !homogeneous ||
                            complex_fast_proven ||
                            (layout.valid && members > 0u && elem_bits > 0u &&
                             elem_bytes > 0u && elem_bytes * 8u == elem_bits && hom_size_matches &&
                             layout.members_homogeneous && complex_layout_ok && !agg_meta_invalid &&
                             !(hfa && hva));
    const bool agg_proven = !agg_meta_invalid && (!aggregate || layout.valid);

    uint32_t bits = 0u;
    if (homogeneous && members > 0u && elem_bits > 0u) {
      bits = hom_size_matches
                 ? u32_max(8u, u32_min(512u, elem_bits * members))
                 : u32_max(8u, u32_min(512u, explicit_bits_proven ? declared_bits : 64u));
    } else if (aggregate) {
      bits = agg_proven ? u32_max(8u, declared_bits) : 0u;
    } else {
      bits = u32_max(8u, u32_min(512u, explicit_bits_proven ? declared_bits : 64u));
    }

    uint32_t bytes = 0u;
    if (homogeneous || aggregate) {
      bytes = layout.valid ? layout.bytes : (bits > 0u ? u32_max(1u, ceil_div(bits, 8u)) : 0u);
    } else {
      bytes = bits > 0u ? u32_max(1u, ceil_div(bits, 8u)) : 0u;
    }

    const bool explicit_align_proven = is_power_of_two(param.alignment);
    const uint32_t explicit_align_bytes = explicit_align_proven ? param.alignment : 0u;
    bool agg_align_proven = !aggregate;
    uint32_t agg_align_val = 1u;
    if (aggregate) {
      if (explicit_align_proven) {
        agg_align_proven = true;
        agg_align_val = explicit_align_bytes;
      } else if (layout.valid && layout.all_members_have_alignment) {
        agg_align_proven = true;
        agg_align_val = layout.max_member_alignment;
      } else {
        agg_align_proven = false;
      }
    }

    uint32_t align_bytes = explicit_align_proven ? explicit_align_bytes : 1u;
    if (!explicit_align_proven) {
      if (aggregate && agg_align_proven) align_bytes = agg_align_val;
      else if (!aggregate && bytes >= 16u) align_bytes = 16u;
      else if (bytes >= 8u) align_bytes = 8u;
      else if (bytes >= 4u) align_bytes = 4u;
      else if (bytes >= 2u) align_bytes = 2u;
    }

    // PR #10194 D4-R11-001. Darwin sign-extends short but not a
    // typedef named Interval (test_arm64_abi_classifier_native.cpp).
    const bool is_signed = infer_signed_from_type_desc(param);
    const bool apple_ld_conflict = apple_ld && explicit_bits_proven && bits != 64u;

    if (!homogeneous && !aggregate && !apple_ld && !pointer && !vector &&
        explicit_bits_proven && declared_bits > 128u) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::SCALAR_LAYOUT_UNPROVEN;
      a.bits = declared_bits;
      a.partial = true;
      a.possible = true;
      a.reason = "darwin-arm64-scalar-width-exceeds-128";
      push_arg(out, a, false);
      continue;
    }

    if (!homogeneous && !aggregate && !apple_ld && explicit_bits_proven &&
        declared_bits > 64u && declared_bits != 128u) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::SCALAR_LAYOUT_UNPROVEN;
      a.bits = declared_bits;
      a.partial = true;
      a.possible = true;
      a.reason = "scalar-width-size-not-proven";
      push_arg(out, a, false);
      continue;
    }

    if (apple_ld_conflict) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::DARWIN_LONG_DOUBLE_WIDTH_CONFLICT;
      a.bits = bits;
      a.partial = true;
      a.possible = true;
      a.reason = "darwin-arm64-long-double-width-conflicts-with-apple-binary64";
      push_arg(out, a, false);
      continue;
    }


    if (agg_meta_invalid) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::AGGREGATE_METADATA_UNPROVEN;
      a.aggregate = true;
      a.partial = true;
      a.possible = true;
      a.reason = "aggregate-hfa-hva-metadata-invalid";
      push_arg(out, a, false);
      continue;
    }

    if (homogeneous && !hom_proven) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = hfa ? AbiClass::HFA_UNPROVEN : AbiClass::HVA_UNPROVEN;
      a.aggregate = true;
      a.partial = true;
      a.possible = true;
      a.reason = "darwin-arm64-homogeneous-aggregate-layout-not-proven";
      push_arg(out, a, false);
      continue;
    }

    if (aggregate && !agg_proven) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::AGGREGATE_UNPROVEN;
      a.aggregate = true;
      a.partial = true;
      a.possible = true;
      a.reason = "darwin-arm64-aggregate-size-layout-not-proven";
      push_arg(out, a, false);
      continue;
    }

    if (aggregate && bytes > 16u) {
      if (!force_stack && gp < 8u) {
        const RegRef r{RegBank::GP, static_cast<uint8_t>(gp++)};
        AbiRegSrc s{};
        s.reg = r;
        s.bits = 64u;
        s.must_use = true;
        s.exact = true;
        s.abi_class = AbiClass::AGGREGATE_INDIRECT_COPY;
        push_src(out, s);

        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::REGISTER;
        a.regs[0] = r;
        a.reg_count = 1u;
        a.abi_class = AbiClass::AGGREGATE_INDIRECT_COPY;
        a.pointer = true;
        a.bits = 64u;
        a.bytes = 8u;
        a.pointee_bits = bits;
        a.aggregate = true;
        a.caller_copy = true;
        a.may_contain_pointers = param.may_contain_pointers;
        a.must_use = true;
        a.exact = true;
        a.piece_count = 1u;
        a.pieces[0] = AbiPiece{0u, 0u, false, r, 0u, 0u, 64u, 8u, 0u,
                               AbiClass::AGGREGATE_INDIRECT_COPY};
        push_arg(out, a, false);
      } else {
        const uint32_t ptr_off = align_up(stack_offset, 8u);
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::STACK;
        a.stack_offset = ptr_off;
        a.bytes = 8u;
        a.alignment_bytes = 8u;
        a.abi_class = AbiClass::AGGREGATE_INDIRECT_COPY;
        a.pointer = true;
        a.bits = 64u;
        a.pointee_bits = bits;
        a.aggregate = true;
        a.caller_copy = true;
        a.may_contain_pointers = param.may_contain_pointers;
        a.variadic_anonymous = force_stack;
        a.must_use = true;
        a.exact = true;
        a.piece_count = 1u;
        a.pieces[0] = AbiPiece{0u, 0u, true, RegRef{RegBank::NONE, kNoReg}, ptr_off, 8u,
                               64u, 8u, 0u, AbiClass::AGGREGATE_INDIRECT_COPY};
        push_arg(out, a, true);
        stack_offset = ptr_off + 8u;
        // AUDIT-R2-D-02: an indirect copy in a GP register is not a
        // stack pointer; mark only the stack spill (native ABI regression).
        stack_may_contain_ptrs = true;
      }
      continue;
    }

    if (aggregate && !agg_align_proven) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::AGGREGATE_ALIGNMENT_UNPROVEN;
      a.aggregate = true;
      a.partial = true;
      a.possible = true;
      a.reason = "darwin-arm64-aggregate-alignment-not-proven";
      push_arg(out, a, false);
      continue;
    }

    if ((fp_class || hva) && !force_stack) {
      const uint32_t regs_needed = homogeneous ? members : 1u;
      if (fp + regs_needed <= 8u) {
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::REGISTER;
        a.abi_class = hfa ? AbiClass::HFA : (hva ? AbiClass::HVA : (vector ? AbiClass::VECTOR : AbiClass::FP));
        a.pointer = pointer;
        a.bits = bits;
        a.bytes = bytes;
        a.must_use = true;
        a.exact = true;
        for (uint32_t n = 0u; n < regs_needed; ++n) {
          const RegRef r{RegBank::FP, static_cast<uint8_t>(fp++)};
          a.regs[a.reg_count++] = r;
          AbiRegSrc s{};
          s.reg = r;
          s.bits = homogeneous ? elem_bits : (vector ? u32_min(128u, bits) : bits);
          s.must_use = true;
          s.exact = true;
          s.abi_class = a.abi_class;
          push_src(out, s);
        }
        if (homogeneous) {
          a.aggregate = true;
          a.members = static_cast<uint8_t>(members);
          a.element_bits = elem_bits;
          a.element_bytes = elem_bytes;
          a.homogeneous_layout_proven = true;
          a.piece_count = static_cast<uint8_t>(regs_needed);
          for (uint8_t p = 0u; p < a.piece_count; ++p) {
            a.pieces[p] = AbiPiece{
                p, p, false, a.regs[p], 0u, 0u, elem_bits, elem_bytes,
                static_cast<uint32_t>(p) * elem_bytes, hfa ? AbiClass::HFA : AbiClass::HVA};
          }
        }
        push_arg(out, a, false);
        continue;
      }
      if (homogeneous) fp = 8u;
    } else if (!fp_class && !hva) {
      const uint32_t regs_needed = u32_max(1u, ceil_div(bits, 64u));
      if (regs_needed > kMaxClassifierPieces) {
        aggregate_partial = true;
        allocation_uncertain = true;
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::UNKNOWN;
        a.abi_class = aggregate ? AbiClass::AGGREGATE_UNPROVEN : AbiClass::SCALAR_LAYOUT_UNPROVEN;
        a.aggregate = aggregate;
        a.bits = bits;
        a.partial = true;
        a.possible = true;
        a.reason = "darwin-arm64-scalar-width-exceeds-register-pieces";
        push_arg(out, a, false);
        continue;
      }
      // Apple Darwin ARM64 ABI does not round NGRN up to an even register for
      // 16-byte aligned arguments (unlike standard AAPCS64 rule C.8).
      // A composite occupies its physical size rounded to 8 bytes (AAPCS64
      // C.12/C.13), not its logical bit width. PR #10016 review thread
      // 4838360524: after seven x arguments, a 16-byte aggregate with 8 bytes
      // of trailing padding needs x7 and x8, so it goes to the stack at
      // offset 0; checking the one logical register made it UNKNOWN
      // (regression test_arm64_abi_classifier_native
      // test_darwin_padded_aggregate_overflows_to_stack).
      const uint32_t phys_regs = aggregate ? u32_max(regs_needed, ceil_div(bytes, 8u)) : regs_needed;
      if (aggregate && bytes > ceil_div(bits, 8u) && gp + phys_regs <= 8u && !force_stack) {
        aggregate_partial = true;
        allocation_uncertain = true;
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::UNKNOWN;
        a.abi_class = AbiClass::AGGREGATE_PADDING_REGISTER_LAYOUT_UNPROVEN;
        a.aggregate = true;
        a.partial = true;
        a.possible = true;
        a.reason = "aggregate-physical-padding-register-layout-not-represented";
        push_arg(out, a, false);
        continue;
      }
      if (regs_needed <= 4u && gp + phys_regs <= 8u && !force_stack) {
        ClassifiedArg a{};
        a.index = static_cast<int32_t>(index);
        a.location = ArgLocation::REGISTER;
        a.abi_class = aggregate
                          ? AbiClass::AGGREGATE
                          : (pointer ? AbiClass::POINTER
                                     : (regs_needed > 1u ? AbiClass::WIDE_INTEGER : AbiClass::INTEGER));
        a.pointer = pointer;
        a.bits = bits;
        a.bytes = bytes;
        a.must_use = true;
        a.exact = true;
        for (uint8_t n = 0u; n < static_cast<uint8_t>(regs_needed); ++n) {
          const RegRef r{RegBank::GP, static_cast<uint8_t>(gp++)};
          a.regs[a.reg_count++] = r;
          AbiRegSrc s{};
          s.reg = r;
          s.bits = 64u;
          s.must_use = true;
          s.exact = true;
          s.abi_class = a.abi_class;
          push_src(out, s);
        }
        if (aggregate || regs_needed > 1u) {
          a.bytes = regs_needed * 8u;
          a.piece_count = static_cast<uint8_t>(regs_needed);
          for (uint8_t p = 0u; p < a.piece_count; ++p) {
            const uint32_t rem = (bits > static_cast<uint32_t>(p) * 64u)
                                     ? (bits - static_cast<uint32_t>(p) * 64u)
                                     : 1u;
            a.pieces[p] = AbiPiece{
                p, p, false, a.regs[p], 0u, 0u, u32_min(64u, rem), 8u,
                static_cast<uint32_t>(p) * 8u,
                aggregate ? AbiClass::AGGREGATE : AbiClass::WIDE_INTEGER};
          }
        }
        if (aggregate) {
          a.aggregate = true;
          a.alignment_bytes = align_bytes;
        }
        if (bits < 32u && !pointer && !aggregate) {
          a.caller_extended = true;
          a.extension = is_signed ? CallerExtension::SIGN_EXTEND_32
                                  : CallerExtension::ZERO_EXTEND_32;
        }
        push_arg(out, a, false);
        continue;
      }
      gp = 8u;
    }

    // Darwin ARM64 stack allocation (compact <8B for fixed args; 8B-aligned for anonymous variadic args).
    const uint32_t hom_member_align = (homogeneous && layout.valid) ? layout.max_member_alignment : 0u;
    const uint32_t natural_stack_align = homogeneous
        ? u32_max(elem_bytes > 0u ? elem_bytes : 1u, u32_max(explicit_align_bytes, hom_member_align))
        : (aggregate ? u32_max(8u, align_bytes) : align_bytes);
    if (natural_stack_align > 16u) {
      aggregate_partial = true;
      allocation_uncertain = true;
      ClassifiedArg a{};
      a.index = static_cast<int32_t>(index);
      a.location = ArgLocation::UNKNOWN;
      a.abi_class = AbiClass::ARGUMENT_LAYOUT_UNPROVEN;
      a.partial = true;
      a.possible = true;
      a.reason = "darwin-arm64-stack-overalignment-not-proven";
      push_arg(out, a, false);
      continue;
    }
    const uint32_t stack_align = force_stack ? u32_max(kDarwinVariadicSlotAlign, natural_stack_align) : natural_stack_align;
    stack_offset = align_up(stack_offset, stack_align);
    const uint32_t stack_bytes = homogeneous
                                     ? u32_max(bytes, elem_bytes * members)
                                     : (aggregate
                                            ? align_up(u32_max(1u, bytes), 8u)
                                            : (bits > 64u ? u32_max(8u, ceil_div(bits, 64u) * 8u) : bytes));
    const uint32_t stack_slot_bytes = force_stack
                                          ? align_up(stack_bytes, kDarwinVariadicSlotAlign)
                                          : stack_bytes;

    ClassifiedArg a{};
    a.index = static_cast<int32_t>(index);
    a.location = ArgLocation::STACK;
    a.stack_offset = stack_offset;
    a.bytes = stack_bytes;
    a.alignment_bytes = stack_align;
    a.abi_class = aggregate
                      ? AbiClass::AGGREGATE
                      : (hfa ? AbiClass::HFA
                             : (hva ? AbiClass::HVA
                                    : (vector ? AbiClass::VECTOR
                                              : (fp_class ? AbiClass::FP
                                                          : (pointer ? AbiClass::POINTER : AbiClass::INTEGER)))));
    a.pointer = pointer;
    a.bits = bits;
    a.aggregate = aggregate || homogeneous;
    a.must_use = true;
    a.exact = true;
    a.variadic_anonymous = force_stack;
    a.compact_darwin_slot = !force_stack;

    if (homogeneous) {
      a.members = static_cast<uint8_t>(members);
      a.element_bits = elem_bits;
      a.element_bytes = elem_bytes;
      a.stack_element_bytes = elem_bytes;
      a.homogeneous_layout_proven = true;
      a.piece_count = static_cast<uint8_t>(members);
      for (uint8_t p = 0u; p < a.piece_count; ++p) {
        a.pieces[p] = AbiPiece{
            p, p, true, RegRef{RegBank::NONE, kNoReg},
            stack_offset + static_cast<uint32_t>(p) * elem_bytes,
            elem_bytes, elem_bits, elem_bytes,
            static_cast<uint32_t>(p) * elem_bytes,
            hfa ? AbiClass::HFA : AbiClass::HVA};
      }
    } else if (aggregate) {
      a.piece_count = 1u;
      a.pieces[0] = AbiPiece{0u, 0u, true, RegRef{RegBank::NONE, kNoReg}, stack_offset,
                             stack_align, bits, stack_bytes, 0u, AbiClass::AGGREGATE};
    } else if (bits > 64u) {
      const uint32_t pcnt = u32_min(kMaxClassifierPieces, u32_max(1u, ceil_div(bits, 64u)));
      a.piece_count = static_cast<uint8_t>(pcnt);
      for (uint8_t p = 0u; p < a.piece_count; ++p) {
        const uint32_t rem = (bits > static_cast<uint32_t>(p) * 64u)
                                 ? (bits - static_cast<uint32_t>(p) * 64u)
                                 : 1u;
        a.pieces[p] = AbiPiece{
            p, p, true, RegRef{RegBank::NONE, kNoReg},
            stack_offset + static_cast<uint32_t>(p) * 8u, 8u,
            u32_min(64u, rem), 8u, static_cast<uint32_t>(p) * 8u,
            vector ? AbiClass::VECTOR : AbiClass::WIDE_INTEGER};
      }
    }

    push_arg(out, a, true);
    stack_offset += stack_slot_bytes;
    if (pointer || param.may_contain_pointers) stack_may_contain_ptrs = true;
  }

  out.total_stack_bytes = stack_offset;
  out.stack_args_unknown = proto.variadic || allocation_uncertain;
  out.stack_args_may_contain_pointers = stack_may_contain_ptrs || proto.variadic || allocation_uncertain;
  out.partial = proto.variadic || aggregate_partial;
  out.has_variadic_tail = proto.variadic;
  out.variadic_tail_slot_alignment = proto.variadic ? kDarwinVariadicSlotAlign : 0u;
  out.evidence = proto.variadic ? "prototype-darwin-arm64-variadic" : "prototype-darwin-arm64";
}

void classify_darwin_swift_arguments(const CallPrototype& proto, ClassifiedCallArgs& out) {
  init_default_call_args(out);
  if (!proto.has_args || (proto.arg_count > 0u && !proto.args)) {
    fill_conservative_args(Arm64AbiVariant::DARWIN_SWIFT_ARM64, out);
    return;
  }

  TypeDesc regular_args[kMaxClassifierArgs];
  uint32_t regular_orig_idx[kMaxClassifierArgs];
  uint32_t regular_count = 0u;

  ClassifiedArg special_args[8];
  AbiRegSrc special_srcs[8];
  uint32_t special_count = 0u;

  uint8_t seen_roles = 0u;
  bool dup_role = false;
  bool has_self = false;
  bool has_error = proto.swift_throws;
  bool has_async = proto.swift_async;
  int32_t extracted_before_fixed = 0;

  for (uint32_t i = 0u; i < proto.arg_count && i < kMaxClassifierArgs; ++i) {
    const TypeDesc& p = proto.args[i];
    SwiftParamRole role = p.swift_role;
    if (role == SwiftParamRole::NONE && p.abi_class_hint) {
      if (str_eq_ci(p.abi_class_hint, "swiftself") || str_eq_ci(p.abi_class_hint, "swift-self")) {
        role = SwiftParamRole::SWIFT_SELF;
      } else if (str_eq_ci(p.abi_class_hint, "swifterror") || str_eq_ci(p.abi_class_hint, "swift-error")) {
        role = SwiftParamRole::SWIFT_ERROR;
      } else if (str_eq_ci(p.abi_class_hint, "swiftasync") || str_eq_ci(p.abi_class_hint, "swift-async")) {
        role = SwiftParamRole::SWIFT_ASYNC;
      }
    }
    if (role != SwiftParamRole::NONE) {
      if (role != SwiftParamRole::SWIFT_SELF &&
          role != SwiftParamRole::SWIFT_ERROR &&
          role != SwiftParamRole::SWIFT_ASYNC) {
        fill_conservative_args(Arm64AbiVariant::DARWIN_SWIFT_ARM64, out);
        out.swift_self = false;
        out.swift_throws = false;
        out.swift_async = false;
        return;
      }
      if (proto.fixed_param_count >= 0 && static_cast<int32_t>(i) < proto.fixed_param_count) {
        ++extracted_before_fixed;
      }
      const uint8_t bit = static_cast<uint8_t>(1u << static_cast<uint8_t>(role));
      if ((seen_roles & bit) != 0u) dup_role = true;
      seen_roles |= bit;

      uint8_t reg_idx = 20u;
      AbiClass acls = AbiClass::SWIFT_SELF;
      if (role == SwiftParamRole::SWIFT_SELF) {
        has_self = true;
        reg_idx = 20u;
        acls = AbiClass::SWIFT_SELF;
      } else if (role == SwiftParamRole::SWIFT_ERROR) {
        has_error = true;
        reg_idx = 21u;
        acls = AbiClass::SWIFT_ERROR;
      } else {
        has_async = true;
        reg_idx = 22u;
        acls = AbiClass::SWIFT_ASYNC;
      }
      if (special_count < 8u) {
        AbiRegSrc s{};
        s.reg = RegRef{RegBank::GP, reg_idx};
        s.bits = 64u;
        s.must_use = true;
        s.exact = true;
        s.abi_class = acls;
        s.swift_role = role;
        special_srcs[special_count] = s;

        ClassifiedArg a{};
        a.index = static_cast<int32_t>(i);
        a.location = ArgLocation::REGISTER;
        a.regs[0] = s.reg;
        a.reg_count = 1u;
        a.bits = 64u;
        a.abi_class = acls;
        a.swift_role = role;
        a.pointer = true;
        a.must_use = true;
        a.exact = true;
        a.may_contain_pointers = true;
        special_args[special_count] = a;
        ++special_count;
      }
    } else {
      regular_args[regular_count] = p;
      regular_orig_idx[regular_count] = i;
      ++regular_count;
    }
  }

  CallPrototype reg_proto = proto;
  reg_proto.args = regular_args;
  reg_proto.arg_count = regular_count;
  if (proto.fixed_param_count >= 0) {
    const int32_t adj = proto.fixed_param_count - extracted_before_fixed;
    reg_proto.fixed_param_count = adj > 0 ? adj : 0;
  }

  ClassifiedCallArgs base{};
  classify_darwin_arguments(reg_proto, base);

  // Remap indices and merge special Swift args in original parameter order.
  out = base;
  out.arg_count = 0u;
  out.stack_arg_count = 0u;

  uint32_t r_pos = 0u;
  uint32_t s_pos = 0u;
  while (r_pos < base.arg_count || s_pos < special_count) {
    int32_t r_idx = (r_pos < base.arg_count)
                        ? ((base.args[r_pos].index >= 0 &&
                            static_cast<uint32_t>(base.args[r_pos].index) < regular_count)
                               ? static_cast<int32_t>(regular_orig_idx[base.args[r_pos].index])
                               : base.args[r_pos].index)
                        : 0x7FFFFFFF;
    int32_t s_idx = (s_pos < special_count) ? special_args[s_pos].index : 0x7FFFFFFF;
    if (r_pos < base.arg_count && (s_pos >= special_count || r_idx <= s_idx)) {
      ClassifiedArg a = base.args[r_pos++];
      a.index = r_idx;
      push_arg(out, a, a.location == ArgLocation::STACK);
    } else {
      push_arg(out, special_args[s_pos++], false);
    }
  }

  for (uint32_t i = 0u; i < special_count; ++i) {
    push_src(out, special_srcs[i]);
  }
  if (has_error && (seen_roles & (1u << static_cast<uint8_t>(SwiftParamRole::SWIFT_ERROR))) == 0u) {
    AbiRegSrc s{};
    s.reg = RegRef{RegBank::GP, 21u};
    s.bits = 64u;
    s.must_use = true;
    s.exact = true;
    s.implicit = true;
    s.abi_class = AbiClass::SWIFT_ERROR;
    s.swift_role = SwiftParamRole::SWIFT_ERROR;
    push_src(out, s);
  }
  if (has_async && (seen_roles & (1u << static_cast<uint8_t>(SwiftParamRole::SWIFT_ASYNC))) == 0u) {
    AbiRegSrc s{};
    s.reg = RegRef{RegBank::GP, 22u};
    s.bits = 64u;
    s.must_use = true;
    s.exact = true;
    s.implicit = true;
    s.abi_class = AbiClass::SWIFT_ASYNC;
    s.swift_role = SwiftParamRole::SWIFT_ASYNC;
    push_src(out, s);
  }

  out.partial = base.partial || dup_role;
  out.swift_self = has_self;
  out.swift_throws = has_error;
  out.swift_async = has_async;
  out.evidence = "prototype-darwin-swift-arm64";
}

void make_indirect_return(ClassifiedReturn& out, uint32_t ptr_bits) {
  init_default_return(out);
  out.is_void = false;
  out.bits = ptr_bits;
  out.pointer_bits = ptr_bits;
  out.aggregate = true;
  out.indirect = true;
  out.hidden_result_ptr_reg = 8u;
  out.abi_class = AbiClass::INDIRECT_RESULT;
}

void classify_aapcs64_return_impl(const TypeDesc& ret, bool has_return, ClassifiedReturn& out, bool long_double_64 = false) {
  init_default_return(out);
  if (!has_return) return;

  const char* type = ret.type_name ? ret.type_name : "";
  const char* cls = ret.abi_class_hint ? ret.abi_class_hint : "";
  if (ret.is_void || str_eq_ci(type, "void") || str_eq_ci(cls, "void")) {
    return;
  }

  const bool is_ptr = is_pointer_type(ret, type, cls);
  const bool is_complex = !is_ptr && has_complex_spelling(type, cls, ret.has_layout || ret.members != nullptr || ret.is_aggregate == TriBool::TRUE_VAL);
  if (is_complex && !ret.has_layout && ret.members == nullptr) {
    if (ret.indirect_result || str_eq_ci(cls, "indirect")) {
      if (ret.bits == 0u) {
        out.is_void = false;
        out.aggregate = true;
        out.partial = true;
        out.abi_class = AbiClass::AGGREGATE_UNPROVEN;
        out.reason = "aapcs64-aggregate-return-size-not-proven";
      } else make_indirect_return(out, 64u);
      return;
    }
    if (ret.is_hfa == TriBool::INVALID || ret.is_hva == TriBool::INVALID) {
      out.is_void = false;
      out.bits = ret.bits;
      out.aggregate = true;
      out.partial = true;
      out.abi_class = AbiClass::AGGREGATE_METADATA_UNPROVEN;
      out.reason = "aapcs64-return-hfa-hva-metadata-invalid";
      return;
    }
    const uint32_t elem_bits = parse_complex_fp_elem_bits(type, long_double_64);
    const uint32_t total_bits = elem_bits * 2u;
    const uint32_t total_bytes = total_bits / 8u;
    const uint32_t nat_align = elem_bits / 8u;
    const bool align_ok = ret.alignment == 0u ||
        (is_power_of_two(ret.alignment) &&
         (long_double_64 ? (ret.alignment >= nat_align && (total_bytes % ret.alignment) == 0u)
                         : (ret.alignment == nat_align)));
    const bool ok = elem_bits > 0u &&
        (ret.bits > 0u || ret.bytes > 0u || ret.complex_return_width_evidence > 0u) &&
        (ret.bits == 0u || ret.bits == total_bits) &&
        (ret.bytes == 0u || ret.bytes == total_bytes) &&
        !ret.complex_return_width_conflict &&
        (ret.complex_return_width_evidence == 0u || ret.complex_return_width_evidence == total_bits) &&
        align_ok &&
        ret.is_hfa != TriBool::FALSE_VAL &&
        ret.is_hva != TriBool::TRUE_VAL && !str_contains_ci(cls, "hva") &&
        !ret.complex_return_member_metadata_present &&
        ret.member_count == 0u && ret.element_bits == 0u;
    if (!ok) {
      out.is_void = false;
      out.bits = ret.bits;
      out.aggregate = true;
      out.partial = true;
      out.abi_class = AbiClass::HFA_UNPROVEN;
      out.reason = "aapcs64-homogeneous-return-layout-not-proven";
      return;
    }
    out.is_void = false;
    out.bits = total_bits;
    out.bytes = total_bytes;
    out.aggregate = true;
    out.homogeneous_layout_proven = true;
    out.members = 2u;
    out.element_bits = elem_bits;
    out.abi_class = AbiClass::HFA;
    out.reg_count = 2u;
    out.piece_count = 2u;
    for (uint8_t i = 0u; i < 2u; ++i) {
      out.regs[i] = RegRef{RegBank::FP, i};
      out.pieces[i] = AbiPiece{
          i, i, false, out.regs[i], 0u, 0u, elem_bits, nat_align,
          static_cast<uint32_t>(i) * nat_align, AbiClass::HFA};
    }
    return;
  }
  const bool aggregate = !is_ptr &&
                         (ret.is_aggregate == TriBool::TRUE_VAL ||
                          ret.has_layout || ret.members != nullptr ||
                          is_complex ||
                          has_aggregate_spelling(type, cls));
  const uint32_t explicit_bits = ret.bits;
  const ValidatedLayout layout = aggregate ? validate_canonical_layout(ret, explicit_bits, long_double_64) : ValidatedLayout{};

  if (aggregate && !layout.valid) {
    out.is_void = false;
    out.bits = explicit_bits;
    out.aggregate = true;
    out.partial = true;
    out.abi_class = AbiClass::AGGREGATE_UNPROVEN;
    out.reason = "aapcs64-aggregate-return-size-layout-unproven";
    return;
  }

  const bool is_indirect = ret.indirect_result || str_eq_ci(cls, "indirect");
  if (is_indirect && aggregate && explicit_bits == 0u) {
    out.is_void = false;
    out.aggregate = true;
    out.partial = true;
    out.abi_class = AbiClass::AGGREGATE_UNPROVEN;
    out.reason = "aapcs64-aggregate-return-size-not-proven";
    return;
  }
  if (is_indirect) {
    make_indirect_return(out, 64u);
    return;
  }

  const AbiClass scalable = !is_ptr ? check_scalable_class(type, cls) : AbiClass::NONE;
  if (scalable != AbiClass::NONE) {
    out.is_void = false;
    out.unsupported = true;
    out.partial = true;
    out.abi_class = scalable;
    out.reason = "unsupported-aapcs64-sve-return";
    return;
  }

  // AAPCS64 long double is IEEE binary128; Darwin normalizes that spelling
  // to double before entering this shared path. Explicit widths still win.
  const uint32_t scalar_default =
      (!is_ptr && !aggregate && (has_long_double_spelling(type) || has_fp128_prefix(type))) ? 128u : 64u;
  const uint32_t return_bits = aggregate
                                   ? (explicit_bits > 0u ? explicit_bits : (layout.valid ? layout.bits : 0u))
                                   : (explicit_bits > 0u ? explicit_bits : scalar_default);
  if (aggregate && return_bits == 0u) {
    out.is_void = false;
    out.aggregate = true;
    out.partial = true;
    out.abi_class = AbiClass::AGGREGATE_UNPROVEN;
    out.reason = "aapcs64-aggregate-return-size-not-proven";
    return;
  }

  if (!is_ptr && (ret.is_hfa == TriBool::INVALID || ret.is_hva == TriBool::INVALID)) {
    out.is_void = false;
    out.bits = return_bits;
    out.aggregate = aggregate;
    out.partial = true;
    out.abi_class = AbiClass::AGGREGATE_METADATA_UNPROVEN;
    out.reason = "aapcs64-return-hfa-hva-metadata-invalid";
    return;
  }

  if (aggregate && layout.valid && layout.bytes > ceil_div(return_bits, 8u)) {
    if (layout.bytes > 16u) {
      make_indirect_return(out, 64u);
      return;
    }
    out.is_void = false;
    out.bits = return_bits;
    out.bytes = layout.bytes;
    out.aggregate = true;
    out.partial = true;
    out.abi_class = AbiClass::AGGREGATE_PADDING_REGISTER_LAYOUT_UNPROVEN;
    out.reason = "aapcs64-padded-aggregate-return-layout-not-represented";
    return;
  }

  // Homogeneous HFA/HVA return check.
  const AbiClass inferred = !is_ptr && !is_complex ? infer_typed_homogeneous(ret,long_double_64) : AbiClass::NONE;
  const bool is_hfa = !is_ptr && (is_complex || ret.is_hfa == TriBool::TRUE_VAL || str_contains_ci(cls, "hfa") || str_contains_ci(cls, "homogeneous") || inferred == AbiClass::HFA);
  const bool is_hva = !is_ptr && (ret.is_hva == TriBool::TRUE_VAL || str_contains_ci(cls, "hva") || inferred == AbiClass::HVA);
  if (is_hfa || is_hva) {
    const bool ret_meta_invalid = (ret.is_hfa == TriBool::INVALID || ret.is_hva == TriBool::INVALID);
    const uint32_t members = layout.valid ? layout.member_count : ret.member_count;
    const uint32_t elem_bits = ret.element_bits > 0u
                                   ? ret.element_bits
                                   : (layout.valid ? layout.first_member_bits : 0u);
    const uint32_t elem_bytes = layout.valid ? layout.first_member_bytes : ceil_div(elem_bits, 8u);
    const bool valid_hom_elem = is_hva
                                    ? (elem_bits == 64u || elem_bits == 128u)
                                    : (elem_bits == 16u || elem_bits == 32u || elem_bits == 64u || elem_bits == 128u);
    const uint32_t complex_expected_elem = is_complex ? parse_complex_fp_elem_bits(type, long_double_64) : 0u;
    const bool complex_ret_ok = !is_complex ||
                                (complex_expected_elem > 0u && members == 2u && elem_bits == complex_expected_elem &&
                                 ret.is_hfa != TriBool::FALSE_VAL);
    const bool ok = members >= 1u && members <= 4u && elem_bits > 0u &&
                    valid_hom_elem &&
                    complex_ret_ok &&
                    elem_bytes > 0u && static_cast<uint64_t>(elem_bytes) * 8ULL == static_cast<uint64_t>(elem_bits) &&
                    static_cast<uint64_t>(return_bits) == static_cast<uint64_t>(members) * static_cast<uint64_t>(elem_bits) &&
                    !(is_hfa && is_hva) &&
                    !ret_meta_invalid &&
                    (!layout.valid || layout.members_homogeneous);
    if (!ok) {
      out.is_void = false;
      out.bits = return_bits;
      out.aggregate = true;
      out.partial = true;
      out.abi_class = is_hva ? AbiClass::HVA_UNPROVEN : AbiClass::HFA_UNPROVEN;
      out.reason = "aapcs64-homogeneous-return-layout-not-proven";
      return;
    }
    out.is_void = false;
    out.bits = return_bits;
    out.bytes = elem_bytes * members;
    out.aggregate = true;
    out.homogeneous_layout_proven = true;
    out.members = static_cast<uint8_t>(members);
    out.element_bits = elem_bits;
    out.abi_class = is_hva ? AbiClass::HVA : AbiClass::HFA;
    out.reg_count = static_cast<uint8_t>(members);
    out.piece_count = static_cast<uint8_t>(members);
    for (uint8_t i = 0u; i < out.reg_count; ++i) {
      out.regs[i] = RegRef{RegBank::FP, i};
      out.pieces[i] = AbiPiece{
          i, i, false, out.regs[i], 0u, 0u, elem_bits, elem_bytes,
          static_cast<uint32_t>(i) * elem_bytes, out.abi_class};
    }
    return;
  }

  // ARM64-ABI-R1-006: expose the byte width even for a scalar in one
  // register (e.g. 32-bit float -> 4, test_arm64_abi_classifier_native.cpp).
  // PR #10198: struct vector { uint64_t a, b; } returns in x0/x1.
  // Its tag cannot override the layout. HFAs/HVAs are handled above.
  // Regression: test_arm64_abi_classifier_native.cpp.
  const bool vector_return = ret.is_vector == TriBool::TRUE_VAL || has_vector_spelling(type, cls);
  if (!is_ptr && !aggregate && (vector_return ||
                  str_contains_ci(cls, "fp") || str_contains_ci(cls, "float") ||
                  (has_fp_prefix(type) || has_fp128_prefix(type)))) {
    out.is_void = false;
    out.regs[0] = RegRef{RegBank::FP, 0u};
    out.reg_count = 1u;
    out.bits = return_bits;
    out.bytes = ceil_div(return_bits, 8u);
    out.abi_class = vector_return ? AbiClass::VECTOR : AbiClass::FP;
    return;
  }

  const bool wide_int = !is_ptr && !aggregate && (has_wide_int128_spelling(type, cls) || return_bits == 128u);
  if (aggregate && return_bits > 128u) {
    make_indirect_return(out, 64u);
    return;
  }
  if ((aggregate && return_bits > 64u) || wide_int) {
    const uint32_t cnt = ceil_div(return_bits, 64u);
    if (cnt == 0u || cnt > 2u) {
      out.is_void = false;
      out.aggregate = true;
      out.partial = true;
      out.reason = "aapcs64-aggregate-return-width-not-proven";
      return;
    }
    out.is_void = false;
    out.bits = return_bits;
    out.bytes = cnt * 8u;
    out.aggregate = aggregate;
    out.wide_integer = wide_int;
    out.abi_class = aggregate ? AbiClass::AGGREGATE : AbiClass::WIDE_INTEGER;
    out.reg_count = static_cast<uint8_t>(cnt);
    out.piece_count = static_cast<uint8_t>(cnt);
    for (uint8_t i = 0u; i < out.reg_count; ++i) {
      out.regs[i] = RegRef{RegBank::GP, i};
      const uint32_t rem = (return_bits > static_cast<uint32_t>(i) * 64u)
                               ? (return_bits - static_cast<uint32_t>(i) * 64u)
                               : 1u;
      out.pieces[i] = AbiPiece{
          i, i, false, out.regs[i], 0u, 0u, u32_min(64u, rem), 8u,
          static_cast<uint32_t>(i) * 8u, AbiClass::AGGREGATE};
    }
    return;
  }

  if (aggregate) {
    out.is_void = false;
    out.regs[0] = RegRef{RegBank::GP, 0u};
    out.reg_count = 1u;
    out.bits = return_bits;
    out.bytes = 8u;
    out.aggregate = true;
    out.abi_class = AbiClass::INTEGER_AGGREGATE;
    out.piece_count = 1u;
    out.pieces[0] = AbiPiece{0u, 0u, false, out.regs[0], 0u, 0u, return_bits, 8u, 0u,
                             AbiClass::AGGREGATE};
    return;
  }

  if (type[0] != '\0' || cls[0] != '\0' || ret.returns_value) {
    out.is_void = false;
    out.regs[0] = RegRef{RegBank::GP, 0u};
    out.reg_count = 1u;
    out.bits = return_bits;
    out.bytes = ceil_div(return_bits, 8u);
    out.abi_class = is_ptr ? AbiClass::POINTER : AbiClass::INTEGER;
  }
}

void classify_darwin_return_impl(const TypeDesc& ret, bool has_return, ClassifiedReturn& out) {
  init_default_return(out);
  if (!has_return) return;
  const char* type = ret.type_name ? ret.type_name : "";
  const char* cls = ret.abi_class_hint ? ret.abi_class_hint : "";
  if (is_apple_long_double_scalar(type, cls) && !ret.is_void) {
    if (ret.bits > 0u && ret.bits != 64u) {
      out.is_void = false;
      out.bits = ret.bits;
      out.partial = true;
      out.unsupported = true;
      out.abi_class = AbiClass::DARWIN_LONG_DOUBLE_WIDTH_CONFLICT;
      out.reason = "darwin-arm64-long-double-width-conflicts-with-apple-binary64";
      return;
    }
    TypeDesc norm = ret;
    norm.type_name = "double";
    norm.abi_class_hint = "fp";
    classify_aapcs64_return_impl(norm, has_return, out, true);
    return;
  }
  classify_aapcs64_return_impl(ret, has_return, out, true);
}

void classify_darwin_swift_return_impl(
    const CallPrototype& proto, ClassifiedReturn& out, bool has_selected_prototype = true) {
  const TypeDesc& ret = proto.ret;
  const char* type = ret.type_name ? ret.type_name : "";
  const char* cls = ret.abi_class_hint ? ret.abi_class_hint : "";
  const bool aggregate_evidence = ret.has_layout || ret.members != nullptr || ret.is_aggregate == TriBool::TRUE_VAL;
  if (!has_selected_prototype && !is_pointer_type(ret, type, cls) &&
      has_complex_spelling(type, cls, aggregate_evidence)) {
    // #10047: top-level elementBits or members must not turn a Swift
    // double _Complex function return from v0/v1 into an unproven or GP
    // return. Only a selected prototype supplies the C ABI member layout.
    // Keep the original descriptor for Swift's aggregate overrides below.
    // Regression: arm64-abi-wasm-js-conformance.test.mjs.
    TypeDesc complex{};
    complex.type_name = ret.type_name;
    complex.abi_class_hint = ret.abi_class_hint;
    complex.is_void = ret.is_void;
    complex.returns_value = ret.returns_value;
    complex.bits = ret.complex_return_width_evidence;
    complex.complex_return_width_conflict = ret.complex_return_width_conflict;
    classify_darwin_return_impl(complex, proto.has_return, out);
  } else {
    classify_darwin_return_impl(ret, proto.has_return, out);
  }
  const bool throws_err = proto.swift_throws;
  if (out.is_void) {
    if (throws_err) {
      out.swift_throws = true;
      out.swift_error_reg = 21u;
    }
    return;
  }
  if (out.unsupported) return;

  // A failed homogeneous proof is not evidence for a Swift integer tuple.
  // Treat textual class hints like their corresponding boolean metadata.
  const bool is_hom = (out.abi_class == AbiClass::HFA || out.abi_class == AbiClass::HVA ||
                       out.abi_class == AbiClass::HFA_UNPROVEN || out.abi_class == AbiClass::HVA_UNPROVEN ||
                       out.abi_class == AbiClass::AGGREGATE_METADATA_UNPROVEN ||
                       ret.is_hfa == TriBool::TRUE_VAL || ret.is_hva == TriBool::TRUE_VAL ||
                       ret.is_hfa == TriBool::INVALID || ret.is_hva == TriBool::INVALID ||
                       str_contains_ci(cls, "hfa") || str_contains_ci(cls, "homogeneous") ||
                       str_contains_ci(cls, "hva"));
  const bool is_explicit_indirect = ret.indirect_result || ret.non_trivial_for_calls ||
                                    (ret.abi_class_hint && str_eq_ci(ret.abi_class_hint, "indirect"));
  if (is_hom && !is_explicit_indirect) {
    if (throws_err) {
      out.swift_throws = true;
      out.swift_error_reg = 21u;
    }
    return;
  }

  const uint32_t ret_bytes = (ret.bytes > 0u)
                                 ? ret.bytes
                                 : ((ret.bits > 0u && (ret.bits % 8u) == 0u) ? (ret.bits / 8u) : 0u);
  const bool is_agg = (ret.is_aggregate == TriBool::TRUE_VAL) ||
                      (ret.abi_class_hint &&
                       (str_eq_ci(ret.abi_class_hint, "aggregate") ||
                        str_eq_ci(ret.abi_class_hint, "tuple"))) ||
                      ret.has_layout || ret.members != nullptr;

  const bool base_missing_layout =
      out.partial &&
      out.reason != nullptr &&
      (str_eq_ci(out.reason, "aapcs64-aggregate-return-size-layout-unproven") ||
       str_eq_ci(out.reason, "aapcs64-aggregate-return-size-not-proven"));

  if (is_explicit_indirect || (is_agg && ret_bytes > 32u)) {
    if (!out.indirect && (!out.partial || base_missing_layout)) {
      make_indirect_return(out, 64u);
    }
    if (throws_err) {
      out.swift_throws = true;
      out.swift_error_reg = 21u;
    }
    return;
  }

  // Swift ARM64 direct return supports up to 4 GPRs (x0..x3, <= 32 bytes).
  const bool needs_swift_direct =
      is_agg && ret_bytes > 0u &&
      ((ret_bytes > 16u && ret_bytes <= 32u) ||
       (ret_bytes <= 16u && base_missing_layout) ||
       (ret_bytes > 8u && ret_bytes <= 16u && !out.aggregate && !out.partial && !out.indirect));

  if (needs_swift_direct) {
    init_default_return(out);
    const uint32_t reg_count = ceil_div(ret_bytes, 8u);
    out.is_void = false;
    out.bits = ret_bytes * 8u;
    out.bytes = ret_bytes;
    out.aggregate = true;
    out.indirect = false;
    out.partial = false;
    out.abi_class = AbiClass::SWIFT_DIRECT_AGGREGATE_RETURN;
    out.reg_count = static_cast<uint8_t>(reg_count);
    out.piece_count = static_cast<uint8_t>(reg_count);
    for (uint8_t i = 0u; i < out.reg_count; ++i) {
      out.regs[i] = RegRef{RegBank::GP, i};
      const uint32_t rem_bits = (out.bits > static_cast<uint32_t>(i) * 64u)
                                    ? (out.bits - static_cast<uint32_t>(i) * 64u)
                                    : 1u;
      const uint32_t rem_bytes = (ret_bytes > static_cast<uint32_t>(i) * 8u)
                                     ? (ret_bytes - static_cast<uint32_t>(i) * 8u)
                                     : 1u;
      out.pieces[i] = AbiPiece{
          i, i, false, out.regs[i], 0u, 0u,
          u32_min(64u, rem_bits), u32_min(8u, rem_bytes),
          static_cast<uint32_t>(i) * 8u, AbiClass::SWIFT_DIRECT_AGGREGATE_RETURN};
    }
  }

  if (throws_err) {
    out.swift_throws = true;
    out.swift_error_reg = 21u;
  }
}

}  // namespace

// AUDIT-R1-D-006: CGPoint/NSPoint are not signed types merely because
// their name ends in "int". Recognize complete primitive specifiers and
// whole standard aliases only; leave unknown named types unspecified.
// Regression: cpp/tests/test_arm64_abi_classifier_native.cpp.
bool infer_signed_from_type_desc(const hex::abi::TypeDesc& td) {
  if (td.is_signed != hex::abi::TriBool::UNSET) {
    return td.is_signed == hex::abi::TriBool::TRUE_VAL;
  }
  auto type_space = [](char c) { return is_space(c) || c == '\f' || c == '\v'; };
  const char* p = td.type_name;
  if (!p) return false;
  bool primitive_signed = false;
  bool plain_char = false;
  bool explicit_signed = false;
  bool signed_alias = false;
  bool accepts_signed_prefix = false;
  uint32_t tokens = 0u;
  while (*p != '\0') {
    if (type_space(*p)) { ++p; continue; }
    const char* begin = p++;
    while (*p != '\0' && !type_space(*p)) ++p;
    const auto eq = [&](const char* keyword) {
      const char* t = begin;
      for (; t != p && *keyword; ++t, ++keyword) {
        char c = *t;
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + ('a' - 'A'));
        if (c != *keyword) return false;
      }
      return t == p && *keyword == '\0';
    };

    if (eq("const") || eq("volatile") || eq("restrict") ||
        eq("__restrict") || eq("__restrict__")) continue;
    ++tokens;
    if (eq("signed")) {
      explicit_signed = true;
      primitive_signed = true;
    } else if (eq("int") || eq("short") || eq("long")) {
      primitive_signed = true;
    } else if (eq("char")) {
      plain_char = true;
    } else if (eq("__int8") || eq("__int16") || eq("__int32") || eq("__int64") || eq("__int128")) {
      // #10174: signed __int128 is a signed builtin even without is_signed.
      // Do not extend that grammar to typedefs (test_arm64_abi_classifier_native).
      signed_alias = true;
      accepts_signed_prefix = true;
    } else if (eq("__int128_t") || eq("int8_t") || eq("int16_t") ||
               eq("int32_t") || eq("int64_t") || eq("int128_t") || eq("intptr_t") ||
               eq("int_least8_t") || eq("int_least16_t") || eq("int_least32_t") || eq("int_least64_t") ||
               eq("int_fast8_t") || eq("int_fast16_t") || eq("int_fast32_t") || eq("int_fast64_t") ||
               eq("intmax_t") || eq("ssize_t") || eq("ptrdiff_t")) {
      signed_alias = true;
    } else {
      return false;  // unsigned, pointers, aggregates, FP, or an unknown name
    }
  }
  if (signed_alias) return tokens == 1u || (accepts_signed_prefix && explicit_signed && tokens == 2u);
  return primitive_signed && (!plain_char || (explicit_signed && tokens == 2u));
}

bool flatten_homogeneous_aggregate(
    const MemberDesc* members,
    uint32_t member_count,
    uint32_t total_bytes,
    MemberDesc* out_leaves,
    uint32_t max_leaves,
    uint32_t* out_leaf_count,
    bool* out_is_hfa,
    bool* out_is_hva,
    uint32_t* out_elem_bits,
    uint32_t* out_elem_bytes,
    bool long_double_64) {
  if (out_leaf_count) *out_leaf_count = 0u;
  if (out_is_hfa) *out_is_hfa = false;
  if (out_is_hva) *out_is_hva = false;
  if (out_elem_bits) *out_elem_bits = 0u;
  if (out_elem_bytes) *out_elem_bytes = 0u;
  if (!members || member_count == 0u || !out_leaves || max_leaves == 0u) return false;

  if (!validate_member_extents(members, member_count, total_bytes, 0u, true)) return false;
  const uint32_t limit = max_leaves < 4u ? max_leaves : 4u;
  uint32_t count = 0u;
  if (!flatten_recursive(members, member_count, 0u, 0u, out_leaves, limit, &count, long_double_64)) {
    return false;
  }
  if (count < 1u || count > 4u) return false;

  const uint32_t elem_bits = out_leaves[0].bits;
  const uint32_t elem_bytes = out_leaves[0].bytes;
  if (elem_bits == 0u || elem_bytes == 0u || static_cast<uint64_t>(elem_bytes) * 8u != elem_bits) return false;

  // #9993 nested HFA/HVA distinction: a leaf proves an FP lane via
  // is_fp_leaf_type and a vector lane via is_vec_leaf_type, except that
  // an unnamed 64/128-bit leaf (no type spelling; shape proven by the
  // canonical layout) proves either lane and the parent's HFA/HVA claim
  // resolves it, mirroring JS. An explicit_non_vector contradiction
  // (kind:'enum'/'integer', an enum or known scalar type, e.g. a
  // float32x4_t leaf tagged kind:'enum' or a uint64_t leaf at 128 bits
  // under hva:true -- exact baseline native: hva-unproven, candidate
  // leaf-count flattening wrongly allocated v0,v1) defeats the vector
  // lane even when the spelling matches; kind:'vector'/'hva' evidence
  // is explicit_non_fp but never explicit_non_vector, so it stays
  // valid. This flatten path is nested-only; flat legacy acceptance in
  // validate_canonical_layout's direct loop is unchanged.
  bool all_fp = true;
  bool all_vec = true;
  for (uint32_t i = 0u; i < count; ++i) {
    const MemberDesc& leaf = out_leaves[i];
    if (!is_fp_leaf_type(leaf, long_double_64)) all_fp = false;
    bool vec_ok = is_vec_leaf_type(leaf);
    if (!vec_ok && leaf.type_name == nullptr &&
        (leaf.bits == 64u || leaf.bits == 128u) && static_cast<uint64_t>(leaf.bytes) * 8u == leaf.bits) {
      vec_ok = true;
    }
    if (leaf.explicit_non_vector) vec_ok = false;
    if (!vec_ok) all_vec = false;
    if (leaf.bits != elem_bits || leaf.bytes != elem_bytes) return false;
    if (leaf.byte_offset != i * elem_bytes) return false;
  }
  if (!all_fp && !all_vec) return false;
  if (total_bytes > 0u && total_bytes != count * elem_bytes) return false;

  if (out_leaf_count) *out_leaf_count = count;
  if (out_is_hfa) *out_is_hfa = all_fp;
  if (out_is_hva) *out_is_hva = all_vec;
  if (out_elem_bits) *out_elem_bits = elem_bits;
  if (out_elem_bytes) *out_elem_bytes = elem_bytes;
  return true;
}

void classify_arguments(
    Arm64AbiVariant variant,
    const CallPrototype& proto,
    ClassifiedCallArgs& out) {
  switch (variant) {
    case Arm64AbiVariant::AAPCS64:
      classify_aapcs64_arguments(proto, out);
      break;
    case Arm64AbiVariant::DARWIN_ARM64:
      classify_darwin_arguments(proto, out);
      break;
    case Arm64AbiVariant::DARWIN_SWIFT_ARM64:
      classify_darwin_swift_arguments(proto, out);
      break;
  }
}

void classify_call_return(
    Arm64AbiVariant variant,
    const CallPrototype& proto,
    ClassifiedReturn& out) {
  switch (variant) {
    case Arm64AbiVariant::AAPCS64:
      classify_aapcs64_return_impl(proto.ret, proto.has_return, out);
      break;
    case Arm64AbiVariant::DARWIN_ARM64:
      classify_darwin_return_impl(proto.ret, proto.has_return, out);
      break;
    case Arm64AbiVariant::DARWIN_SWIFT_ARM64:
      classify_darwin_swift_return_impl(proto, out);
      break;
  }
}

void classify_function_return(
    Arm64AbiVariant variant,
    const CallPrototype& proto,
    ClassifiedReturn& out,
    bool has_selected_prototype) {
  if (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
    classify_darwin_swift_return_impl(proto, out, has_selected_prototype);
    return;
  }
  classify_call_return(variant, proto, out);
}

const char* abi_class_name(AbiClass cls) {
  switch (cls) {
    case AbiClass::NONE: return "none";
    case AbiClass::VOID: return "void";
    case AbiClass::INTEGER: return "integer";
    case AbiClass::WIDE_INTEGER: return "wide-integer";
    case AbiClass::POINTER: return "pointer";
    case AbiClass::FP: return "fp";
    case AbiClass::VECTOR: return "vector";
    case AbiClass::HFA: return "hfa";
    case AbiClass::HVA: return "hva";
    case AbiClass::AGGREGATE: return "aggregate";
    case AbiClass::INTEGER_AGGREGATE: return "integer-aggregate";
    case AbiClass::AGGREGATE_INDIRECT_COPY: return "aggregate-indirect-copy";
    case AbiClass::INDIRECT_RESULT: return "indirect-result";
    case AbiClass::VARIADIC_UNKNOWN_GP: return "variadic-unknown-gp";
    case AbiClass::VARIADIC_UNKNOWN_FP_VECTOR: return "variadic-unknown-fp-vector";
    case AbiClass::UNKNOWN_GP: return "unknown-gp";
    case AbiClass::UNKNOWN_FP_VECTOR: return "unknown-fp-vector";
    case AbiClass::HFA_UNPROVEN: return "hfa-unproven";
    case AbiClass::HVA_UNPROVEN: return "hva-unproven";
    case AbiClass::AGGREGATE_UNPROVEN: return "aggregate-unproven";
    case AbiClass::AGGREGATE_METADATA_UNPROVEN: return "aggregate-metadata-unproven";
    case AbiClass::AGGREGATE_ALIGNMENT_UNPROVEN: return "aggregate-alignment-unproven";
    case AbiClass::AGGREGATE_PADDING_REGISTER_LAYOUT_UNPROVEN: return "aggregate-padding-register-layout-unproven";
    case AbiClass::ARGUMENT_LAYOUT_UNPROVEN: return "argument-layout-unproven";
    case AbiClass::SCALAR_LAYOUT_UNPROVEN: return "scalar-layout-unproven";
    case AbiClass::DARWIN_LONG_DOUBLE_WIDTH_CONFLICT: return "darwin-long-double-width-conflict";
    case AbiClass::SVE_SCALABLE_VECTOR: return "sve-scalable-vector";
    case AbiClass::SVE_PREDICATE: return "sve-predicate";
    case AbiClass::SWIFT_SELF: return "swift-self";
    case AbiClass::SWIFT_ERROR: return "swift-error";
    case AbiClass::SWIFT_ASYNC: return "swift-async";
    case AbiClass::SWIFT_DIRECT_AGGREGATE_RETURN: return "swift-direct-aggregate-return";
  }
  return "unknown";
}

const char* arg_location_name(ArgLocation loc) {
  switch (loc) {
    case ArgLocation::REGISTER: return "register";
    case ArgLocation::REGISTERS: return "registers";
    case ArgLocation::STACK: return "stack";
    case ArgLocation::UNKNOWN: return "unknown";
    case ArgLocation::UNSUPPORTED: return "unsupported";
  }
  return "unknown";
}

}  // namespace abi
}  // namespace hex
