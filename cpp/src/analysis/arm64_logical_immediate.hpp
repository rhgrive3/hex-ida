#pragma once
#include <stdint.h>

namespace hex::arm64 {
// Exact ARMv8-A DecodeBitMasks for logical immediate instructions (AND/ANDS/ORR/EOR)
inline bool decode_arm64_bitmask_imm(uint32_t n_bit, uint32_t imms, uint32_t immr, bool is64, uint64_t& out_mask) {
  if (!is64 && n_bit != 0u) return false;
  const uint32_t combined = (n_bit << 6) | (~imms & 0x3Fu);
  int32_t len = -1;
  for (int32_t b = 6; b >= 1; --b) {
    if ((combined & (1u << static_cast<uint32_t>(b))) != 0u) {
      len = b;
      break;
    }
  }
  if (len < 1) return false;
  const uint32_t esize = 1u << static_cast<uint32_t>(len);
  const uint32_t levels = esize - 1u;
  const uint32_t s = imms & levels;
  const uint32_t r = immr & levels;
  if (s == levels) return false;  // Reserved all-ones encoding

  uint64_t welem = (s + 1u == 64u) ? ~0ULL : ((1ULL << (s + 1u)) - 1ULL);
  if (r != 0u) {
    const uint64_t emask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);
    welem = ((welem >> r) | (welem << (esize - r))) & emask;
  }
  uint64_t result = 0ULL;
  const uint32_t reg_bits = is64 ? 64u : 32u;
  for (uint32_t pos = 0u; pos < reg_bits; pos += esize) {
    result |= (welem << pos);
  }
  out_mask = result;
  return true;
}
}  // namespace hex::arm64
