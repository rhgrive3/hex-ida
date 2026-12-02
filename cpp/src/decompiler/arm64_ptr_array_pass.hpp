#ifndef HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP
#define HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP

#include <stdint.h>

namespace hex {
namespace decompiler {

// Status returned by `rewrite_typed_pointers_c_ex`.
enum class PtrArrayRewriteStatus : uint8_t {
  Unchanged = 0,
  Rewritten = 1,
  Overflow = 2,
  InvalidArg = 3,
};

// Freestanding, zero-heap, linear O(N) C++20 buffer-to-buffer pass.
// Non-reentrant (WASM single-threaded execution only; internal working arrays
// reside in file-scope static BSS to stay well below the 64 KiB WASM stack).
//
//   Pass A — Rewrites raw pointer dereferences and scaled byte-offset indexing
//     into idiomatic C dereference and array-subscript expressions:
//       - *(T *)p, *(T *)(uintptr_t)p              -> *p (when p is T *)
//       - *(T *)((uint8_t *)p + 0)                 -> *(T *)p (for any ptr p) or *p (when p is T *)
//       - *(T *)((uintptr_t)p + C) / ((char *)p+C) -> p[C / sizeof(T)]
//       - *(T *)(p + K) (already-typed T *p)       -> p[K] (never double-scaled)
//       - Typed arrays `T arr[N]`: *(T *)((uintptr_t)&arr + C) -> arr[C/sizeof(T)]
//   Pass B — Eliminates GCC-14 `-Werror=int-conversion` & C11-provably-safe
//     redundant casts:
//       - NEVER strips `(uintptr_t)` or `(intptr_t)` casts (100% GCC-14 safe).
//       - Duplicate identical casts: (T)(T)expr -> (T)expr
//       - Identity casts on declared vars/params/subscripts: (T)v -> v, (T)p[i] -> p[i]
//       - Context-safe integer literal casts (never shift-lhs or varargs)
//       - Redundant outer casts on `return (R)expr;` and `v = (T)expr;` / `T v = (T)expr;`
//         ONLY when `expr` is positively proven non-pointer.
//
// Contract:
//   - Returns `InvalidArg` (setting `*out_len = 0` if `out_len != nullptr`) when
//     `src == nullptr`, `dst == nullptr`, `out_len == nullptr`, `dst_cap == 0`,
//     or `[src, src + src_len)` overlaps `[dst, dst + dst_cap)`.
//   - Returns `Overflow` (`*out_len = 0`) if rewritten output (including NUL)
//     exceeds `dst_cap`.
//   - Returns `Unchanged` (`*out_len = 0`) if no rewrite was applied.
//   - Returns `Rewritten` (`*out_len > 0`, `dst[*out_len] = '\0'`) on success.
PtrArrayRewriteStatus rewrite_typed_pointers_c_ex(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode);

// Compatibility wrapper: returns true iff `rewrite_typed_pointers_c_ex`
// returns `PtrArrayRewriteStatus::Rewritten`.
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
