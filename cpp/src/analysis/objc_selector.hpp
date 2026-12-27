#pragma once
#include <stdint.h>
#include "objc_identifier_data.hpp"

namespace hex::objc {

// Consume one non-ASCII UTF-8 scalar. Reject malformed names before
// inferring a selector stub, since that inference removes x1 from the ABI.
inline bool selector_scalar(const char* s, uint32_t n, uint32_t& p, bool first) noexcept {
  const auto lead = static_cast<unsigned char>(s[p]);
  if (lead < 0xc2 || lead > 0xf4) return false;
  const unsigned count = lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
  if (n - p <= count) return false;
  uint32_t cp = lead & (0x3fu >> count);
  for (unsigned i = 0; i < count; ++i) {
    const auto next = static_cast<unsigned char>(s[++p]);
    if ((next & 0xc0u) != 0x80u) return false;
    cp = (cp << 6) | (next & 0x3fu);
  }
  if ((count == 2 && cp < 0x800) || (count == 3 && cp < 0x10000) ||
      (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) return false;
  uint32_t lo = 0, hi = sizeof(kSelectorClasses) / sizeof(kSelectorClasses[0]);
  while (lo + 1 < hi) {
    const uint32_t mid = (lo + hi) / 2;
    if ((kSelectorClasses[mid] >> 2) <= cp) lo = mid;
    else hi = mid;
  }
  return (kSelectorClasses[lo] & 3u) >= (first ? 2u : 1u);
}

inline bool valid_selector(const char* s, uint32_t slen) noexcept {
  if (!s || !slen) return false;
  for (uint32_t p = 0; p < slen; ++p) {
    const unsigned char ch = static_cast<unsigned char>(s[p]);
    if (ch >= 0x80u) {
      if (!selector_scalar(s, slen, p, p == 0 || s[p - 1u] == ':')) return false;
      continue;
    }
    if (ch == '_' || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) continue;
    if (ch >= '0' && ch <= '9' && p != 0 && s[p - 1u] != ':') continue;
    if (ch == ':' && s[slen - 1u] == ':') continue;
    return false;
  }
  return true;
}

}  // namespace hex::objc
