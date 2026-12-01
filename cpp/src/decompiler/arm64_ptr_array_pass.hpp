#ifndef HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP
#define HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP

#include <stdint.h>

namespace hex {
namespace decompiler {

// Freestanding, zero-heap, linear O(N) C++20 buffer-to-buffer pass that:
//   Pass A — Rewrites raw pointer dereferences and scaled byte-offset indexing
//     into idiomatic C dereference and array-subscript expressions:
//       - *(T *)p, *(T *)(uintptr_t)p              -> *p (when p is T *)
//       - *(T *)((uint8_t *)p + 0)                 -> *(T *)p (for any ptr p) or *p (when p is T *)
//       - *(T *)((uintptr_t)p + C) / ((char *)p+C) -> p[C / sizeof(T)]
//       - *(T *)(p + K) (already-typed T *p)       -> p[K] (never double-scaled)
//       - Typed arrays `T arr[N]`: *(T *)((uintptr_t)&arr + C) -> arr[C/sizeof(T)]
//   Pass B — Eliminates GCC-14 `-Werror=int-conversion` & C11-provably-safe
//     redundant casts in-place (zero extra heap or buffer):
//       - NEVER strips `(uintptr_t)` or `(intptr_t)` casts (100% GCC-14 safe).
//       - Duplicate identical casts: (T)(T)expr -> (T)expr
//       - Identity casts on declared vars/params/subscripts: (T)v -> v, (T)p[i] -> p[i]
//       - Context-safe integer literal casts (assign/compound-assign/init/return/
//         shift-rhs/index/same-type compare & arithmetic/bitwise; never shift-lhs
//         or varargs)
//       - Redundant outer casts on `return (R)expr;` and `v = (T)expr;` / `T v = (T)expr;`
//         ONLY when `expr` is positively proven non-pointer (zero `-Wint-conversion`).
//
// Returns true iff at least one rewrite was applied and written to `dst`
// (with `*out_len` set to the written byte count, NUL-terminated).
// Returns false if unchanged, invalid arguments, or output buffer overflow.
bool rewrite_typed_pointers_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode);

}  // namespace decompiler
}  // namespace hex

#endif  // HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP
