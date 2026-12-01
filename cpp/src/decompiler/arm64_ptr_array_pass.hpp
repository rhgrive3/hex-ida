#ifndef HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP
#define HEX_DECOMPILER_ARM64_PTR_ARRAY_PASS_HPP

#include <stdint.h>

namespace hex {
namespace decompiler {

// Freestanding, zero-heap, linear O(N) C++20 buffer-to-buffer pass that rewrites
// raw pointer dereferences and scaled byte-offset indexing into idiomatic C
// dereference and array-subscript expressions:
//   - *(T *)p, *(T *)(uintptr_t)p           -> *p
//   - *(T *)(p + C)       (C % sizeof(T)==0) -> p[C / sizeof(T)]
//   - *(T *)(p + idx * S) (S == sizeof(T))   -> p[idx]
//   - *(T *)(p + (idx << k)) (1<<k==sizeof)  -> p[idx]
//
// When `readable_mode` is true, also promotes uniform-width `uint64` parameters
// (e.g. `uint64 a1`) and `uint64` locals (e.g. `uint64 v1` / `uint64 x1`) whose
// only body uses are uniform-width dereferences or null checks to `T *`.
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
