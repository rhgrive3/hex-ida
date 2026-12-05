#ifndef HEX_DECOMPILER_USER_CONTEXT_APPLY_HPP
#define HEX_DECOMPILER_USER_CONTEXT_APPLY_HPP

#include <stdint.h>

#include "c_emitter.hpp"
#include "user_context.hpp"

namespace hex {
namespace decompiler {

// Single shared 256 KiB BSS output buffer used by both ARM64 and x86_64
// single-threaded WASM decompilation calls.
static constexpr uint32_t kUserContextOutBufCap = 262144u;
char* user_context_shared_out_buf();

// Fast O(1) check: returns true iff any user override or mode flag is active.
inline bool user_context_is_active(const UserDecompileContext& ctx) {
  return ctx.func_name_len > 0u ||
         ctx.ret_type_len > 0u ||
         ctx.objc_c_syntax ||
         ctx.beginner_mode ||
         ctx.cxx_this_class_len > 0u ||
         ctx.name_count > 0u ||
         ctx.var_rename_count > 0u ||
         ctx.var_type_count > 0u ||
         ctx.struct_field_count > 0u ||
         ctx.var_struct_count > 0u ||
         ctx.comment_count > 0u ||
         ctx.call_proto_count > 0u;
}

// Freestanding, zero-heap, single-pass O(N) C++20 user-context application over
// decompiled C text. Preserves exact 1:1 line count so linemap/sourceMap remain
// aligned. Returns HEX_OK on success or HEX_ERR_OOM on output buffer overflow.
HexStatus apply_user_context_to_text(
    const UserDecompileContext& ctx,
    const char* in_text,
    uint32_t in_len,
    const HexLineMapEntry* linemap,
    uint32_t linemap_count,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

}  // namespace decompiler
}  // namespace hex

#endif  // HEX_DECOMPILER_USER_CONTEXT_APPLY_HPP
