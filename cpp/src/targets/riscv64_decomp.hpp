#ifndef HEX_TARGETS_RISCV64_DECOMP_HPP
#define HEX_TARGETS_RISCV64_DECOMP_HPP

#include "../../include/hex_core/hex_core.hpp"
#include "riscv64_decode.hpp"
#include "../decompiler/c_emitter.hpp"

#ifdef __cplusplus
extern "C" {
#endif

static const uint32_t HEX_RISCV64_ABI_LP64 = 0u;
static const uint32_t HEX_RISCV64_ABI_LP64D = 1u;

// Minimal fail-closed C++ decompile foundation for straight-line RV64I/M/RVC leaf
// functions ending in `ret` (`jalr x0, ra, 0` / `c.jr ra`).
// Fails closed with HEX_ERR_UNSUPPORTED on unmodeled instructions (loads/stores,
// branches, calls, atomics, CSR/system, FP, Zba/Zbb).
HEX_WASM_EXPORT("hex_engine_decompile_riscv64")
HexStatus hex_engine_decompile_riscv64(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t abi_id);

HEX_WASM_EXPORT("hex_riscv64_decomp_get_text_ptr")
const char* hex_riscv64_decomp_get_text_ptr(void);

HEX_WASM_EXPORT("hex_riscv64_decomp_get_text_len")
uint32_t hex_riscv64_decomp_get_text_len(void);

HEX_WASM_EXPORT("hex_riscv64_decomp_get_linemap_ptr")
const HexLineMapEntry* hex_riscv64_decomp_get_linemap_ptr(void);

HEX_WASM_EXPORT("hex_riscv64_decomp_get_linemap_count")
uint32_t hex_riscv64_decomp_get_linemap_count(void);

#ifdef __cplusplus
}
#endif

#endif  // HEX_TARGETS_RISCV64_DECOMP_HPP
