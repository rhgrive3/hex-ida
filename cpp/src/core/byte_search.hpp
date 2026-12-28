#ifndef HEX_BYTE_SEARCH_HPP
#define HEX_BYTE_SEARCH_HPP

#include "../../include/hex_core/hex_core.hpp"

#ifdef __cplusplus
extern "C" {
#endif

static const uint32_t HEX_BYTE_SEARCH_MAX_PATTERN = 4096u;
static const uint32_t HEX_BYTE_SEARCH_NOT_FOUND = 0xFFFFFFFFu;
static const uint32_t HEX_BYTE_SEARCH_FLAG_FOLD_ASCII = 1u;
static const uint32_t HEX_BYTE_SEARCH_FLAG_HAS_MASK = 2u;

// Numeric search. Raw little-endian matches and aligned ARM64 immediates
// share one result budget. The final 15 bytes can be held for the next block.
enum HexNumberFlags : uint32_t {
  HEX_NUM_RAW32 = 1, HEX_NUM_RAW64 = 2, HEX_NUM_W = 4, HEX_NUM_X = 8,
  HEX_NUM_S = 16, HEX_NUM_D = 32,
};
// Returns count or -1 for invalid arguments. Entries are byte offset << 3
// plus 0/1 (raw32/64), 2..5 (one to four move-wide words), 6 (FMOV).
HEX_WASM_EXPORT("hex_number_search")
int32_t hex_number_search(const uint8_t* bytes, uint32_t size, uint32_t starts,
                          uint32_t address_mod4, uint32_t narrow, uint64_t wide,
                          uint32_t flags, uint32_t* hits, uint32_t capacity);

// flags bitmask:
//   bit 0 (1): fold_ascii (A-Z -> a-z on haystack & pattern; masks ignored)
//   bit 1 (2): has_mask (if set and !fold_ascii, check (haystack[at+i] & masks[i]) == pattern[i])
// Returns HEX_OK and writes match offset (>= from_offset) to *out_match_offset,
// or 0xFFFFFFFFu (UINT32_MAX) when not found.
HEX_WASM_EXPORT("hex_byte_search_find")
HexStatus hex_byte_search_find(
    const uint8_t* haystack,
    uint32_t haystack_len,
    uint32_t from_offset,
    const uint8_t* pattern,
    const uint8_t* masks,
    uint32_t pattern_len,
    uint32_t flags,
    uint32_t* out_match_offset);

#ifdef __cplusplus
}
#endif

#endif
