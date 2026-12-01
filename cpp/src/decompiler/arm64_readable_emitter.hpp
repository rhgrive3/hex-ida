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

// Freestanding, zero-heap, O(N) C11-safe readable C post-emitter.
// Safe for both HEX_DECOMP_FLAG_READABLE and default recompilable output
// (preserves strict C11 compilability and differential semantic equivalence).
//
// Safety guarantees:
//  - Strictly O(N) with bounded static/stack storage (zero heap allocations,
//    no STL/libc, no implicit memset).
//  - Overflow-safe bounds checks on dst_cap; always NUL-terminates when dst_cap > 0.
//  - On output buffer overflow, safely falls back to copying the original input
//    verbatim if it fits in dst_cap (returning HEX_OK), or returns HEX_ERR_OOM
//    with *out_len = 0 and dst[0] = '\0' if even the original input cannot fit.
//  - Preserves compile preambles (typedefs, #if/#ifndef guards), function
//    signatures, block structure, string/char literals, single-line and
//    multi-line comments, and all referenced control-flow labels.
//
// Transformations:
//  1. Structured control-flow recovery (C11-safe goto reduction):
//       - Backward jump `loc_X: <body> if (cond) goto loc_X;` -> `do { <body> } while (cond);`
//       - Single-use diamond `if (cond) goto L_else; <then> goto L_end; L_else: <else> L_end:`
//         -> `if (cond) { <else> } else { <then> }`
//       - Single-use forward jump `if (cond) goto L_end; <then> L_end:`
//         -> `if (!cond) { <then> }`
//       - Removes unreferenced standalone labels (`loc_X:`) while keeping every
//         referenced label and all `case`/`default` labels intact.
//  2. Safe local register-leak variable renaming:
//       - Renames function-local register-named declarations (`x0..x30`,
//         `w0..w30`, `q0..q31`, `v0..v31`, `sp`, `lr`, `fp`, etc.) to collision-free
//         non-register names (`var1`, `var2`, ..., `stack_ptr`) strictly inside
//         the function body (never touching strings, comments, hex literals,
//         member accesses, function calls, or signatures).
//  3. C11-safe cast reduction, dead-store/self-assignment cleanup, and idioms:
//       - Removes self-assignments (`v = v;`) and immediately-overwritten pure
//         dead assignments, plus redundant consecutive blank lines.
//       - Tracks declared scalar types (8/16/32/64-bit signed & unsigned) and
//         elides redundant same-type casts, same-type assignment RHS casts,
//         safe small-literal casts, `(const char *)"..."`, and C11-safe
//         `(uintptr_t)` casts.
//       - Cleans signed sign-bit idioms, `0ULL`/`1ULL`, type-safe `-1`/`-2`
//         literals, `if (v != 0)`/`if (v == 0)`, and redundant `// x0` comments.
HexStatus polish_readable_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len);

// 5-argument alias returning HexStatus.
inline HexStatus format_readable_c_view(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  return polish_readable_c(src, src_len, dst, dst_cap, out_len);
}

// 4-argument compatibility overload returning written byte length (0 on error).
inline size_t format_readable_c_view(
    const char* src,
    size_t src_len,
    char* dst,
    size_t dst_cap) {
  if (!dst || dst_cap == 0u) return 0u;
  if (src_len > 0xFFFFFFFFu || dst_cap > 0xFFFFFFFFu) {
    dst[0] = '\0';
    return 0u;
  }
  uint32_t out_len = 0u;
  if (polish_readable_c(
          src,
          static_cast<uint32_t>(src_len),
          dst,
          static_cast<uint32_t>(dst_cap),
          &out_len) != HEX_OK) {
    return 0u;
  }
  return static_cast<size_t>(out_len);
}

}  // namespace decompiler
}  // namespace hex

#endif  // HEX_DECOMPILER_ARM64_READABLE_EMITTER_HPP
