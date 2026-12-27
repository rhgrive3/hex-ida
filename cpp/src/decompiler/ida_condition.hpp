#pragma once
#include <stdint.h>

namespace hex_struct {
template<class Text> inline bool has_single_eq(Text s) {
  // (?<![=!<>])=(?!=)
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] != '=') continue;
    bool prev_shift_assign = (i >= 2u && (s.p[i - 1u] == '<' || s.p[i - 1u] == '>') &&
                              s.p[i - 2u] == s.p[i - 1u]);
    bool prev_cmp = !prev_shift_assign &&
                    (i > 0u && (s.p[i - 1u] == '=' || s.p[i - 1u] == '!' ||
                                s.p[i - 1u] == '<' || s.p[i - 1u] == '>'));
    bool next_eq = (i + 1u < s.n && s.p[i + 1u] == '=');
    if (!prev_cmp && !next_eq) return true;
  }
  return false;
}

// OUT-002 / OUT-R2 / OUT-R3 (test_ida_output_native): these operators
// bind below both && and ||. Preserve their grouping in every condition
// merger. Nested occurrences may add harmless redundant parentheses.
template<class Text> inline bool needs_logical_group(Text s) {
  for (uint32_t i = 0; i < s.n; ++i) {
    if (s.p[i] == '?' || s.p[i] == ',') return true;
  }
  return has_single_eq(s);
}
} // namespace hex_struct
