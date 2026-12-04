#include "targets/x86_64_semantic_emit.hpp"

// x86_64 semantic-v2 WASM entry point.
//
// History: this unit used to recognize one fixed 25/26-instruction fixture shape and
// replay a hard-coded text template (fixed SSA temporary ids such as load_113/local_148
// and five `__asm("semantic-v2 intrinsic")` placeholder statements). That output did not
// come from the instructions' semantics, was only correct for the captured fixture
// addresses, and was reachable from the product route (js/analysis/semantic-function.js
// calls it for unnamed x86_64 functions before running the generic JS Semantic IR/SSA).
//
// There is no C++ implementation of the semantic-v2 IR/SSA pipeline for x86_64, so this
// export now fails closed for every input. The caller then runs the generic JS Semantic
// IR/SSA pipeline (the owner of semantic-v2 output). The generic C++ x86_64 decompiler
// stays available through hex_engine_decompile_x86_64. The ABI (arguments, status codes
// and the text/linemap getters) is unchanged so that existing loaders keep working.

namespace {

const char* g_text_ptr = nullptr;
uint32_t g_text_len = 0u;
const HexLineMapEntry* g_lm_ptr = nullptr;
uint32_t g_lm_count = 0u;

void clear_outputs() {
  g_text_ptr = nullptr;
  g_text_len = 0u;
  g_lm_ptr = nullptr;
  g_lm_count = 0u;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_engine_decompile_x86_64_semantic")
HexStatus hex_engine_decompile_x86_64_semantic(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    uint32_t abi_id,
    uint32_t emit_flags) {
  (void)base_addr;
  (void)emit_flags;
  clear_outputs();
  if (!bytes || byte_len == 0u || byte_len > 1024u || (abi_id != 0u && abi_id != 1u)) {
    return HEX_ERR_INVALID_ARG;
  }
  return HEX_ERR_UNSUPPORTED;
}

HEX_WASM_EXPORT("hex_x86_64_semantic_get_text_ptr")
const char* hex_x86_64_semantic_get_text_ptr(void) {
  return g_text_ptr;
}

HEX_WASM_EXPORT("hex_x86_64_semantic_get_text_len")
uint32_t hex_x86_64_semantic_get_text_len(void) {
  return g_text_len;
}

HEX_WASM_EXPORT("hex_x86_64_semantic_get_linemap_ptr")
const HexLineMapEntry* hex_x86_64_semantic_get_linemap_ptr(void) {
  return g_lm_ptr;
}

HEX_WASM_EXPORT("hex_x86_64_semantic_get_linemap_count")
uint32_t hex_x86_64_semantic_get_linemap_count(void) {
  return g_lm_count;
}

}  // extern "C"
