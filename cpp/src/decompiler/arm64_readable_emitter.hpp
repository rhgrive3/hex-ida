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

// Freestanding, zero-heap, O(N) readable-view C post-emitter.
// Intended to run inside WASM when HEX_DECOMP_FLAG_READABLE is enabled
// (keeping the recompilable view 100% strict C11).
//
// Safety guarantees:
//  - Strictly O(N) with fixed stack storage (zero heap allocations, no STL/libc).
//  - Overflow-safe bounds checks on dst_cap; always NUL-terminates when dst_cap > 0.
//  - On output buffer overflow, safely falls back to copying the original input
//    verbatim if it fits in dst_cap (returning HEX_OK), or returns HEX_ERR_OOM
//    with *out_len = 0 and dst[0] = '\0' if even the original input cannot fit.
//  - Preserves function signatures, block structure, string/char literals,
//    single-line and multi-line comments, and all referenced `loc_N:` / `goto`
//    control-flow labels.
//
// Transformations:
//  1. Strips compile-only boilerplate (#if defined(__GNUC__) no-strict-aliasing
//     blocks, #ifndef __HEX_UNUSED / __HEX_ANY_ARGS / __HEX_FP_BITCAST_HELPERS
//     blocks, typedef __UINT*/__INT* preambles, and /* hex: ... */ comments).
//  2. Removes unreferenced standalone labels (`loc_N:` not targeted by any
//     `goto` in the translation unit, while keeping every referenced label and
//     all `case`/`default` labels intact).
//  3. Applies linear, regex-free IDA-style readability rewrites outside string
//     literals, comments, and function signatures:
//       - Tracks declared local/parameter scalar types (8/16/32/64-bit signed &
//         unsigned, 64-entry fixed table) and elides redundant same-type casts:
//         `(T)v`, `(T)(v)`, `(T)(uintptr_t)v`, same-type RHS assignment casts
//         `v = (T)(expr);`, redundant integer casts on small non-negative literals,
//         and `(const char *)"..."` -> `"..."`
//       - Strips `(uintptr_t)` casts everywhere
//       - Collapses `(uint64)(void *)`, `(void *)`, `(const void *)`, `(size_t)`,
//         `(off_t)` casts in call arguments
//       - Cleans sign-bit idioms: `(((uint32)x >> 31) & 1) != 0` -> `x < 0`
//         (and `== 0` -> `x >= 0`)
//       - Cleans `0ULL` -> `0`, `1ULL` -> `1`, and `0xFFFFFFFF` / `~0ULL` -> `-1`,
//         `0xFFFFFFFE` -> `-2` in return statements, comparisons, and ternary arms
//       - Simplifies `if (v != 0)` -> `if (v)` and `if (v == 0)` -> `if (!v)`
//       - Strips redundant trailing register/stack-slot comments (`// x0`, `// [sp+0x...]`)
HexStatus polish_readable_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len);

// Alias for callers referencing the readable-view formatter by its Wave 3 name.
inline HexStatus format_readable_c_view(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  return polish_readable_c(src, src_len, dst, dst_cap, out_len);
}

}  // namespace decompiler
}  // namespace hex

#endif  // HEX_DECOMPILER_ARM64_READABLE_EMITTER_HPP
