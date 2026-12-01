#ifndef HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP
#define HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP

#include <stdint.h>

namespace hex {
namespace decompiler {

// Freestanding, zero-heap, linear O(N) C++20 buffer-to-buffer pass that rewrites
// raw pointer dereferences and scaled byte-offset indexing into idiomatic C
// dereference and array-subscript expressions.
//
// Strict C11 safety contract (`readable_mode == false`, recompilable mode):
//   - Only applies 100% semantics-preserving rewrites on already-typed `T *p`
//     or `T arr[N]` with exact element width, signedness, and float/int match,
//     never writing through `const T *`, never double-scaling C pointer
//     arithmetic (`*(T *)(p + K)` -> `p[K]`, while byte-casted
//     `*(T *)((uintptr_t)p + C)` / `*(T *)((char *)p + C)` divides `C` by
//     `sizeof(T)`), and never retyping `uint64` variables or stripping
//     narrowing integer casts.
//
// Readable mode (`readable_mode == true`):
//   - Also rewrites scaled variable-index byte offsets (including casted
//     indices `(int32_t)idx`, `(int64_t)idx`, `(uint64_t)idx` across 1/2/4/8/16
//     byte widths), promotes uniform-deref `uint64` params/locals (including
//     `malloc`/`calloc`/`realloc` locals with null checks or `free`), and
//     simplifies redundant pointer casts (`free((void *)(uintptr_t)v)` -> `free(v)`).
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
