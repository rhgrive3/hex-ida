#include "byte_search.hpp"

namespace {

static inline uint8_t fold_ascii_byte(uint8_t byte) {
  return (byte >= 65u && byte <= 90u) ? static_cast<uint8_t>(byte + 32u) : byte;
}

static inline uint32_t read_word(const uint8_t* p) {
  return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
}

static uint32_t immediate_match(const uint8_t* p, uint32_t left, uint32_t w,
                                uint32_t narrow, uint64_t wide, uint32_t flags) {
  const bool dbl = (w & 0x00400000u) != 0;
  if ((w & 0xffa01fe0u) == 0x1e201000u && (flags & (dbl ? HEX_NUM_D : HEX_NUM_S))) {
    const uint64_t imm = (w >> 13) & 255u;
    const uint64_t exponent = (imm & 64u) ? (dbl ? 1020u : 124u) : (dbl ? 1024u : 128u);
    const uint64_t bits = ((imm >> 7) << (dbl ? 63 : 31)) |
        (exponent << (dbl ? 52 : 23)) | ((imm & 63u) << (dbl ? 48 : 19));
    return bits == (dbl ? wide : narrow) ? 6 : 0;
  }
  // REG-NUMERIC-SEARCH (test_byte_search_native.cpp): 5292cfe3 72a01303
  // builds 9999999. Changing the second Rd to w4 or the width to X must
  // never join two different operands. Exclude WZR/XZR and reserved W shifts.
  const bool x = w >> 31;
  if ((w & 0x3f800000u) != 0x12800000u || (w & 31) == 31 ||
      !(flags & (x ? HEX_NUM_X : HEX_NUM_W)) || (!x && (w & 0x00400000u))) return 0;
  uint64_t value = uint64_t((w >> 5) & 0xffffu) << (((w >> 21) & 3) * 16);
  if (!(w & 0x40000000u)) value = ~value;
  uint32_t count = 1;
  while (count < 4 && left >= (count + 1) * 4) {
    const uint32_t k = read_word(p + count * 4);
    if ((k & 0xff80001fu) != (0x72800000u | (w & 0x8000001fu)) || (!x && (k & 0x00400000u))) break;
    const uint32_t shift = ((k >> 21) & 3) * 16;
    value = (value & ~(0xffffULL << shift)) | (uint64_t((k >> 5) & 0xffffu) << shift);
    ++count;
  }
  return (x ? value == wide : uint32_t(value) == narrow) ? count + 1 : 0;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_number_search")
int32_t hex_number_search(const uint8_t* bytes, uint32_t size, uint32_t starts,
                          uint32_t address_mod4, uint32_t narrow, uint64_t wide,
                          uint32_t flags, uint32_t* hits, uint32_t capacity) {
  if (!bytes || !hits || size > 262144 || starts > size || address_mod4 > 3 ||
      !flags || flags > 63 || !capacity || capacity > 4096) return -1;
  uint32_t count = 0;
  for (uint32_t i = 0; i < starts && i + 4 <= size && count < capacity; ++i) {
    const uint32_t w = read_word(bytes + i);
    uint32_t tag = 0;
    if ((flags & ~3u) && !((i + address_mod4) & 3)) {
      tag = immediate_match(bytes + i, size - i, w, narrow, wide, flags);
    }
    if (!tag) {
      if ((flags & HEX_NUM_RAW64) && w == uint32_t(wide) && i + 8 <= size &&
          read_word(bytes + i + 4) == uint32_t(wide >> 32)) tag = 1;
      else if (!(flags & HEX_NUM_RAW32) || w != narrow) continue;
    }
    hits[count++] = (i << 3) | tag;
  }
  return static_cast<int32_t>(count);
}

HEX_WASM_EXPORT("hex_byte_search_find")
HexStatus hex_byte_search_find(
    const uint8_t* haystack,
    uint32_t haystack_len,
    uint32_t from_offset,
    const uint8_t* pattern,
    const uint8_t* masks,
    uint32_t pattern_len,
    uint32_t flags,
    uint32_t* out_match_offset) {
  if (out_match_offset == nullptr) return HEX_ERR_INVALID_ARG;
  if (pattern == nullptr) return HEX_ERR_INVALID_ARG;
  if (pattern_len == 0u || pattern_len > HEX_BYTE_SEARCH_MAX_PATTERN) {
    return HEX_ERR_INVALID_ARG;
  }
  if (haystack_len > 0u && haystack == nullptr) return HEX_ERR_INVALID_ARG;

  const bool fold_ascii = (flags & HEX_BYTE_SEARCH_FLAG_FOLD_ASCII) != 0u;
  const bool use_mask = !fold_ascii && ((flags & HEX_BYTE_SEARCH_FLAG_HAS_MASK) != 0u);
  if (use_mask && masks == nullptr) return HEX_ERR_INVALID_ARG;

  if (from_offset > haystack_len || (haystack_len - from_offset) < pattern_len) {
    *out_match_offset = HEX_BYTE_SEARCH_NOT_FOUND;
    return HEX_OK;
  }

  if (use_mask) {
    bool all_zero_mask = true;
    for (uint32_t i = 0u; i < pattern_len; ++i) {
      if (masks[i] != 0u) {
        all_zero_mask = false;
        break;
      }
    }
    if (all_zero_mask) {
      bool all_zero_pattern = true;
      for (uint32_t i = 0u; i < pattern_len; ++i) {
        if (pattern[i] != 0u) {
          all_zero_pattern = false;
          break;
        }
      }
      *out_match_offset = all_zero_pattern ? from_offset : HEX_BYTE_SEARCH_NOT_FOUND;
      return HEX_OK;
    }
  }

  // Stack-allocated Horspool skip table (no static BSS buffer).
  uint32_t skip[256];
  for (uint32_t b = 0u; b < 256u; ++b) {
    skip[b] = pattern_len;
  }

  const uint32_t last = pattern_len - 1u;
  for (uint32_t index = 0u; index < last; ++index) {
    const uint32_t distance = last - index;
    if (fold_ascii) {
      skip[fold_ascii_byte(pattern[index])] = distance;
    } else if (!use_mask || masks[index] == 255u) {
      skip[pattern[index]] = distance;
    } else {
      const uint8_t m = masks[index];
      const uint8_t p = pattern[index];
      for (uint32_t byte = 0u; byte < 256u; ++byte) {
        if (static_cast<uint8_t>(byte & m) == p) {
          skip[byte] = distance;
        }
      }
    }
  }

  const uint64_t end = static_cast<uint64_t>(haystack_len - pattern_len);
  uint64_t at = static_cast<uint64_t>(from_offset);

  if (fold_ascii) {
    while (at <= end) {
      const uint8_t tail = fold_ascii_byte(haystack[at + last]);
      bool matched = true;
      for (uint32_t rev = pattern_len; rev > 0u; --rev) {
        const uint32_t index = rev - 1u;
        if (fold_ascii_byte(haystack[at + index]) != fold_ascii_byte(pattern[index])) {
          matched = false;
          break;
        }
      }
      if (matched) {
        *out_match_offset = static_cast<uint32_t>(at);
        return HEX_OK;
      }
      at += static_cast<uint64_t>(skip[tail]);
    }
  } else if (use_mask) {
    while (at <= end) {
      const uint8_t tail = haystack[at + last];
      bool matched = true;
      for (uint32_t rev = pattern_len; rev > 0u; --rev) {
        const uint32_t index = rev - 1u;
        if (static_cast<uint8_t>(haystack[at + index] & masks[index]) != pattern[index]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        *out_match_offset = static_cast<uint32_t>(at);
        return HEX_OK;
      }
      at += static_cast<uint64_t>(skip[tail]);
    }
  } else {
    while (at <= end) {
      const uint8_t tail = haystack[at + last];
      bool matched = true;
      for (uint32_t rev = pattern_len; rev > 0u; --rev) {
        const uint32_t index = rev - 1u;
        if (haystack[at + index] != pattern[index]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        *out_match_offset = static_cast<uint32_t>(at);
        return HEX_OK;
      }
      at += static_cast<uint64_t>(skip[tail]);
    }
  }

  *out_match_offset = HEX_BYTE_SEARCH_NOT_FOUND;
  return HEX_OK;
}

}  // extern "C"
