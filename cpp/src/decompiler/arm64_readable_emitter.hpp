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

namespace detail {
template <typename T, typename U>
struct is_same_type {
  static constexpr bool value = false;
};
template <typename T>
struct is_same_type<T, T> {
  static constexpr bool value = true;
};
}  // namespace detail

// Freestanding, zero-heap, O(N) GCC-14 (-Werror=int-conversion) & C11-safe
// readable C post-emitter executed on all ARM64 decompilation exits.
//
// Safety guarantees:
//  - Strictly O(N) with bounded static/stack storage (zero heap allocations,
//    no STL/libc, no implicit memset).
//  - Overflow-safe bounds checks on dst_cap; always NUL-terminates when dst_cap > 0.
//  - On output buffer overflow, safely falls back to copying the original input
//    verbatim if it fits in dst_cap (returning HEX_OK), or returns HEX_ERR_OOM.
//  - NEVER strips `(uintptr_t)` casts (100% GCC-14 -Werror=int-conversion safe).
//  - Preserves `x0..x7`, `w0..w7`, `d0..d7`, `s0..s7` in functions containing
//    `sub_XXXX()` calls so downstream JS `postprocessWasmGeneralC` patterns
//    (`x0 = sub_XXXX()`, `fopen`/`malloc`/`realloc`/`__stack_chk_fail`) match cleanly.
//
// Transformations:
//  1. Structured control-flow recovery (up to 5 fixpoint passes):
//       - Pattern A (do-while + break): `loc_L: <body> if (cond) goto loc_L;`
//         -> `do { <body> } while (cond);` with loop-exit `goto loc_exit;` -> `break;`
//       - Pattern A2 (bottom-tested while): `goto loc_hdr; loc_body: <body> loc_hdr: if (cond) goto loc_body;`
//         -> `while (cond) { <body> }`
//       - Pattern B (forward if): `if (cond) goto loc_L; <body> loc_L:`
//         -> `if (!cond) { <body> }` (braceless when `<body>` is 1 simple stmt)
//       - Pattern C (if-else): `if (cond) goto L_e; <then> goto L_end; L_e: <else> L_end:`
//         -> `if (cond) { <else> } else { <then> }`
//       - Pattern D (early return): `if (cond) goto L_r;` / `goto L_r;` -> `return expr;`
//       - Switch exit `goto loc_end;` -> `break;` when `loc_end:` follows `switch { ... }`
//       - Removes unreferenced standalone labels (`loc_XXXX:`).
//  2. Single-statement block brace elision (`if`/`else`/`while` single-stmt `{ ... }`).
//  3. Register-leak elimination (`// xN` comment stripping + safe local renaming).
//  4. Line count, void-call, dead duplicate `return`, & C11-safe cast reduction.
HexStatus polish_readable_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len);

// 5-argument uint32_t alias returning HexStatus.
inline HexStatus format_readable_c_view(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  return polish_readable_c(src, src_len, dst, dst_cap, out_len);
}

// 5-argument size_t overload (enabled when size_t != uint32_t).
template <typename SizeT = size_t>
requires (!detail::is_same_type<SizeT, uint32_t>::value)
inline HexStatus format_readable_c_view(
    const char* src,
    SizeT src_len,
    char* dst,
    SizeT dst_cap,
    SizeT* out_len) {
  if (!dst || !out_len) return HEX_ERR_INVALID_ARG;
  if (src_len > 0xFFFFFFFFu || dst_cap > 0xFFFFFFFFu) {
    *out_len = 0u;
    if (dst_cap > 0u) dst[0] = '\0';
    return HEX_ERR_OOM;
  }
  uint32_t u32_out = 0u;
  const HexStatus st = polish_readable_c(
      src,
      static_cast<uint32_t>(src_len),
      dst,
      static_cast<uint32_t>(dst_cap),
      &u32_out);
  *out_len = static_cast<SizeT>(u32_out);
  return st;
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
