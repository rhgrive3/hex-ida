#ifndef HEX_ENGINE_RUNTIME_HPP
#define HEX_ENGINE_RUNTIME_HPP

#include <stddef.h>
#include <stdint.h>

#include "../include/hex_abi.hpp"
#include "../include/hex_core/hex_core.hpp"
#include "binary/image_store.hpp"
#include "cfg/cfg_engine.hpp"
#include "cfg/loop_engine.hpp"
#include "core/identity_engine.hpp"
#include "semantics/resident_ir.hpp"
#include "decompiler/ir_optimizer.hpp"
#include "decompiler/c_emitter.hpp"
#include "targets/arm64_decode.hpp"

#ifdef __cplusplus
extern "C" {
#endif

static const uint32_t HEX_ENGINE_ABI_VERSION = 0x00010000u;
static const uint32_t HEX_ENGINE_IMAGE_ARENA_BYTES = 1024u * 1024u;
static const uint32_t HEX_ENGINE_IR_ARENA_BYTES = 768u * 1024u;
static const uint32_t HEX_ENGINE_SCRATCH_ARENA_BYTES = 8192u * 1024u;
static const uint32_t HEX_ENGINE_CFG_ARENA_BYTES = 512u * 1024u;
static const uint32_t HEX_ENGINE_LOOP_ARENA_BYTES = 512u * 1024u;
static const uint32_t HEX_ENGINE_MAX_DECOMP_WORDS = 32768u;

typedef enum HexDecompTier {
  HEX_DECOMP_TIER_NONE = -1,
  HEX_DECOMP_TIER_T0_RESIDENT_IR = 0,
  HEX_DECOMP_TIER_PASS_SIMPLE = 1,
  HEX_DECOMP_TIER_PASS_MEMORY = 2,
  HEX_DECOMP_TIER_PASS_BRANCH_LOOP = 3,
  HEX_DECOMP_TIER_PASS_FP_ATOMIC = 4,
  HEX_DECOMP_TIER_PASS_CALLS = 5,
  HEX_DECOMP_TIER_PASS_FRAME_BL = 6,
  HEX_DECOMP_TIER_PASS_FRAME_VCALL = 7,
  HEX_DECOMP_TIER_PASS_FRAME_BRANCH_BL = 8,
  HEX_DECOMP_TIER_PASS_FRAME_MULTICALL = 9,
  HEX_DECOMP_TIER_PASS_OBJC = 10,
  HEX_DECOMP_TIER_PASS_UDF_TAIL = 11,
  HEX_DECOMP_TIER_PASS_GLOBAL_THUNK = 12,
  HEX_DECOMP_TIER_PASS_IR_PIPELINE = 13,
  HEX_DECOMP_TIER_PASS_GENERAL = 14,
} HexDecompTier;

typedef struct HexEngineArenaStats {
  uint32_t image_used;
  uint32_t image_cap;
  uint32_t ir_used;
  uint32_t ir_cap;
  uint32_t scratch_used;
  uint32_t scratch_cap;
} HexEngineArenaStats;

HEX_WASM_EXPORT("hex_engine_init")
HexStatus hex_engine_init(void);

HEX_WASM_EXPORT("hex_engine_version")
uint32_t hex_engine_version(void);

HEX_WASM_EXPORT("hex_engine_scratch_alloc")
void* hex_engine_scratch_alloc(uint32_t bytes);

HEX_WASM_EXPORT("hex_engine_scratch_reset")
void hex_engine_scratch_reset(void);

// Supply up to 256 KiB from live shared scratch for external jump tables.
// The default session borrows this span until clear, scratch reset or rebind.
// Invalid input revokes any earlier slice.
HEX_WASM_EXPORT("hex_engine_decompile_set_rodata_slice")
void hex_engine_decompile_set_rodata_slice(uint32_t va_lo, uint32_t va_hi, const uint8_t* ptr, uint32_t len);

HEX_WASM_EXPORT("hex_engine_decompile_clear_rodata_slice")
void hex_engine_decompile_clear_rodata_slice(void);

// Machine code around the decompiled function, used to prove which registers
// and stack arguments its direct callees never read. Map spans from live shared
// scratch; the session borrows them until clear, scratch reset or rebind.
// `missing` returns up to `cap` addresses whose code a proof still needs: map
// a chunk at each and ask again. Leaving code unmapped only leaves gaps unknown.
// The automatic Mach-O display path reuses at most eight 256-byte prefixes.
// Keep iterative missing-code queries off the interactive path.
HEX_WASM_EXPORT("hex_engine_callee_code_map")
HexStatus hex_engine_callee_code_map(uint32_t va_lo, uint32_t va_hi, const uint32_t* words, uint32_t count);

HEX_WASM_EXPORT("hex_engine_callee_code_clear")
void hex_engine_callee_code_clear(void);

HEX_WASM_EXPORT("hex_engine_callee_code_missing")
uint32_t hex_engine_callee_code_missing(
    const uint32_t* words, uint32_t word_count, uint32_t base_lo, uint32_t base_hi, uint64_t* out, uint32_t cap);

// Sets the active ARM64 ABI profile on the process-global default decompile session:
//   0 = AAPCS64 (default), 1 = DARWIN_ARM64, 2 = DARWIN_SWIFT_ARM64.
// Contract:
//   - Single-threaded only (mutates process-global session state; not thread-safe).
//   - Persists across subsequent hex_engine_decompile_arm64 / ir_v2_probe calls until
//     explicitly reset via hex_engine_decompile_set_abi_profile(0), hex_engine_init(),
//     or hex::runtime::bind_external_arenas(). Callers/tests switching away from 0 must
//     reset back to 0 to avoid leaking ABI state across calls.
HEX_WASM_EXPORT("hex_engine_decompile_set_abi_profile")
HexStatus hex_engine_decompile_set_abi_profile(uint32_t target_kind);

HEX_WASM_EXPORT("hex_engine_decompile_get_abi_profile")
uint32_t hex_engine_decompile_get_abi_profile(void);

HEX_WASM_EXPORT("hex_engine_decompile_arm64")
HexStatus hex_engine_decompile_arm64(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags);

// Bounded batch of length-prefixed selector/encoding pairs.
HEX_WASM_EXPORT("hex_engine_objc_class_call_abi")
uint32_t hex_engine_objc_class_call_abi(const uint8_t* bytes, uint32_t size);

// Scratch holds count caller words followed by five stub words.
HEX_WASM_EXPORT("hex_engine_objc_class_call_refs")
uint32_t hex_engine_objc_class_call_refs(uint64_t base, uint64_t target,
    const uint32_t* words, uint32_t count, void* slots);

// Bounded two-pass import evidence for ARM64 display. Six offset/size
// pairs in file order of the request (not necessarily physical file order).
HEX_WASM_EXPORT("hex_engine_macho_display_ranges")
uint32_t hex_engine_macho_display_ranges(const uint32_t* words, uint32_t count, uint64_t base,
    const uint8_t* header, uint32_t file_size, void* ranges);

// Optional selector metadata. Append each batch of 33 offset/size pairs
// (selref pages and up to 32 target slices, then up to 32 names).
HEX_WASM_EXPORT("hex_engine_macho_selector_ranges")
uint32_t hex_engine_macho_selector_ranges(const uint32_t* words, uint32_t count, uint64_t base,
    const uint8_t* header, uint32_t file_size, const uint8_t* payload, uint32_t payload_size,
    void* ranges);

HEX_WASM_EXPORT("hex_engine_decompile_arm64_macho_display")
HexStatus hex_engine_decompile_arm64_macho_display(const uint32_t* words, uint32_t count, uint64_t base,
    const char* name, uint32_t name_len, uint32_t flags, const uint8_t* header, uint32_t file_size,
    const uint8_t* payload, uint32_t payload_size);

// Filter provisional (VA, byte count including NUL) pairs against whole
// records of one symbol or relocation table. Zero length means rejected.
HEX_WASM_EXPORT("hex_engine_elf_display_filter")
HexStatus hex_engine_elf_display_filter(const uint8_t* bytes, uint32_t size, uint32_t kind,
                                        uint64_t* spans, uint32_t count);

// REG-ELF-LOCAL-BSS (wasm-ir-v2-unk-globals). Replace up to 32 VAs
// with proven local zero-fill sizes, or zero for unavailable evidence.
HEX_WASM_EXPORT("hex_engine_elf_local_bss_sizes")
HexStatus hex_engine_elf_local_bss_sizes(const uint8_t* image, uint32_t size,
                                         uint64_t* addresses, uint32_t count);

// Batch for legacy global_ references and line notes. On return each
// input VA is replaced with a packed offset and byte length. Sparse
// results are provisional until every planned filter has completed.
// Optional uses contains one NUL-terminated context per candidate.
HEX_WASM_EXPORT("hex_engine_elf_display_strings")
HexStatus hex_engine_elf_display_strings(
    const uint8_t* image, uint32_t size, uint64_t* addresses, uint32_t count,
    uint64_t file_size, void* windows, const char* uses, uint32_t use_bytes);

// Borrow a small linked image for the interactive AST projection only.
// The span does not persist across decompiles or scratch resets.
HEX_WASM_EXPORT("hex_engine_decompile_arm64_elf_display")
HexStatus hex_engine_decompile_arm64_elf_display(
    const uint32_t* words, uint32_t word_count, uint64_t base_addr,
    const char* func_name_utf8, uint32_t func_name_len, uint32_t emit_flags,
    const uint8_t* image, uint32_t size);

HEX_WASM_EXPORT("hex_engine_decompile_get_text_ptr")
const char* hex_engine_decompile_get_text_ptr(void);

HEX_WASM_EXPORT("hex_engine_decompile_get_text_len")
uint32_t hex_engine_decompile_get_text_len(void);

HEX_WASM_EXPORT("hex_engine_decompile_get_linemap_ptr")
const HexLineMapEntry* hex_engine_decompile_get_linemap_ptr(void);

HEX_WASM_EXPORT("hex_engine_decompile_get_linemap_count")
uint32_t hex_engine_decompile_get_linemap_count(void);

HEX_WASM_EXPORT("hex_engine_decompile_was_user_ctx_applied")
uint32_t hex_engine_decompile_was_user_ctx_applied(void);

HEX_WASM_EXPORT("hex_engine_decompile_last_tier")
int32_t hex_engine_decompile_last_tier(void);

HEX_WASM_EXPORT("hex_engine_rewrite_typed_pointers_c")
HexStatus hex_engine_rewrite_typed_pointers_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    uint32_t readable_mode);

#ifdef __cplusplus
}  // extern "C"

namespace hex {
namespace runtime {

#if defined(__wasm__) && defined(HEX_UNIFIED_WASM)
// First page outside the engine scratch reservation. WASM heap consumers must
// start at or above this floor even when the scratch pages are not committed.
uintptr_t wasm_heap_after_shared_scratch();
#endif

// Native/test helper: bind fixed external buffers to all 3 arenas for boundary & OOM testing.
HexStatus bind_external_arenas(
    uint8_t* image_buf,
    size_t image_cap,
    uint8_t* ir_buf,
    size_t ir_cap,
    uint8_t* scratch_buf,
    size_t scratch_cap);

HexEngineArenaStats get_arena_stats();

// Returns true when an OOM on a lower size tier should be retried once at the
// capped maximum tier (either active scratch or active emit is below its cap).
bool should_retry_decomp_at_max_tier(
    HexStatus first_status,
    bool external_arenas_bound,
    size_t active_scratch_cap,
    size_t active_emit_cap);

}  // namespace runtime
}  // namespace hex
#endif

#endif  // HEX_ENGINE_RUNTIME_HPP
