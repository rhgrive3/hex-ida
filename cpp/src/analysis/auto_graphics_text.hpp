#pragma once
#include "hex_abi.hpp"

// PR #10225: the unified engine is freestanding and has no <cstring>.
// Compare only the validated token bytes, including any embedded NULs.
// Exercised by tests/analysis/auto-depth-state-wasm.test.mjs.
namespace hex::graphics {
inline bool equal_bytes(const uint8_t* text, const char* token, size_t count) {
  for (size_t i = 0; i < count; ++i) {
    if (text[i] != static_cast<uint8_t>(token[i])) return false;
  }
  return true;
}
}
