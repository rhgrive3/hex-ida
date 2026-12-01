#ifndef HEX_DECOMPILER_ARM64_READABLE_EMITTER_HPP
#define HEX_DECOMPILER_ARM64_READABLE_EMITTER_HPP

#include <stddef.h>
#include <stdint.h>

#include "hex_abi.hpp"

#ifndef HEX_DECOMP_FLAG_READABLE
#define HEX_DECOMP_FLAG_READABLE (1u << 5)
#endif

namespace hex {
namespace decompiler {

// Freestanding, zero-heap, single-pass O(N) readable-view C post-emitter.
// Intended to run inside WASM when HEX_DECOMP_FLAG_READABLE is enabled
// (keeping the recompilable view 100% strict C11).
//
// Transformations:
//  1. Strips compile-only boilerplate (#if defined(__GNUC__) no-strict-aliasing
//     blocks, #ifndef __HEX_UNUSED / __HEX_ANY_ARGS / __HEX_FP_BITCAST_HELPERS
//     blocks, typedef __UINT*/__INT* preambles, and /* hex: ... */ comments).
//  2. Applies linear, regex-free IDA-style readability rewrites outside string
//     literals and comments:
//       - Tracks declared local/parameter scalar types (fixed 64-entry table,
//         zero heap allocs) and elides redundant same-type casts:
//         (uint32_t)/(uint32) on u32, (int32_t)/(int) on s32,
//         (uint64_t)/(uint64) on u64, (int64_t)/(__int64) on s64,
//         and (const char *)"..." -> "..."
//       - Strips (uintptr_t) casts everywhere
//       - Collapses (uint64)(void *), (void *), (const void *), (size_t),
//         (off_t) casts in call arguments
//       - Cleans sign-bit idioms: (((uint32)x >> 31) & 1) != 0 -> x < 0
//         (and == 0 -> x >= 0)
//       - Cleans 0ULL -> 0, 1ULL -> 1, and 0xFFFFFFFF / ~0ULL -> -1,
//         0xFFFFFFFE -> -2 in return statements, comparisons, and ternary arms
//       - Simplifies if (v != 0) -> if (v) and if (v == 0) -> if (!v)
//       - Strips redundant trailing register/stack-slot comments (// x0, // [sp+0x...])
//
// Writes a trailing NUL byte when dst_cap > *out_len (not counted in *out_len).
// Returns HEX_OK on success, HEX_ERR_INVALID_ARG on invalid pointers, or
// HEX_ERR_OOM if dst_cap is insufficient.
HexStatus polish_readable_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len);

}  // namespace decompiler
}  // namespace hex

#endif  // HEX_DECOMPILER_ARM64_READABLE_EMITTER_HPP
