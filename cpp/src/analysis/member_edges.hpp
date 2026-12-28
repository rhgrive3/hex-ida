#pragma once

#include <stdint.h>

// Shared limits and bit assignments for scan rows packed by member-label-wasm.js.
namespace hex::member {
inline constexpr uint32_t kMaxFunctionWords = 16384;
inline constexpr uint32_t kMaxDisplacement = 0x100000;
inline constexpr uint8_t kForwardsX0 = 0x10, kForwardsX1 = 0x20, kThunk = 0x80;
inline constexpr uint8_t kBadX0 = 0x40; // X0 derived from the original object, displacement cannot be encoded
inline constexpr uint8_t kOutOfRangeSelector = 65; // 0 unknown, 1..64 encode 0..63
inline constexpr uint8_t kMaxScale = 8, kUnsupportedScale = 15; // shift + 1
}
