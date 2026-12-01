#ifndef HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP
#define HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP

#include <stdint.h>

namespace hex {
namespace decompiler {

// Freestanding, zero-heap, linear O(N) C++20 buffer-to-buffer pass that:
//   Pass A — Rewrites raw pointer dereferences and scaled byte-offset indexing
//     into idiomatic C dereference and array-subscript expressions:
//       - *(T *)p, *(T *)(uintptr_t)p              -> *p
//       - *(T *)((uintptr_t)p + C) / ((char *)p+C) -> p[C / sizeof(T)]
//       - *(T *)(p + K) (already-typed T *p)       -> p[K] (never double-scaled)
//       - Typed arrays `T arr[N]`: *(T *)((uintptr_t)&arr + C) -> arr[C/sizeof(T)]
//   Pass B — Eliminates C11-provably redundant casts in-place (zero extra heap
//     or buffer):
//       - Duplicate identical casts: (T)(T)expr -> (T)expr
//       - Identity casts on declared vars/params: (T)v -> v (exact width & sign)
//       - Context-safe integer literal casts (assign/init/return/shift-rhs/
//         index/same-type compare & add/sub; never shift-lhs or varargs)
//       - Redundant outer casts on `return (R)expr;` and `v = (T)expr;` / `T v = (T)expr;`
//       - Redundant `(uintptr_t)` on 64-bit ints and null-pointer comparisons
//
// Strict C11 safety contract (`readable_mode == false`, recompilable mode):
//   - Only applies 100% semantics-preserving rewrites with exact width,
//     signedness, and float/int match, never writing through `const T *`, never
//     double-scaling pointer arithmetic, and never retyping `uint64` variables.
//
// Readable mode (`readable_mode == true`):
//   - Also rewrites scaled variable-index byte offsets (including casted
//     indices `(int32_t)idx`, `(int64_t)idx`, `(uint64_t)idx` across 1/2/4/8/16
//     byte widths), promotes uniform-deref `uint64` params/locals (including
//     `malloc`/`calloc`/`realloc` locals with null checks or `free`), and
//     simplifies redundant `free((void *)(uintptr_t)v)` -> `free(v)`.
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
