#ifndef HEX_TARGETS_X86_64_DECOMP_HPP
#define HEX_TARGETS_X86_64_DECOMP_HPP

#include "../../include/hex_core/hex_core.hpp"
#include "x86_64_decode.hpp"
#include "../decompiler/c_emitter.hpp"

#ifdef __cplusplus
extern "C" {
#endif

static const uint32_t HEX_X86_ABI_SYSV_AMD64 = 0u;
static const uint32_t HEX_X86_ABI_MICROSOFT_X64 = 1u;

// Emit clean structured C with resolved symbols, strings, jump tables,
// re-entrant local frames, and no __hex_state / __hex_stack / __HEX_ANY_ARGS.
static const uint32_t HEX_X86_EMIT_FLAG_CLEAN_C = (1u << 13u);

// Symbol flags for hex_x86_64_ctx_add_symbol.
static const uint32_t HEX_X86_SYM_FLAG_NONE = 0u;
static const uint32_t HEX_X86_SYM_FLAG_PLT = (1u << 0u);
static const uint32_t HEX_X86_SYM_FLAG_IAT = (1u << 1u);
static const uint32_t HEX_X86_SYM_FLAG_DATA = (1u << 2u);
static const uint32_t HEX_X86_SYM_FLAG_VARIADIC = (1u << 3u);
static const uint32_t HEX_X86_SYM_FLAG_SELF = (1u << 4u);
static const uint32_t HEX_X86_SYM_FLAG_RODATA = (1u << 5u);

HEX_WASM_EXPORT("hex_x86_64_ctx_reset")
void hex_x86_64_ctx_reset(void);

HEX_WASM_EXPORT("hex_x86_64_ctx_add_symbol")
HexStatus hex_x86_64_ctx_add_symbol(
    uint64_t addr,
    const char* name_utf8,
    uint32_t name_len,
    int32_t param_count,
    uint32_t flags);

HEX_WASM_EXPORT("hex_x86_64_ctx_add_data_relocation")
HexStatus hex_x86_64_ctx_add_data_relocation(
    uint64_t addr, const char* name_utf8, uint32_t name_len, int64_t addend);

HEX_WASM_EXPORT("hex_x86_64_ctx_add_string")
HexStatus hex_x86_64_ctx_add_string(
    uint64_t addr,
    const char* str_utf8,
    uint32_t str_len);

HEX_WASM_EXPORT("hex_x86_64_ctx_add_rodata")
HexStatus hex_x86_64_ctx_add_rodata(
    uint64_t addr,
    const uint8_t* data,
    uint32_t len);

HEX_WASM_EXPORT("hex_x86_64_infer_arity")
int32_t hex_x86_64_infer_arity(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint32_t abi_id);

HEX_WASM_EXPORT("hex_engine_decompile_x86_64")
HexStatus hex_engine_decompile_x86_64(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t abi_id,
    uint32_t emit_flags);

HEX_WASM_EXPORT("hex_x86_64_decomp_get_text_ptr")
const char* hex_x86_64_decomp_get_text_ptr(void);

HEX_WASM_EXPORT("hex_x86_64_decomp_get_text_len")
uint32_t hex_x86_64_decomp_get_text_len(void);

HEX_WASM_EXPORT("hex_x86_64_decomp_get_linemap_ptr")
const HexLineMapEntry* hex_x86_64_decomp_get_linemap_ptr(void);

HEX_WASM_EXPORT("hex_x86_64_decomp_get_linemap_count")
uint32_t hex_x86_64_decomp_get_linemap_count(void);

HEX_WASM_EXPORT("hex_x86_64_decomp_was_user_ctx_applied")
uint32_t hex_x86_64_decomp_was_user_ctx_applied(void);

#ifdef __cplusplus
}
#endif

#endif  // HEX_TARGETS_X86_64_DECOMP_HPP
