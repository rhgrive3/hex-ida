#include "engine_runtime.hpp"
#include "decompiler/arm64_ptr_array_pass.hpp"
#include "decompiler/decomp_session.hpp"
#include "decompiler/ir/ir_shadow.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"
#include "decompiler/user_context_apply.hpp"

namespace hex {
namespace identity {
void set_scratch_reset_hook(void (*hook)(void));
}  // namespace identity
namespace binary {
void set_scratch_reset_hook(void (*hook)(void));
}  // namespace binary
}  // namespace hex

namespace {

constexpr uint32_t kEmitArenaBytes = 1024u * 1024u;

alignas(16) uint8_t g_image_storage[HEX_ENGINE_IMAGE_ARENA_BYTES];
alignas(16) uint8_t g_ir_storage[HEX_ENGINE_IR_ARENA_BYTES];
#if defined(__wasm__) && defined(HEX_UNIFIED_WASM)
extern "C" uint8_t __heap_base;
constexpr uintptr_t kWasmPageBytes = 65536u;

// Reserve a stable logical range immediately above linked data. Commit just
// the used prefix via Arena rather than adding the full capacity to WASM BSS.
uintptr_t wasm_shared_scratch_begin() {
  const auto linked_end = reinterpret_cast<uintptr_t>(&__heap_base);
  return (linked_end + kWasmPageBytes - 1u) & ~(kWasmPageBytes - 1u);
}
#else
alignas(16) uint8_t g_scratch_storage[HEX_ENGINE_SCRATCH_ARENA_BYTES];
#endif
alignas(16) uint8_t g_emit_storage[kEmitArenaBytes];
alignas(16) uint8_t g_cfg_storage[HEX_ENGINE_CFG_ARENA_BYTES];
alignas(16) uint8_t g_loop_storage[HEX_ENGINE_LOOP_ARENA_BYTES];

hex::Arena g_image_arena;
hex::Arena g_ir_arena;
hex::Arena g_scratch_arena;
hex::Arena g_emit_arena;
hex::Arena g_cfg_arena;
hex::Arena g_loop_arena;
bool g_initialized = false;

void reset_shared_scratch_arena() {
  g_scratch_arena.reset();
}

// Default decompile session backing legacy C/WASM getter exports (Phase 1).
// Lifetime contract: pointers in g_default_decomp_session.result remain valid
// only until the next decompile call resets g_emit_arena.
static hex::decompiler::DecompSession g_default_decomp_session{};

void clear_last_output() {
  g_default_decomp_session.result.text = nullptr;
  g_default_decomp_session.result.text_len = 0u;
  g_default_decomp_session.result.linemap = nullptr;
  g_default_decomp_session.result.linemap_count = 0u;
  g_default_decomp_session.result.loss_flags = HEX_DECOMP_LOSS_NONE;
  g_default_decomp_session.result.user_ctx_applied = false;
  g_default_decomp_session.result.last_tier = HEX_DECOMP_TIER_NONE;
}

void bind_all_subsystems() {
  hex::identity::bind_global_arena_ptr(&g_scratch_arena);
  hex::identity::set_scratch_reset_hook(&reset_shared_scratch_arena);
  hex::binary::bind_global_arenas(&g_image_arena, &g_scratch_arena);
  hex::binary::set_scratch_reset_hook(&reset_shared_scratch_arena);
  hex::ir::default_store().init(&g_ir_arena, &g_scratch_arena);
  hex::cfg::bind_global_arena(&g_cfg_arena);
  hex::loop::bind_global_arena(&g_loop_arena);
  // Dedicated fixed emit arena isolates c_emitter / IR output buffers from g_scratch_arena.
  hex::decompiler::bind_arena(&g_emit_arena);
  g_default_decomp_session.emit = &g_emit_arena;
  g_default_decomp_session.scratch = &g_scratch_arena;
}

void ensure_initialized() {
  if (!g_initialized) {
    hex_engine_init();
  }
}

}  // namespace

namespace hex {
namespace runtime {

#if defined(__wasm__) && defined(HEX_UNIFIED_WASM)
uintptr_t wasm_heap_after_shared_scratch() {
  return wasm_shared_scratch_begin() + HEX_ENGINE_SCRATCH_ARENA_BYTES;
}
#endif

hex::Arena* shared_emit_arena() {
  ensure_initialized();
  return &g_emit_arena;
}

hex::Arena* shared_scratch_arena() {
  ensure_initialized();
  return &g_scratch_arena;
}

HexStatus bind_external_arenas(
    uint8_t* image_buf,
    size_t image_cap,
    uint8_t* ir_buf,
    size_t ir_cap,
    uint8_t* scratch_buf,
    size_t scratch_cap) {
  if (!image_buf || image_cap == 0u || !ir_buf || ir_cap == 0u || !scratch_buf || scratch_cap == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  g_image_arena.init_fixed(image_buf, image_cap);
  g_ir_arena.init_fixed(ir_buf, ir_cap);
  g_scratch_arena.init_fixed(scratch_buf, scratch_cap);
  g_emit_arena.init_fixed(g_emit_storage, sizeof(g_emit_storage));
  g_cfg_arena.init_fixed(g_cfg_storage, sizeof(g_cfg_storage));
  g_loop_arena.init_fixed(g_loop_storage, sizeof(g_loop_storage));
  bind_all_subsystems();
  clear_last_output();
  g_initialized = true;
  return HEX_OK;
}

HexEngineArenaStats get_arena_stats() {
  ensure_initialized();
  HexEngineArenaStats st{};
  st.image_used = static_cast<uint32_t>(g_image_arena.used());
  st.image_cap = static_cast<uint32_t>(g_image_arena.capacity());
  st.ir_used = static_cast<uint32_t>(g_ir_arena.used());
  st.ir_cap = static_cast<uint32_t>(g_ir_arena.capacity());
  st.scratch_used = static_cast<uint32_t>(g_scratch_arena.used());
  st.scratch_cap = static_cast<uint32_t>(g_scratch_arena.capacity());
  return st;
}

}  // namespace runtime
}  // namespace hex

extern "C" {

HEX_WASM_EXPORT("hex_engine_init")
HexStatus hex_engine_init(void) {
  g_image_arena.init_fixed(g_image_storage, sizeof(g_image_storage));
  g_ir_arena.init_fixed(g_ir_storage, sizeof(g_ir_storage));
#if defined(__wasm__) && defined(HEX_UNIFIED_WASM)
  const uintptr_t begin = wasm_shared_scratch_begin();
  const uintptr_t memory_end = __builtin_wasm_memory_size(0) * kWasmPageBytes;
  const uintptr_t region_end = hex::runtime::wasm_heap_after_shared_scratch();
  const uintptr_t committed_end = memory_end < region_end ? memory_end : region_end;
  const size_t committed = committed_end > begin ? committed_end - begin : 0u;
  g_scratch_arena.init_external(
      reinterpret_cast<uint8_t*>(begin), committed, true, HEX_ENGINE_SCRATCH_ARENA_BYTES);
#else
  g_scratch_arena.init_fixed(g_scratch_storage, sizeof(g_scratch_storage));
#endif
  g_emit_arena.init_fixed(g_emit_storage, sizeof(g_emit_storage));
  g_cfg_arena.init_fixed(g_cfg_storage, sizeof(g_cfg_storage));
  g_loop_arena.init_fixed(g_loop_storage, sizeof(g_loop_storage));
  bind_all_subsystems();
  clear_last_output();
  g_initialized = true;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_engine_version")
uint32_t hex_engine_version(void) {
  return HEX_ENGINE_ABI_VERSION;
}

HEX_WASM_EXPORT("hex_engine_scratch_alloc")
void* hex_engine_scratch_alloc(uint32_t bytes) {
  ensure_initialized();
  if (bytes == 0u) return nullptr;
  return g_scratch_arena.alloc_bytes(static_cast<size_t>(bytes), 8u);
}

HEX_WASM_EXPORT("hex_engine_scratch_reset")
void hex_engine_scratch_reset(void) {
  ensure_initialized();
  reset_shared_scratch_arena();
}

static HexStatus hex_engine_decompile_arm64_core(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags) {
  ensure_initialized();
  clear_last_output();

  if (!words || word_count == 0u) return HEX_ERR_INVALID_ARG;
  if (word_count > HEX_ENGINE_MAX_DECOMP_WORDS) return HEX_ERR_RESOURCE_LIMIT;
  if (func_name_len > 0u && !func_name_utf8) return HEX_ERR_INVALID_ARG;

  // Guard caller-allocated inputs on g_scratch_arena (e.g., words / func_name_utf8)
  // and guarantee O(1) reclamation of all temporary pipeline buffers on every exit path.
  hex::ArenaScope scratch_scope(g_scratch_arena);

  // Phase 6: HEX_EMIT_FLAG_JS_PARITY is a no-op on ARM64 (retained for x86_64 only).
  const uint32_t arm64_emit_flags = emit_flags & ~HEX_EMIT_FLAG_JS_PARITY;

  // Phase 6b: Unified ARM64 IR pipeline is the sole ARM64 decompiler path
  // (kPasses[0..11], ARM64 T0 Resident IR emitter, and arm64_general_emit are retired).
  // UserDecompileContext is applied natively inside ir_naming / ir_objc_swift.
  if ((arm64_emit_flags & HEX_EMIT_FLAG_DISABLE_IR_PIPELINE) != 0u) {
    return HEX_ERR_UNSUPPORTED;
  }

  g_emit_arena.reset();
  hex::decompiler::passes::set_ir_pipeline_scratch_arena(&g_scratch_arena);
  g_default_decomp_session.emit = &g_emit_arena;
  g_default_decomp_session.scratch = &g_scratch_arena;
  g_default_decomp_session.emit_flags = arm64_emit_flags;
  const HexStatus ir_st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      g_default_decomp_session,
      words, word_count, base_addr, func_name_utf8, func_name_len);
  if (ir_st == HEX_OK &&
      g_default_decomp_session.result.text &&
      g_default_decomp_session.result.text_len > 0u) {
    return HEX_OK;
  }

  clear_last_output();
  return (ir_st == HEX_OK) ? HEX_ERR_UNSUPPORTED : ir_st;
}

HEX_WASM_EXPORT("hex_engine_decompile_arm64")
HexStatus hex_engine_decompile_arm64(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags) {
  const HexStatus rc = hex_engine_decompile_arm64_core(
      words, word_count, base_addr, func_name_utf8, func_name_len, emit_flags);
  // G8 strict isolation: run IR shadow probe on scratch ArenaScope only after
  // adopted output / linemap / loss_flags / last_tier are finalized, without
  // mutating emit arena or adopted result fields.
  if (rc == HEX_OK && (emit_flags & HEX_EMIT_FLAG_IR_SHADOW) != 0u) {
    hex::ArenaScope shadow_scope(g_scratch_arena);
    (void)hex::decompiler::ir::run_ir_shadow_probe(
        g_scratch_arena,
        g_default_decomp_session.result.last_tier,
        words,
        word_count,
        base_addr);
  }
  return rc;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_text_ptr")
const char* hex_engine_decompile_get_text_ptr(void) {
  return g_default_decomp_session.result.text;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_text_len")
uint32_t hex_engine_decompile_get_text_len(void) {
  return g_default_decomp_session.result.text_len;
}

HEX_WASM_EXPORT("hex_engine_decompile_was_user_ctx_applied")
uint32_t hex_engine_decompile_was_user_ctx_applied(void) {
  return g_default_decomp_session.result.user_ctx_applied ? 1u : 0u;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_linemap_ptr")
const HexLineMapEntry* hex_engine_decompile_get_linemap_ptr(void) {
  return g_default_decomp_session.result.linemap;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_linemap_count")
uint32_t hex_engine_decompile_get_linemap_count(void) {
  return g_default_decomp_session.result.linemap_count;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_loss_flags")
uint32_t hex_engine_decompile_get_loss_flags(void) {
  return g_default_decomp_session.result.loss_flags;
}

HEX_WASM_EXPORT("hex_engine_decompile_last_tier")
int32_t hex_engine_decompile_last_tier(void) {
  return g_default_decomp_session.result.last_tier;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_emitter_id")
uint32_t hex_engine_decompile_get_emitter_id(void) {
  return 0u;
}

HEX_WASM_EXPORT("hex_engine_decompile_arm64_ir_v2_probe")
uint32_t hex_engine_decompile_arm64_ir_v2_probe(
    const uint32_t* words, uint32_t n, uint32_t base_lo, uint32_t base_hi) {
  if (!g_initialized) return static_cast<uint32_t>(hex::decompiler::ir::IRV2_DECODE);
  clear_last_output();
  g_emit_arena.reset();
  hex::ArenaScope scratch_scope(g_scratch_arena);
  hex::decompiler::ir::IrV2Inputs in{};
  in.words = words;
  in.word_count = n;
  in.base_addr = static_cast<uint64_t>(base_lo) | (static_cast<uint64_t>(base_hi) << 32);
  in.abi_variant = hex::decompiler::abi_variant_of(g_default_decomp_session.abi);
  in.swift_abi = g_default_decomp_session.abi ? g_default_decomp_session.abi->swift_abi : false;
  in.user_ctx = g_default_decomp_session.uctx;
  hex::decompiler::ir::IrV2Result res{};
  (void)hex::decompiler::ir::decompile_arm64_ir_v2(g_emit_arena, g_scratch_arena, in, &res);
  return static_cast<uint32_t>(res.failed_stage);
}

HEX_WASM_EXPORT("hex_engine_decompile_set_rodata_slice")
void hex_engine_decompile_set_rodata_slice(
    uint32_t va_lo, uint32_t va_hi, const uint8_t* ptr, uint32_t len) {
  // Retained as ABI-compatible export after arm64_general_emit retirement.
  (void)va_lo;
  (void)va_hi;
  (void)ptr;
  (void)len;
}

HEX_WASM_EXPORT("hex_engine_decompile_clear_rodata_slice")
void hex_engine_decompile_clear_rodata_slice(void) {
  // Retained as ABI-compatible export after arm64_general_emit retirement.
}

HEX_WASM_EXPORT("hex_engine_rewrite_typed_pointers_c")
HexStatus hex_engine_rewrite_typed_pointers_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    uint32_t readable_mode) {
  ensure_initialized();
  if (!src || !dst || dst_cap == 0u || !out_len) {
    if (out_len) *out_len = 0u;
    return HEX_ERR_INVALID_ARG;
  }
  const uintptr_t s_lo = reinterpret_cast<uintptr_t>(src);
  const uintptr_t s_hi = s_lo + static_cast<uintptr_t>(src_len);
  const uintptr_t d_lo = reinterpret_cast<uintptr_t>(dst);
  const uintptr_t d_hi = d_lo + static_cast<uintptr_t>(dst_cap);
  const uintptr_t o_lo = reinterpret_cast<uintptr_t>(out_len);
  const uintptr_t o_hi = o_lo + sizeof(uint32_t);
  if (s_hi < s_lo || d_hi < d_lo || o_hi < o_lo ||
      (s_lo < d_hi && d_lo < s_hi) ||
      (o_lo < d_hi && d_lo < o_hi) ||
      (o_lo < s_hi && s_lo < o_hi)) {
    return HEX_ERR_INVALID_ARG;
  }
  *out_len = 0u;
  const hex::decompiler::PtrArrayRewriteStatus st =
      hex::decompiler::rewrite_typed_pointers_c_ex(
          src, src_len, dst, dst_cap, out_len, readable_mode != 0u);
  switch (st) {
    case hex::decompiler::PtrArrayRewriteStatus::Rewritten:
      return HEX_OK;
    case hex::decompiler::PtrArrayRewriteStatus::Unchanged:
      *out_len = 0u;
      return HEX_OK;
    case hex::decompiler::PtrArrayRewriteStatus::Overflow:
      *out_len = 0u;
      return HEX_ERR_RESOURCE_LIMIT;
    case hex::decompiler::PtrArrayRewriteStatus::InvalidArg:
    default:
      *out_len = 0u;
      return HEX_ERR_INVALID_ARG;
  }
}

}  // extern "C"
