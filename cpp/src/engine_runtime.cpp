#include "engine_runtime.hpp"
#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/macho_display_imports.hpp"
#include "decompiler/known_call_sigs_table.hpp"
#include "core/page_broker.hpp"
#include "decompiler/arm64_ptr_array_pass.hpp"
#include "decompiler/decomp_session.hpp"
#include "decompiler/ir/ir_shadow.hpp"
#include "decompiler/ir/elf_display_strings.hpp"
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

constexpr uint32_t kDecompScratchLeaseTag = 0x574F3553u;  // "WO5S"
constexpr uint32_t kDecompEmitLeaseTag = 0x574F3545u;     // "WO5E"
constexpr uint32_t kMinDynamicScratchBytes = 2u * 1024u * 1024u;
constexpr uint32_t kMidTierWords = 8192u;
constexpr uint32_t kMidScratchBytes = 36u * 1024u * 1024u;
// The two largest leases together fit the 80 MiB WASM memory after the static
// data. The scratch lease shrinks to what is left (ensure_dynamic_decomp_leases).
constexpr uint32_t kMaxDynamicScratchBytes = 64u * 1024u * 1024u;
constexpr uint32_t kMaxDynamicEmitBytes = 4u * 1024u * 1024u;

#if !defined(__wasm__)
constexpr size_t kNativeDecompPoolBytes = 70u * 1024u * 1024u;
#endif

extern "C" uint32_t hex_type_arena_reserved_end_page(void) __attribute__((weak));

// Leases, their arena views and their backing pages share one lifetime.
// Rebinding the engine invalidates both views, including on a failed upgrade.
struct DecompMemory {
#if !defined(__wasm__)
  // PR #10197: embedding the pool beside PageBroker's nonzero defaults
  // adds the whole pool to .data. Give it separate zero-initialized storage in BSS.
  alignas(64) static inline uint8_t native_pool[kNativeDecompPoolBytes]{};
#endif
  hex::core::PageBroker broker{};
  hex::core::PageSpan emit_lease{};
  hex::core::PageSpan scratch_lease{};
  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  bool external = false;

  void clear_views() {
    emit_lease.clear();
    emit_arena.init_fixed(nullptr, 0u);
    scratch_lease.clear();
    scratch_arena.init_fixed(nullptr, 0u);
  }
};

#if !defined(__wasm__)
static_assert(sizeof(DecompMemory) < kNativeDecompPoolBytes,
              "Keep native pool storage separate from initialized lease state");
#endif

// Keep startup constant-initialized. A dynamic WASM constructor can run
// again at each exported entry and invalidate already-bound arena views.
constinit DecompMemory g_decomp_memory{};

uint32_t query_external_reserved_end_page() {
#if defined(__wasm__)
  uint32_t end =
      (hex_type_arena_reserved_end_page != nullptr) ? hex_type_arena_reserved_end_page() : 0u;
#if defined(HEX_UNIFIED_WASM)
  const uintptr_t scratch_end_bytes =
      wasm_shared_scratch_begin() + static_cast<uintptr_t>(HEX_ENGINE_SCRATCH_ARENA_BYTES);
  const uint32_t scratch_end_pages = static_cast<uint32_t>(
      (scratch_end_bytes + kWasmPageBytes - 1u) / kWasmPageBytes);
  if (scratch_end_pages > end) {
    end = scratch_end_pages;
  }
#endif
  return end;
#else
  return 0u;
#endif
}

void ensure_decomp_broker_initialized() {
  hex::core::PageBroker& broker = g_decomp_memory.broker;
  if (broker.initialized()) return;
#if defined(__wasm__)
  const uint32_t cur_pages = static_cast<uint32_t>(__builtin_wasm_memory_size(0));
  const uint32_t ext_end = query_external_reserved_end_page();
  const uint32_t start_page = (ext_end > cur_pages) ? ext_end : cur_pages;
  (void)broker.init_wasm_at(
      start_page, HEX_PROFILE_MOBILE, hex::core::kDefaultMobileSoftLimitBytes);
#else
  (void)broker.init_native(
      DecompMemory::native_pool, kNativeDecompPoolBytes,
      HEX_PROFILE_MOBILE, static_cast<uint32_t>(kNativeDecompPoolBytes));
#endif
}

uint32_t desired_decomp_scratch_bytes(uint32_t word_count) {
  if (word_count <= 64u) return 0u;
  if (word_count <= 512u) return 6u * 1024u * 1024u;
  if (word_count <= 2048u) return 18u * 1024u * 1024u;
  if (word_count <= kMidTierWords) return kMidScratchBytes;
  return kMaxDynamicScratchBytes;
}

uint32_t desired_decomp_emit_bytes(uint32_t word_count) {
  if (word_count <= 512u) return 0u;
  return kMaxDynamicEmitBytes;  // 4 MiB cap (covers 1 MiB text + 32K linemap Vec growth)
}

void release_all_dynamic_decomp_leases() {
  if (g_decomp_memory.broker.initialized()) {
    g_decomp_memory.broker.reset_all();
  }
  g_decomp_memory.clear_views();
}

struct ScopedPageLease {
  hex::Arena* arena = nullptr;
  ~ScopedPageLease() {
    if (arena) arena->reset();
  }
};

size_t shared_scratch_budget_bytes() {
  const size_t max_cap = g_scratch_arena.max_capacity();
  return (max_cap > g_scratch_arena.capacity()) ? max_cap : g_scratch_arena.capacity();
}

bool ensure_dynamic_decomp_leases(uint32_t word_count) {
  if (g_decomp_memory.external) return true;
  const uint32_t want_emit = desired_decomp_emit_bytes(word_count);
  const uint32_t want_scratch = desired_decomp_scratch_bytes(word_count);
  if (want_emit <= kEmitArenaBytes && want_scratch <= shared_scratch_budget_bytes()) {
    return true;
  }
  ensure_decomp_broker_initialized();
  if (!g_decomp_memory.broker.initialized()) return false;

  const uint32_t cur_emit = g_decomp_memory.emit_lease.is_valid() ? g_decomp_memory.emit_lease.byte_len : 0u;
  const uint32_t cur_scratch = g_decomp_memory.scratch_lease.is_valid() ? g_decomp_memory.scratch_lease.byte_len : 0u;
  if (cur_emit >= want_emit && cur_scratch >= want_scratch) {
    return true;
  }

  // Upgrade cleanly without PageBroker fragmentation or overlapping other WASM
  // linear memory growers (e.g. type_arena). If no external grower advanced linear
  // memory past our broker's committed_pages, reset_all() reuses our owned pages
  // with zero fragmentation. Otherwise, re-anchor strictly past the external window.
  const uint32_t target_emit = (want_emit > cur_emit) ? want_emit : cur_emit;
  const uint32_t target_scratch = (want_scratch > cur_scratch) ? want_scratch : cur_scratch;
#if defined(__wasm__)
  const uint32_t cur_mem_pages = static_cast<uint32_t>(__builtin_wasm_memory_size(0));
  const uint32_t ext_end = query_external_reserved_end_page();
  if (cur_mem_pages > g_decomp_memory.broker.committed_pages() ||
      ext_end > g_decomp_memory.broker.base_page()) {
    const uint32_t next_start = (ext_end > cur_mem_pages) ? ext_end : cur_mem_pages;
    // REG-LARGE-FUNCTION-LEASE (tests/decompiler/large-function.test.mjs): moving
    // past the other owner gives up the current pages for good. When the rest of
    // the memory is not larger, a 9,000-word function left no lease at all, and
    // every later function above 512 words failed with OOM.
    const uint32_t max_pages = HEX_WASM_MAX_MEMORY_BYTES / hex::core::kWasmPageBytes;
    const uint32_t room = (max_pages > next_start) ? max_pages - next_start : 0u;
    if (cur_emit != 0u && cur_scratch != 0u && room <= (cur_emit + cur_scratch) / hex::core::kWasmPageBytes) {
      return true;
    }
    if (g_decomp_memory.broker.init_wasm_at(
            next_start, HEX_PROFILE_MOBILE, hex::core::kDefaultMobileSoftLimitBytes) != HEX_OK) {
      release_all_dynamic_decomp_leases();
      return false;
    }
  } else {
    g_decomp_memory.broker.reset_all();
  }
#else
  g_decomp_memory.broker.reset_all();
#endif
  g_decomp_memory.clear_views();

  if (target_emit > kEmitArenaBytes) {
    if (g_decomp_memory.broker.acquire_lease(target_emit, kDecompEmitLeaseTag, &g_decomp_memory.emit_lease) != HEX_OK) {
      g_decomp_memory.emit_lease.clear();
      return false;
    }
  }
  if (target_scratch > shared_scratch_budget_bytes()) {
    const hex::core::PageBrokerStats st = g_decomp_memory.broker.stats();
    const uint32_t max_pages = (st.soft_limit_pages < st.capacity_pages)
                                   ? st.soft_limit_pages
                                   : st.capacity_pages;
    uint32_t avail_pages = (max_pages > st.next_page) ? (max_pages - st.next_page) : 0u;
    avail_pages += st.free_lease_pages;
    const uint32_t avail_bytes =
        (avail_pages > (0xFFFFFFFFu / hex::core::kWasmPageBytes))
            ? 0xFFFFFFFFu
            : (avail_pages * hex::core::kWasmPageBytes);
    uint32_t try_bytes = (target_scratch <= avail_bytes) ? target_scratch : avail_bytes;
    try_bytes &= ~(hex::core::kWasmPageBytes - 1u);
    while (try_bytes >= kMinDynamicScratchBytes) {
      if (g_decomp_memory.broker.acquire_lease(try_bytes, kDecompScratchLeaseTag, &g_decomp_memory.scratch_lease) == HEX_OK) {
        break;
      }
      g_decomp_memory.scratch_lease.clear();
      try_bytes /= 2u;
      try_bytes &= ~(hex::core::kWasmPageBytes - 1u);
    }
  }
  return true;
}

hex::Arena* select_decomp_emit_arena(uint32_t word_count, bool* out_oom = nullptr) {
  if (out_oom) *out_oom = false;
  if (g_decomp_memory.external) {
    g_emit_arena.reset();
    return &g_emit_arena;
  }
  const bool lease_ok = ensure_dynamic_decomp_leases(word_count);
  const uint32_t desired = desired_decomp_emit_bytes(word_count);
  if (!lease_ok && desired > kEmitArenaBytes) {
    if (out_oom) *out_oom = true;
    return nullptr;
  }
  if (desired <= kEmitArenaBytes || !g_decomp_memory.emit_lease.is_valid()) {
    g_emit_arena.reset();
    return &g_emit_arena;
  }
  if (g_decomp_memory.broker.bind_arena(g_decomp_memory.emit_lease, &g_decomp_memory.emit_arena) != HEX_OK) {
    g_emit_arena.reset();
    return &g_emit_arena;
  }
  return &g_decomp_memory.emit_arena;
}

hex::Arena* select_decomp_scratch_arena(uint32_t word_count,
                                        ScopedPageLease& lease_guard,
                                        hex::Arena& dynamic_scratch,
                                        bool* out_oom = nullptr) {
  (void)dynamic_scratch;
  if (out_oom) *out_oom = false;
  if (g_decomp_memory.external) {
    return &g_scratch_arena;
  }
  // select_decomp_emit_arena already prepared both leases. A second upgrade
  // here could invalidate its bound output arena when the scratch lease was capped.
  const uint32_t desired = desired_decomp_scratch_bytes(word_count);
  if (desired <= shared_scratch_budget_bytes() || !g_decomp_memory.scratch_lease.is_valid()) {
    return &g_scratch_arena;
  }
  if (g_decomp_memory.broker.bind_arena(g_decomp_memory.scratch_lease, &g_decomp_memory.scratch_arena) != HEX_OK) {
    return &g_scratch_arena;
  }
  lease_guard.arena = &g_decomp_memory.scratch_arena;
  return &g_decomp_memory.scratch_arena;
}

// Default decompile session backing legacy C/WASM getter exports (Phase 1).
// Lifetime contract: pointers in g_default_decomp_session.result remain valid
// only until the next decompile call resets g_emit_arena.
static hex::decompiler::DecompSession g_default_decomp_session{};
constexpr hex::decompiler::AbiProfile kDarwinProfile{
    1u, 0u, hex::abi::Arm64AbiVariant::DARWIN_ARM64, false};
constexpr hex::decompiler::AbiProfile kSwiftProfile{
    2u, 0u, hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64, true};

void reset_shared_scratch_arena() {
  g_default_decomp_session.rodata = {};
  g_default_decomp_session.callee_code.count = 0u;
  g_scratch_arena.reset();
}

void clear_last_output() {
  g_default_decomp_session.result.text = nullptr;
  g_default_decomp_session.result.text_len = 0u;
  g_default_decomp_session.result.linemap = nullptr;
  g_default_decomp_session.result.linemap_count = 0u;
  g_default_decomp_session.result.loss_flags = HEX_DECOMP_LOSS_NONE;
  g_default_decomp_session.result.uncertain_call_pc = UINT64_MAX;
  g_default_decomp_session.result.user_ctx_applied = false;
  g_default_decomp_session.result.last_tier = HEX_DECOMP_TIER_NONE;
}

void bind_all_subsystems() {
  g_default_decomp_session.rodata = {};
  g_default_decomp_session.callee_code.count = 0u;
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
  release_all_dynamic_decomp_leases();
  g_decomp_memory.external = true;
  g_default_decomp_session.abi = nullptr;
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

bool should_retry_decomp_at_max_tier(
    HexStatus first_status,
    bool external_arenas_bound,
    size_t active_scratch_cap,
    size_t active_emit_cap) {
  return first_status == HEX_ERR_OOM && !external_arenas_bound &&
         (active_scratch_cap < kMidScratchBytes ||
          active_emit_cap < kMaxDynamicEmitBytes);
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
  release_all_dynamic_decomp_leases();
  g_decomp_memory.external = false;
  g_default_decomp_session.abi = nullptr;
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

  ScopedPageLease scratch_lease{};
  hex::Arena dynamic_scratch_arena;
  bool lease_oom = false;
  // A64W-R3-002: a cold 8192-word NOP/RET input fits the 18 MiB tier.
  // WASM pages cannot shrink. Start there and retain the capped OOM retry
  // below for dense IR. Always pass the true word count to the pipeline
  // (wave3-wasm-engine-bridge.test.mjs).
#if defined(__wasm__)
  // A function above the middle tier never fits the 18 MiB one.
  const uint32_t first_tier = word_count > kMidTierWords ? kMidTierWords
                              : word_count > 2048u       ? 2048u
                                                         : word_count;
#else
  const uint32_t first_tier = word_count;
#endif
  hex::Arena* active_emit = select_decomp_emit_arena(first_tier, &lease_oom);
  if (lease_oom || !active_emit) return HEX_ERR_OOM;
  hex::Arena* active_scratch = select_decomp_scratch_arena(
      first_tier, scratch_lease, dynamic_scratch_arena, &lease_oom);
  if (lease_oom || !active_scratch) return HEX_ERR_OOM;

  hex::decompiler::passes::set_ir_pipeline_scratch_arena(active_scratch);
  g_default_decomp_session.emit = active_emit;
  g_default_decomp_session.scratch = active_scratch;
  g_default_decomp_session.emit_flags = arm64_emit_flags;
  HexStatus ir_st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      g_default_decomp_session,
      words, word_count, base_addr, func_name_utf8, func_name_len);
  // A small input can exhaust just the fixed 1 MiB emit buffer. On WASM
  // try the 4 MiB emit buffer with the same 18 MiB scratch tier as a
  // large input before growing memory again (wo5-large-function-oom).
  uint32_t tier = first_tier;
  // Only a function above the middle tier may take nearly all of the memory:
  // the other analyses of this engine need the rest.
  const uint32_t last_tier = word_count > kMidTierWords ? HEX_ENGINE_MAX_DECOMP_WORDS : kMidTierWords;
  while (tier < last_tier &&
         (hex::runtime::should_retry_decomp_at_max_tier(
              ir_st, g_decomp_memory.external,
              active_scratch->capacity(), active_emit->capacity()) ||
          (ir_st == HEX_ERR_OOM && !g_decomp_memory.external && last_tier > kMidTierWords))) {
#if defined(__wasm__)
    tier = tier <= 512u ? 2048u : tier < kMidTierWords ? kMidTierWords : last_tier;
#else
    tier = last_tier;
#endif
    const size_t old_capacity = active_emit->capacity() + active_scratch->capacity();
    bool retry_oom = false;
    hex::Arena* retry_emit = select_decomp_emit_arena(tier, &retry_oom);
    if (retry_oom || !retry_emit) break;
    hex::Arena* retry_scratch = select_decomp_scratch_arena(
        tier, scratch_lease, dynamic_scratch_arena, &retry_oom);
    if (retry_oom || !retry_scratch) break;
    if (retry_emit->capacity() + retry_scratch->capacity() <= old_capacity) break;
    active_emit = retry_emit;
    active_scratch = retry_scratch;
    hex::decompiler::passes::set_ir_pipeline_scratch_arena(active_scratch);
    g_default_decomp_session.emit = active_emit;
    g_default_decomp_session.scratch = active_scratch;
    g_default_decomp_session.emit_flags = arm64_emit_flags;
    ir_st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        g_default_decomp_session,
        words, word_count, base_addr, func_name_utf8, func_name_len);
  }
  hex::decompiler::passes::set_ir_pipeline_scratch_arena(&g_scratch_arena);
  g_default_decomp_session.scratch = &g_scratch_arena;
  if (ir_st == HEX_OK &&
      g_default_decomp_session.result.text &&
      g_default_decomp_session.result.text_len > 0u) {
    return HEX_OK;
  }

  clear_last_output();
  return (ir_st == HEX_OK) ? HEX_ERR_UNSUPPORTED : ir_st;
}

HEX_WASM_EXPORT("hex_engine_decompile_set_abi_profile")
HexStatus hex_engine_decompile_set_abi_profile(uint32_t target_kind) {
  ensure_initialized();
  if (target_kind == 0u) {
    g_default_decomp_session.abi = nullptr;
    return HEX_OK;
  }
  if (target_kind == 1u) {
    g_default_decomp_session.abi = &kDarwinProfile;
    return HEX_OK;
  }
  if (target_kind == 2u) {
    g_default_decomp_session.abi = &kSwiftProfile;
    return HEX_OK;
  }
  return HEX_ERR_INVALID_ARG;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_abi_profile")
uint32_t hex_engine_decompile_get_abi_profile(void) {
  ensure_initialized();
  return g_default_decomp_session.abi ? g_default_decomp_session.abi->target_kind : 0u;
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

static bool live_display_input(const void* ptr, uint32_t size) {
  const uintptr_t start = reinterpret_cast<uintptr_t>(g_scratch_arena.base());
  const uintptr_t p = reinterpret_cast<uintptr_t>(ptr);
  return ptr && p >= start && size <= g_scratch_arena.used() && p - start <= g_scratch_arena.used() - size;
}

// PR #10250, review 5089299723 (REG-OBJC-CLASS-ABI): @? and @
// occupy one register but are different declarations. Compare every
// recorded method and protocol entry against the linked declaration
// before accepting its exact Darwin offsets. Each pair is two strings
// with one-byte lengths, first selector and then method encoding.
HEX_WASM_EXPORT("hex_engine_objc_class_call_abi")
uint32_t hex_engine_objc_class_call_abi(const uint8_t* bytes, uint32_t size) {
  ensure_initialized();
  if (size > 257u * (255u + 64u + 2u) || !live_display_input(bytes, size)) return 0;
  uint32_t pos = 0;
  const auto read = [&](uint32_t limit) -> hex::StringView {
    if (pos >= size) return {};
    const uint32_t n = bytes[pos++];
    if (!n || n > limit || n > size - pos) return {};
    auto* s = reinterpret_cast<const char*>(bytes + pos);
    pos += n;
    return {s, n};
  };
  const auto selector = read(255);
  const auto encoding = read(64);
  if (selector.empty() || encoding.empty()) return 0;
  uint32_t argc = 2;
  for (size_t i = 0; i < selector.size(); ++i) {
    if (!selector[i]) return 0;
    if (selector[i] == ':') ++argc;
  }
  if (argc < 3 || argc > 8 || selector[selector.size() - 1] != ':') return 0;
  const char ret = encoding[0];
  if (ret != 'v' && ret != '@' && ret != 'B') return 0;
  size_t cursor = 1;
  const auto consume = [&](char token) {
    if (cursor == encoding.size() || encoding[cursor] != token) return false;
    ++cursor;
    return true;
  };
  const auto decimal = [&](uint32_t n) {
    return (n < 10 || consume(char('0' + n / 10))) && consume(char('0' + n % 10));
  };
  if (!decimal(argc * 8) || !consume('@') || !consume('0') || !consume(':') || !consume('8')) return 0;
  for (uint32_t i = 2; i < argc; ++i) {
    if (consume('@')) consume('?');
    else if (!consume(':')) return 0;
    if (!decimal(i * 8)) return 0;
  }
  if (cursor != encoding.size()) return 0;
  uint32_t records = 0;
  while (pos < size) {
    if (++records > 256 || read(255) != selector || read(64) != encoding) return 0;
  }
  return records ? (uint32_t(ret) << 8) | argc : 0;
}

// REG-OBJC-MULTI-CLASS (decompile-engine-field): a send may reload the
// same classref page into a saved register long before moving it to X0.
// Track addresses and loaded values separately, only in the entry block.
// The native prototype table is target-keyed. Check the entire function
// for duplicate sends and incoming edges before admitting a single site.
static uint64_t objc_receiver_slot(uint64_t base, uint64_t target, const uint32_t* words, uint32_t count) {
  using namespace hex::decompiler::ir;
  struct Origin { uint64_t page, slot; };
  Origin regs[32]{};
  bool prologue = true;
  uint32_t frame = 0, saved = 0;
  uint64_t pairs = 0;
  uint32_t site = kInvalidTargetIdx;
  uint64_t receiver = 0;
  for (uint32_t i = 0; i < count; ++i) {
    const auto pc = base + 4 * i;
    const auto w = words[i];
    DecInsn d{};
    if (!decode_arm64_word(w, pc, base, count, &d) || d.kind == DEC_BR || d.kind == DEC_PAC ||
        (d.kind == DEC_RET && d.rn != 30)) return 0;
    if (i + 1 == count && d.kind != DEC_RET && d.kind != DEC_B_TAIL) return 0;
    if ((d.kind >= DEC_B && d.kind <= DEC_BL) &&
        ((d.imm_s < 0 ? d.target_addr > pc : d.target_addr < pc) ||
         (site != kInvalidTargetIdx && (d.target_idx <= site || d.target_addr == target)))) return 0;
    if (site != kInvalidTargetIdx) continue;

    // PR #10250, review 5089299709 (REG-OBJC-CLASS-ABI):
    // +format:,... has the same type encoding as +format:. Reject
    // possible stack arguments, including STP. Allow only disjoint
    // saves of untouched nonvolatile pairs in the initial frame.
    if (d.kind != DEC_STP && !(i == 0 && d.kind == DEC_SP_ADD_IMM)) prologue = false;
    switch (d.kind) {
      case DEC_BL:
      case DEC_B_TAIL:
        if (d.target_idx != kInvalidTargetIdx || (d.kind == DEC_B_TAIL && i + 1 != count)) return 0;
        if (d.target_addr == target) {
          site = i;
          receiver = regs[0].slot;
          if (!receiver) return 0;
        } else {
          // AAPCS64 preserves X19-X29. The link register and all argument
          // registers must be established anew after each intervening BL.
          for (uint32_t r = 0; r < 19; ++r) regs[r] = {};
          regs[30] = {};
        }
        break;
      case DEC_ADRP: {
        const uint64_t page = pc & ~4095ull;
        if (d.imm_s < 0 ? d.target_addr > page : d.target_addr < page) return 0;
        regs[d.rd] = {d.target_addr, 0};
        break;
      }
      case DEC_MEM_LOAD: {
        if (d.addr_mode != ADDR_UNSIGNED_OFFSET) return 0;
        if (d.flags & DEC_FLAG_FP_SIMD) break;
        const auto page = regs[d.rn].page;
        const auto offset = static_cast<uint64_t>(d.imm_s);
        regs[d.rd] = page && d.aux == 8 && page <= UINT64_MAX - offset ?
            Origin{0, page + offset} : Origin{};
        break;
      }
      case DEC_LOGIC_REG:
        if ((w & 0xffe0ffe0u) != 0xaa0003e0u) return 0; // MOV Xd,Xm
        regs[d.rd] = regs[d.rm];
        break;
      case DEC_STP: {
        const uint32_t a = w & 31u, b = (w >> 10u) & 31u;
        if (!prologue || d.rn != 31 || a < 19 || b < 19 || a == 31 || b == 31 || a == b) return 0;
        const uint32_t mask = (1u << a) | (1u << b);
        if (mask & saved) return 0;
        saved |= mask;
        int64_t off = d.imm_s;
        if (!i && (w & 0xffc00000u) == 0xa9800000u && off < 0) {
          frame = uint32_t(-off);
          off = 0;
        } else if ((w & 0xffc00000u) != 0xa9000000u) return 0;
        if (off < 0 || (off & 15) || off + 16 > frame || off >= 1024) return 0;
        const uint64_t bit = 1ull << (off / 16);
        if (pairs & bit) return 0;
        pairs |= bit;
        break;
      }
      case DEC_FP_FROM_SP:
      case DEC_ADD_IMM:
        if (d.rd == 31) return 0;
        regs[d.rd] = {};
        break;
      case DEC_SP_ADD_IMM:
        if (i != 0 || d.imm_s >= 0 || d.imm_s < -1024 || (d.imm_s & 15)) return 0;
        frame = uint32_t(-d.imm_s);
        break;
      default:
        return 0;
    }
    regs[31] = {}; // neither XZR nor SP carries an origin
  }
  return receiver;
}

// REG-OBJC-CLASS-ABI (decompile-engine-field): ADRP X8; LDR X0,[X8];
// B objc_msgSend$... . Verify the code path independently of the label.
// Read the caller and the five stub instructions from one bounded batch.
HEX_WASM_EXPORT("hex_engine_objc_class_call_refs")
uint32_t hex_engine_objc_class_call_refs(uint64_t base, uint64_t target,
    const uint32_t* words, uint32_t count, void* slots) {
  ensure_initialized();
  if (count < 3 || count > 256 || ((base | target | reinterpret_cast<uintptr_t>(words)) & 3) ||
      base > UINT64_MAX - 4 * count || target > UINT64_MAX - 20 ||
      !live_display_input(words, (count + 5) * 4) || !live_display_input(slots, 24)) return 0;
  if (target < base + 4 * count && base < target + 20) return 0;
  const auto* stub = words + count;
  if (stub[4] != 0xd61f0200u) return 0;
  const auto load = [](uint64_t p, const uint32_t* code, uint32_t reg) -> uint64_t {
    const auto adrp = code[0], ldr = code[1], rn = adrp & 31u;
    if (rn != reg || (adrp & 0x9f000000u) != 0x90000000u ||
        (ldr & 0xffc003ffu) != (0xf9400000u | (rn << 5u) | reg)) return 0;
    const auto imm = ((adrp >> 29) & 3) | ((adrp >> 3) & 0x1ffffc);
    const int64_t disp = (int64_t(imm ^ 0x100000) - 0x100000) * 4096 + ((ldr >> 10) & 4095) * 8;
    const uint64_t page = p & ~4095ull;
    if (disp < 0 ? page + disp > page : page + disp < page) return 0;
    return page + disp;
  };
  const uint64_t result[] = {objc_receiver_slot(base, target, words, count),
                             load(target, stub, 1), load(target + 8, stub + 2, 16)};
  if (!result[0] || !result[1] || !result[2]) return 0;
  hex::mem_copy(slots, result, sizeof(result));
  return 1;
}

using MachoImports = hex::decompiler::ir::MachoDisplayImports;
static constexpr uint32_t kMachoTargets = MachoImports::max_targets;
static uint32_t macho_display_targets(const uint32_t* words, uint32_t count, uint64_t base,
                                      const uint8_t* header, uint32_t file_size, MachoImports::Row* rows,
                                      bool* fixed_only = nullptr) {
  const auto head = file_size < MachoImports::header_limit ? file_size : MachoImports::header_limit;
  if (!count || count > HEX_ENGINE_MAX_DECOMP_WORDS || (base & 3) ||
      (reinterpret_cast<uintptr_t>(words) & 3) || !live_display_input(words, 4 * count) ||
      !live_display_input(header, head)) return 0;
  // REG-MACHO-MIXED-CALL: collecting only a prefix of a large switch
  // (idx 4932) can lose mapped arms. Reject overflow instead of truncating.
  constexpr uint32_t scan_limit = 4 * kMachoTargets;
  uint64_t targets[scan_limit + 1];
  const auto n = hex::decompiler::ir::collect_arm64_direct_targets(words, count, base, targets, scan_limit + 1);
  if (n > scan_limit) return 0;
  // REG-MACHO-LARGE-CALLER / REG-MACHO-BR-IMPORTS (wasm-first-migration):
  // retain the 32-target limit for general refinements with computed
  // branches. A separate, bounded pass may bind ordinary returning calls
  // provided it cannot change which BL instructions terminate blocks.
  if (n > MachoImports::batch) {
    for (uint32_t i = 0; i < count; ++i) {
      if ((words[i] & 0xfffffc1fu) != 0xd61f0000u &&
          (words[i] & 0xfffff81fu) != 0xd61f081fu &&
          (words[i] & 0xfffff800u) != 0xd71f0800u) continue;
      if (fixed_only) *fixed_only = true;
      return MachoImports().direct_stubs(header, file_size, targets, n, rows);
    }
  }
  if (n > kMachoTargets) return 0;
  // REG-MACHO-DISPOSE-VENEER: only the instruction at the exact
  // callee entry can establish a transparent B. Reject conflicting maps.
  const auto& code = g_default_decomp_session.callee_code;
  const auto& ctx = hex::decompiler::get_user_decompile_context();
  for (uint32_t i = 0; i < n; ++i) {
    const auto va = rows[i].target = targets[i];
    if (va - base < uint64_t(count) * 4 || ctx.lookup_name(va) || ctx.lookup_call_proto(va)) continue;
    uint32_t word = 0;
    bool found = false;
    for (uint32_t j = 0; j < code.count; ++j) {
      const auto& r = code.regions[j];
      if (va < r.va || (va - r.va) / 4 >= r.count) continue;
      const auto w = r.words[(va - r.va) / 4];
      if (found && word != w) { word = 0; break; }
      word = w;
      found = true;
    }
    if ((word >> 26) != 5u) continue;
    const int64_t delta = (int64_t((word & 0x3ffffffu) ^ 0x2000000u) - 0x2000000) * 4;
    const uint64_t dst = va + delta;
    if ((delta < 0 ? dst >= va : dst <= va) || ctx.lookup_name(dst) || ctx.lookup_call_proto(dst)) continue;
    rows[i].veneer = dst;
  }
  return n;
}

// Collect a single direct __stubs target from mapped __text callees so
// MachoImports loads Fixups/Stubs/Got even when the caller itself only
// calls __text functions (text-only callers).
static uint32_t macho_callee_stub_rows(const uint8_t* header, uint32_t file_size,
                                       MachoImports::Row* out_rows, uint32_t cap) {
  const auto& code = g_default_decomp_session.callee_code;
  const auto head = file_size < MachoImports::header_limit ? file_size : MachoImports::header_limit;
  if (!code.count || !out_rows || !cap || !live_display_input(header, head)) return 0u;
  MachoImports checker;
  uint32_t out_n = 0u;
  for (uint32_t ri = 0u; ri < code.count && out_n < cap; ++ri) {
    const auto& reg = code.regions[ri];
    if (!reg.words || !reg.count || (reg.va & 3) ||
        (reinterpret_cast<uintptr_t>(reg.words) & 3) ||
        !live_display_input(reg.words, 4 * reg.count)) continue;
    uint64_t targets[128]{};
    const uint32_t tn = hex::decompiler::ir::collect_arm64_direct_targets(
        reg.words, reg.count, reg.va, targets, 128u);
    if (!tn) continue;
    MachoImports::Row tmp[kMachoTargets]{};
    const uint32_t sn = checker.direct_stubs(header, file_size, targets, tn, tmp);
    for (uint32_t si = 0u; si < sn && out_n < cap; ++si) {
      bool dup = false;
      for (uint32_t oi = 0u; oi < out_n; ++oi) {
        if (out_rows[oi].target == tmp[si].target) { dup = true; break; }
      }
      if (!dup) out_rows[out_n++] = tmp[si];
    }
  }
  return out_n;
}

HEX_WASM_EXPORT("hex_engine_macho_display_ranges")
uint32_t hex_engine_macho_display_ranges(const uint32_t* words, uint32_t count, uint64_t base,
    const uint8_t* header, uint32_t file_size, void* ranges) {
  ensure_initialized();
  MachoImports::Row rows[kMachoTargets]{};
  MachoImports::Range plan[MachoImports::Parts]{};
  if (!live_display_input(ranges, sizeof(plan))) return 0;
  auto n = macho_display_targets(words, count, base, header, file_size, rows);
  auto size = MachoImports().run(header, file_size, rows, n, plan, nullptr, 0);
  if (!size) {
    MachoImports::Row callee_rows[kMachoTargets]{};
    const uint32_t cn = macho_callee_stub_rows(header, file_size, callee_rows, kMachoTargets);
    if (cn)
      size = MachoImports().run(header, file_size, callee_rows, cn, plan, nullptr, 0);
  }
  if (!size) {
    size = MachoImports().run_got_only(header, file_size, plan, nullptr, 0, {words, count, base});
  }
  if (size) hex::mem_copy(ranges, plan, sizeof(plan));
  return size;
}

HEX_WASM_EXPORT("hex_engine_macho_selector_ranges")
uint32_t hex_engine_macho_selector_ranges(const uint32_t* words, uint32_t count, uint64_t base,
    const uint8_t* header, uint32_t file_size, const uint8_t* payload, uint32_t payload_size,
    void* ranges) {
  ensure_initialized();
  MachoImports::Row rows[kMachoTargets]{};
  MachoImports::Range plan[MachoImports::Parts]{}, extra[MachoImports::batch + 1]{};
  if (!payload_size || !live_display_input(payload, payload_size) ||
      !live_display_input(ranges, sizeof(extra))) return 0;
  const auto& cc = g_default_decomp_session.callee_code;
  MachoImports::CalleeConstRegion cc_regs[128]{};
  uint32_t cc_n = 0u;
  for (uint32_t i = 0u; i < cc.count && cc_n < 128u; ++i) {
    cc_regs[cc_n++] = {cc.regions[i].words, cc.regions[i].count, cc.regions[i].va};
  }
  MachoImports::CalleeConstRequest cc_req{cc_regs, cc_n, nullptr, MachoImports::max_callee_const, nullptr};
  MachoImports::CalleeConstRequest* cc_ptr = cc_n ? &cc_req : nullptr;
  const auto n = macho_display_targets(words, count, base, header, file_size, rows);
  const auto base_size = MachoImports().run(header, file_size, rows, n, plan, nullptr, 0);
  uint32_t added = 0u;
  if (base_size) {
    added = MachoImports().run(header, file_size, rows, n, plan, payload, payload_size, extra, {words, count, base},
                               nullptr, 0u, nullptr, cc_ptr);
  } else if (cc_ptr) {
    MachoImports::Row callee_rows[kMachoTargets]{};
    const uint32_t cn = macho_callee_stub_rows(header, file_size, callee_rows, kMachoTargets);
    if (cn && MachoImports().run(header, file_size, callee_rows, cn, plan, nullptr, 0)) {
      added = MachoImports().run(header, file_size, callee_rows, cn, plan, payload, payload_size, extra, {words, count, base},
                                 nullptr, 0u, nullptr, cc_ptr, true);
    } else {
      added = MachoImports().run_got_only(header, file_size, plan, payload, payload_size, {words, count, base},
                                          extra, cc_ptr);
    }
  }
  if (added) hex::mem_copy(ranges, extra, sizeof(extra));
  return added;
}

HEX_WASM_EXPORT("hex_engine_decompile_arm64_macho_display")
HexStatus hex_engine_decompile_arm64_macho_display(const uint32_t* words, uint32_t count, uint64_t base,
    const char* name, uint32_t name_len, uint32_t flags, const uint8_t* header, uint32_t file_size,
    const uint8_t* payload, uint32_t payload_size) {
  ensure_initialized();
  const auto emit = [&]() { return hex_engine_decompile_arm64(words, count, base, name, name_len, flags); };
  if (flags & (HEX_EMIT_FLAG_RECOMPILE_C | HEX_EMIT_FLAG_SWIFT_ABI) ||
      !payload_size || !live_display_input(payload, payload_size)) return emit();
  MachoImports imports;
  MachoImports::Row rows[kMachoTargets]{};
  MachoImports::Range plan[MachoImports::Parts]{};
  MachoImports::DirectDispatchProto direct_protos[MachoImports::max_direct_dispatch_sites]{};
  uint32_t direct_proto_count = 0u;
  const auto& cc_init = g_default_decomp_session.callee_code;
  MachoImports::CalleeConstRegion cc_regs[128]{};
  uint32_t cc_n = 0u;
  for (uint32_t i = 0u; i < cc_init.count && cc_n < 128u; ++i) {
    cc_regs[cc_n++] = {cc_init.regions[i].words, cc_init.regions[i].count, cc_init.regions[i].va};
  }
  MachoImports::CalleeConstSlice cc_slices[MachoImports::max_callee_const]{};
  uint32_t cc_slice_count = 0u;
  MachoImports::CalleeConstRequest cc_req{cc_regs, cc_n, cc_slices, MachoImports::max_callee_const, &cc_slice_count};
  MachoImports::CalleeConstRequest* cc_ptr = cc_n ? &cc_req : nullptr;
  bool fixed_only = false;
  auto n = macho_display_targets(words, count, base, header, file_size, rows, &fixed_only);
  if (!imports.run(header, file_size, rows, n, plan, payload, payload_size, nullptr, {words, count, base},
                   direct_protos, MachoImports::max_direct_dispatch_sites, &direct_proto_count, cc_ptr)) {
    MachoImports::Row callee_rows[kMachoTargets]{};
    const uint32_t cn = macho_callee_stub_rows(header, file_size, callee_rows, kMachoTargets);
    if (!cn ||
        !imports.run(header, file_size, callee_rows, cn, plan, payload, payload_size, nullptr, {words, count, base},
                     nullptr, 0u, nullptr, cc_ptr, true)) {
      if (!imports.run_got_only(header, file_size, plan, payload, payload_size, {words, count, base}, nullptr, cc_ptr))
        return emit();
    }
    n = 0;
  }

  // REG-MACHO-DELETE-BIND: neither a user alias nor a stale symbol callback
  // may inherit an import's type. Never replace a declared prototype.
  auto& ctx = hex::decompiler::get_user_decompile_context();
  const auto names = ctx.name_count, protos = ctx.call_proto_count;
  hex::decompiler::CallProtoEntry saved[kMachoTargets]{};
  uint32_t indices[kMachoTargets]{};
  constexpr uint8_t inferred = 2, verified = 4;
  // REG-OBJC-SDK-INSTANCE: an explicit ABI or stale symbol at the
  // factory or ARC helper also bars inference at dependent sends.
  if (n <= MachoImports::batch && (flags & HEX_EMIT_FLAG_FOLD_GLOBALS) && !ctx.objc_c_syntax) {
    bool trusted[MachoImports::batch]{};
    for (uint32_t i = 0; i < n; ++i) {
      const auto& row = rows[i];
      if (!row.length || !row.strong_objc) continue;
      const auto* old = ctx.lookup_name(row.target);
      const auto* p = ctx.lookup_call_proto(row.target);
      if (p && (p->proto_flags != inferred || p->leaf_evidence)) continue;
      if (!row.selector) trusted[i] = !old || hex::StringView(old) == imports.symbol(row);
      else if (p && old) {
        constexpr char prefix[] = "_objc_msgSend$";
        const auto len = sizeof(prefix) - 1;
        trusted[i] = hex::StringView(old).size() == len + row.length &&
                     hex::StringView(old, len) == prefix &&
                     hex::StringView(old + len) == hex::StringView(row.selector, row.length);
      }
    }
    imports.instance_methods(rows, n, {words, count, base}, trusted);
  }
  bool arc_trusted[kMachoTargets]{};
  for (uint32_t i = 0; i < n; ++i) {
    const uint64_t arc_va = rows[i].arc_helper_va;
    if (!arc_va) { arc_trusted[i] = true; continue; }
    const auto* ap = ctx.lookup_call_proto(arc_va);
    if (ap && (ap->proto_flags != inferred || ap->leaf_evidence)) continue;
    const auto* an = ctx.lookup_name(arc_va);
    if (an && hex::StringView(an) != "_objc_retainAutoreleasedReturnValue" &&
        hex::StringView(an) != "_objc_retain") continue;
    arc_trusted[i] = true;
  }
  bool added[kMachoTargets]{};
  bool allow_shuf = true;
  const auto refined = [&]() {
    uint32_t changed = 0;
    uint32_t named_stubs[kMachoTargets]{}, named_count = 0;
    bool use_darwin = false;
    bool installed = true;
    for (uint32_t i = 0; i < n; ++i) {
      // REG-MACHO-MIXED-CALL (wasm-first-migration): a local function
      // or a stub with missing evidence must retain its own call context.
      if (!rows[i].length) continue;
      const auto va = rows[i].target;
      const auto* old = ctx.lookup_name(va);
      if (rows[i].selector) {
        // REG-MACHO-SELECTOR-SLOT: an X1 load identifies the dispatch
        // name only. Preserve external annotations and dynamic ABI loss.
        constexpr char prefix[] = "_objc_msgSend$";
        char label[sizeof(prefix) + 96]{};
        const auto len = uint32_t(sizeof(prefix) - 1 + rows[i].length);
        hex::mem_copy(label, prefix, sizeof(prefix) - 1);
        hex::mem_copy(label + sizeof(prefix) - 1, rows[i].selector, rows[i].length);
        const auto sel = hex::decompiler::ir::objc_msgsend_stub_selector({label, len});
        if (sel.empty()) continue;
        const auto* proto = ctx.lookup_call_proto(va);
        // REG-OBJC-SDK-CLASS: the classref and SDK declaration prove the
        // argument kinds only for this emission. Never override a user ABI.
        if ((rows[i].class_argc || rows[i].instance_argc) && arc_trusted[i] &&
            (flags & HEX_EMIT_FLAG_FOLD_GLOBALS) && !ctx.objc_c_syntax &&
            old && hex::StringView(old) == hex::StringView(label, len) &&
            proto && proto->proto_flags == inferred && !proto->leaf_evidence) {
          using namespace hex_known_sigs;
          const auto instance = rows[i].instance_argc;
          const auto argc = instance ? instance : rows[i].class_argc;
          uint8_t default_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS] = {
              PK_PTR, PK_PTR, rows[i].class_argc == 3 ? PK_SIZE : PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR};
          const uint8_t* kinds = (!instance && rows[i].objc_ret_kind) ? rows[i].objc_arg_kinds : default_kinds;
          const uint8_t ret_kind = instance ? RET_VOID : (rows[i].objc_ret_kind ? rows[i].objc_ret_kind : RET_PTR);
          const uint8_t pflags = instance ? 0u : rows[i].objc_proto_flags;
          const auto* entry = ctx.lookup_name_entry(va);
          if (!entry || argc < 2 || argc > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) continue;
          indices[changed] = uint32_t(proto - ctx.call_protos);
          saved[changed++] = *proto;
          if (ctx.add_call_proto(va, argc, ret_kind, pflags, kinds, argc) != HEX_OK) continue;
          if (!entry->supplies_x1) {
            const auto index = uint32_t(entry - ctx.names);
            named_stubs[named_count++] = index;
            ctx.names[index].supplies_x1 = true;
          }
          added[i] = true;
          continue;
        }
        if (old || proto) {
          // REG-OBJC-STUB-X1 (wasm-first-migration): a matching
          // declaration describes the method *after* the stub loads X1.
          // Preserve the original name and prototype. Only the chained
          // X1 and X16 loads establish the stub's own selector input.
          if (!old || !proto || proto->leaf_evidence ||
              hex::StringView(old) != hex::StringView(label, len)) continue;
          using namespace hex_known_sigs;
          const bool boolean = proto->proto_flags == 8u && proto->ret_kind == RET_UINT;
          if (!boolean && (proto->proto_flags || (proto->ret_kind != RET_PTR && proto->ret_kind != RET_VOID)))
            continue;
          uint32_t argc = 2;
          for (size_t k = 0; k < sel.size(); ++k) argc += sel[k] == ':';
          if (argc != proto->arg_count || argc > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) continue;
          bool pointers = true;
          for (uint32_t k = 0; k < argc; ++k) pointers &= proto->arg_kinds[k] == PK_PTR;
          if (!pointers) continue;
          const auto* entry = ctx.lookup_name_entry(va);
          if (entry && !entry->supplies_x1) {
            const auto index = uint32_t(entry - ctx.names);
            named_stubs[named_count++] = index;
            ctx.names[index].supplies_x1 = true;
          }
          continue;
        }
        // Preserve plain C syntax even if ObjC projection cannot represent
        // this call. Include the VA so flattened ':' and '_' cannot collide.
        char id[128] = "objc_";
        uint32_t used = 5;
        for (unsigned i = 16; i; --i)
          id[used++] = "0123456789ABCDEF"[(va >> ((i - 1) * 4)) & 15];
        id[used++] = '_';
        for (size_t i = 0; i < sel.size(); ++i) id[used++] = sel[i] == ':' ? '_' : sel[i];
        if (ctx.add_name(va, id, used) == HEX_OK) {
          auto& entry = ctx.names[ctx.name_count - 1];
          added[i] = true;
          entry.supplies_x1 = true;
          entry.nullary_selector = sel.find(':') == hex::StringView::npos;
          // REG-OBJC-ARRAY-CLASS: for a verified zero-argument class
          // method the plain C stub consumes only X0. It reloads X1.
          if ((rows[i].class_argc == 2 || rows[i].plain_nullary) && rows[i].strong_objc &&
              arc_trusted[i] && entry.nullary_selector &&
              (flags & HEX_EMIT_FLAG_FOLD_GLOBALS)) {
            const uint8_t arg = hex_known_sigs::PK_PTR;
            const uint8_t ret_kind = rows[i].objc_ret_kind ? rows[i].objc_ret_kind : hex_known_sigs::RET_PTR;
            const uint8_t pflags = rows[i].objc_ret_kind ? rows[i].objc_proto_flags : 0u;
            if (ctx.add_call_proto(va, 1, ret_kind, pflags, &arg, 1) != HEX_OK)
              installed = false;
          } else if (((rows[i].class_argc >= 3 && rows[i].objc_ret_kind) || rows[i].instance_argc >= 3) &&
                     rows[i].strong_objc && arc_trusted[i] &&
                     !entry.nullary_selector &&
                     (flags & HEX_EMIT_FLAG_FOLD_GLOBALS) && !ctx.objc_c_syntax) {
            using namespace hex_known_sigs;
            const auto instance = rows[i].instance_argc;
            const auto argc = instance ? instance : rows[i].class_argc;
            uint8_t default_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS] = {
                PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR};
            const uint8_t* kinds = (!instance && rows[i].objc_ret_kind) ? rows[i].objc_arg_kinds : default_kinds;
            const uint8_t ret_kind = instance ? RET_VOID : rows[i].objc_ret_kind;
            const uint8_t pflags = instance ? 0u : rows[i].objc_proto_flags;
            if (argc >= 3 && argc <= HEX_USER_CTX_MAX_CALL_PROTO_ARGS) {
              if (ctx.add_call_proto(va, argc, ret_kind, pflags, kinds, argc) != HEX_OK)
                installed = false;
            }
          }
        }
        continue;
      }
      const auto sym = imports.symbol(rows[i]);
      // REG-MACHO-BR-IMPORTS: resolving ___stack_chk_fail in fixture
      // 4932 changed SSA leaders and lost 240 conditions. Use exactly the
      // SSA terminator predicate. Do not change the session ABI for printf.
      if (fixed_only && (rows[i].format_arg ||
          hex::decompiler::ir::is_known_noreturn_symbol(sym.data(), rows[i].length))) continue;
      if (old && hex::StringView(old) != sym) continue;
      const bool format = rows[i].format_arg != 0;
      if (format && hex_engine_decompile_get_abi_profile() == 2u) continue;
      uint32_t index = ctx.call_proto_count;
      if (const auto* p = ctx.lookup_call_proto(va)) {
        index = uint32_t(p - ctx.call_protos);
        if (p->proto_flags != inferred || p->leaf_evidence) continue;
        indices[changed] = index;
        saved[changed++] = *p;
      }
      // REG-MACHO-PRINTF: keep this call-specific evidence private to
      // this emission. The external prototype API cannot assert a literal.
      using namespace hex_known_sigs;
      const uint8_t kinds[] = {PK_PTR, PK_PTR, rows[i].format_arg == 'd' ? PK_INT : PK_PTR};
      if ((!old && ctx.add_name(va, sym.data(), sym.size()) != HEX_OK) ||
          (format ? ctx.add_call_proto(va, 3, RET_INT, 1, kinds, 3)
                  : ctx.add_call_proto(va, 0, RET_UINT64, inferred | verified, nullptr, 0)) != HEX_OK) {
        installed = false;
        break;
      }
      if (format) {
        ctx.call_protos[index].verified_printf = true;
        use_darwin = true;
      }
      added[i] = true;
    }
    // Resolve verified import-stub targets behind pure register-shuffle outlined
    // tail-call thunks (e.g. `fmov d0..d3, d8..d11; b _CGRectGetMinX`) so that
    // inlining the thunk in SSA immediately finds the target's verified prototype.
    if (allow_shuf && installed && imports.stubs_va() && imports.stubs_size() >= 12u &&
        g_default_decomp_session.callee_code.count > 0u) {
      const uint64_t sb = imports.stubs_va();
      const uint64_t se = sb + imports.stubs_size();
      const auto& cc = g_default_decomp_session.callee_code;
      uint64_t added_shuf[16]{};
      uint32_t added_shuf_cnt = 0u;
      for (uint32_t wi = 0u; wi < count && added_shuf_cnt < 16u; ++wi) {
        const uint32_t w = words[wi];
        if ((w & 0x7C000000u) != 0x14000000u) continue;
        const int32_t imm26 = static_cast<int32_t>((w & 0x03FFFFFFu) << 6u) >> 4;
        const uint64_t t = base + static_cast<uint64_t>(wi) * 4u + static_cast<int64_t>(imm26);
        if (t >= sb && t < se) continue;
        const uint32_t* tw = nullptr;
        uint32_t tc = 0u;
        uint64_t tbase = 0ULL;
        for (uint32_t ri = 0u; ri < cc.count; ++ri) {
          const auto& reg = cc.regions[ri];
          if (reg.words && reg.count && t >= reg.va && t < reg.va + static_cast<uint64_t>(reg.count) * 4ULL &&
              ((t - reg.va) & 3ULL) == 0ULL) {
            const uint32_t off_w = static_cast<uint32_t>((t - reg.va) >> 2u);
            tw = reg.words + off_w;
            tc = reg.count - off_w;
            tbase = t;
            break;
          }
        }
        if (!tw || tc < 2u) continue;
        uint64_t final_stub = 0ULL;
        uint32_t mcnt = 0u;
        for (uint32_t k = 0u; k < tc && k <= 8u; ++k) {
          hex::decompiler::ir::DecInsn dk{};
          if (!hex::decompiler::ir::decode_arm64_for_lifting(tw[k], tbase + static_cast<uint64_t>(k) * 4ULL, tbase, 9u, &dk)) break;
          if (dk.kind == hex::decompiler::ir::DEC_B || dk.kind == hex::decompiler::ir::DEC_B_TAIL) {
            if (mcnt > 0u) final_stub = dk.target_addr;
            break;
          }
          if (mcnt >= 8u) break;
          if ((dk.kind == hex::decompiler::ir::DEC_FP_MOV && dk.subop == hex::decompiler::ir::FP_MOV_REG && dk.rd < 8u && dk.rn < 32u) ||
              ((tw[k] & 0x7FE0FFE0u) == 0x2A0003E0u && (tw[k] & 31u) < 8u && ((tw[k] >> 16u) & 31u) < 31u)) {
            ++mcnt;
            continue;
          }
          break;
        }
        if (final_stub < sb || final_stub >= se) continue;
        bool seen = false;
        for (uint32_t si = 0u; si < added_shuf_cnt; ++si) if (added_shuf[si] == final_stub) { seen = true; break; }
        if (seen || ctx.lookup_name(final_stub) != nullptr) continue;
        hex::StringView sym{};
        if (!imports.resolve_stub_symbol(final_stub, &sym) || sym.empty() || sym.size() >= 192u) continue;
        if (fixed_only && hex::decompiler::ir::is_known_noreturn_symbol(sym.data(), static_cast<uint32_t>(sym.size()))) continue;
        char sbuf[192]{};
        hex::mem_copy(sbuf, sym.data(), sym.size());
        sbuf[sym.size()] = 0;
        hex::abi::CallPrototype tmp_proto{};
        hex::abi::TypeDesc tmp_args[8]{};
        if (!hex::decompiler::passes::resolve_known_library_call_proto(sbuf, &tmp_proto, tmp_args, 8u, true) ||
            tmp_proto.variadic || !tmp_proto.has_args) continue;
        if (ctx.add_name(final_stub, sym.data(), sym.size()) == HEX_OK) {
          ctx.add_call_proto(final_stub, 0, hex_known_sigs::RET_UINT64, inferred | verified, nullptr, 0);
          added_shuf[added_shuf_cnt++] = final_stub;
        }
      }
    }
    // REG-MACHO-DELETE-BIND: RET and B __ZdlPv can disagree about X0.
    // A rejected refinement must leave the original partial display intact.
    // An unconfigured session defaults to AAPCS64. The verified libSystem
    // call requires Darwin stack varargs only during this Mach-O emission.
    uint64_t chkstk_pcs[256]{};
    uint32_t chkstk_count = imports.collect_got_chkstk_blr({words, count, base}, chkstk_pcs, 256u);
    {
      const auto& cc = g_default_decomp_session.callee_code;
      for (uint32_t ri = 0u; ri < cc.count && chkstk_count < 256u; ++ri) {
        const auto& reg = cc.regions[ri];
        if (!reg.words || !reg.count) continue;
        uint64_t tmp_pcs[64]{};
        const uint32_t added_n = imports.collect_got_chkstk_blr({reg.words, reg.count, reg.va}, tmp_pcs, 64u);
        for (uint32_t ai = 0u; ai < added_n && chkstk_count < 256u; ++ai) {
          bool dup = false;
          for (uint32_t ci = 0u; ci < chkstk_count; ++ci) {
            if (chkstk_pcs[ci] == tmp_pcs[ai]) { dup = true; break; }
          }
          if (!dup) chkstk_pcs[chkstk_count++] = tmp_pcs[ai];
        }
      }
    }
    const uint64_t* prev_chkstk_pcs = ctx.chkstk_blr_pcs;
    const uint32_t prev_chkstk_count = ctx.chkstk_blr_count;
    if (chkstk_count) {
      ctx.chkstk_blr_pcs = chkstk_pcs;
      ctx.chkstk_blr_count = chkstk_count;
    }
    const bool prev_disable_shuf = ctx.disable_outlined_reg_shuffle;
    ctx.disable_outlined_reg_shuffle = !allow_shuf;
    const uint64_t prev_tlv_va = ctx.tlv_vars_va;
    const uint64_t prev_tlv_size = ctx.tlv_vars_size;
    const uint64_t prev_img_base = ctx.macho_image_base;
    if (imports.tlv_vars_size()) {
      ctx.tlv_vars_va = imports.tlv_vars_va();
      ctx.tlv_vars_size = imports.tlv_vars_size();
    }
    if (imports.image_base() != 0ULL) {
      ctx.macho_image_base = imports.image_base();
    }
    constexpr uint32_t kMaxExtraKnown = 4096u;
    hex::ArenaScope extra_known_scope(g_scratch_arena);
    const auto& callee_code = g_default_decomp_session.callee_code;
    auto* extra_known = (callee_code.count && imports.stubs_va() && imports.stubs_size() >= 12u)
        ? g_scratch_arena.alloc<hex::decompiler::ir::Arm64KnownCallee>(kMaxExtraKnown)
        : nullptr;
    uint32_t extra_known_count = 0u;
    if (extra_known) {
      const uint64_t stub_base = imports.stubs_va();
      const uint64_t stub_end = stub_base + imports.stubs_size();
      const uint32_t stub_count = imports.stubs_size() / 12u;
      const uint32_t bitset_words = (stub_count + 31u) >> 5u;
      auto* stub_seen = hex::arena_alloc_zeroed<uint32_t>(g_scratch_arena, bitset_words ? bitset_words : 1u);
      for (uint32_t ri = 0u; stub_seen && ri <= callee_code.count && extra_known_count < kMaxExtraKnown; ++ri) {
        const uint64_t rva = (ri == 0u) ? base : callee_code.regions[ri - 1u].va;
        const uint32_t* rwords = (ri == 0u) ? words : callee_code.regions[ri - 1u].words;
        const uint32_t rcount = (ri == 0u) ? count : callee_code.regions[ri - 1u].count;
        if (!rwords || !rcount) continue;
        for (uint32_t wi = 0u; wi < rcount && extra_known_count < kMaxExtraKnown; ++wi) {
          const uint32_t w = rwords[wi];
          if ((w & 0x7C000000u) != 0x14000000u) continue;
          const int32_t imm26 = static_cast<int32_t>((w & 0x03FFFFFFu) << 6u) >> 4;
          const uint64_t t = rva + static_cast<uint64_t>(wi) * 4u + static_cast<int64_t>(imm26);
          if (t < stub_base || t >= stub_end) continue;
          const uint64_t delta = t - stub_base;
          if ((delta % 12u) != 0u) continue;
          const uint32_t si = static_cast<uint32_t>(delta / 12u);
          if (si >= stub_count) continue;
          if ((stub_seen[si >> 5u] & (1u << (si & 31u))) != 0u) continue;
          stub_seen[si >> 5u] |= (1u << (si & 31u));
          hex::StringView sym{};
          if (!imports.resolve_stub_symbol(t, &sym) || sym.empty() || sym.size() >= 192u) continue;
          char sym_buf[192]{};
          hex::mem_copy(sym_buf, sym.data(), sym.size());
          sym_buf[sym.size()] = '\0';
          const uint32_t abi_prof = hex_engine_decompile_get_abi_profile();
          if (abi_prof == 1u || abi_prof == 2u) {
            uint64_t dv_reads = 0u;
            uint64_t dv_written = 1ULL;
            if (sym == "_printf") dv_reads = 0x1ULL;
            else if (sym == "_NSLog") { dv_reads = 0x1ULL; dv_written = 0ULL; }
            else if (sym == "_fprintf" || sym == "_sprintf" || sym == "_sscanf" || sym == "_asprintf") dv_reads = 0x3ULL;
            else if (sym == "_snprintf") dv_reads = 0x7ULL;
            if (dv_reads != 0u) {
              extra_known[extra_known_count++] =
                  hex::decompiler::ir::Arm64KnownCallee{t, dv_reads, dv_written, false, 0u, true};
              continue;
            }
          }
          hex::abi::CallPrototype proto{};
          hex::abi::TypeDesc arg_buf[8]{};
          if (!hex::decompiler::passes::resolve_known_library_call_proto(
                  sym_buf, &proto, arg_buf, 8u, true)) {
            const hex_known_sigs::KnownSig* ks =
                hex_known_sigs::lookup(sym_buf, static_cast<uint32_t>(sym.size()));
            if (!ks || (ks->flags & 1u) != 0u || (ks->flags & 2u) == 0u ||
                ks->ret == hex_known_sigs::RET_NONE || ks->param_count > 8u) continue;
            uint64_t rmask = 0u;
            uint32_t gp_i = 0u, fp_i = 0u;
            bool ok = true;
            for (uint32_t a = 0u; a < ks->param_count; ++a) {
              const uint8_t pk = ks->params[a];
              if (pk == hex_known_sigs::PK_NONE) { ok = false; break; }
              if (pk == hex_known_sigs::PK_DOUBLE || pk == hex_known_sigs::PK_FLOAT) {
                if (fp_i >= 8u) { ok = false; break; }
                rmask |= 1ULL << (32u + fp_i++);
              } else {
                if (gp_i >= 8u) { ok = false; break; }
                rmask |= 1ULL << gp_i++;
              }
            }
            if (!ok) continue;
            const bool is_nr = hex::decompiler::ir::is_known_noreturn_symbol(
                sym_buf, static_cast<uint32_t>(sym.size()));
            uint64_t wmask = 0u;
            uint8_t v0_bits = 0u;
            if (!is_nr) {
              if (ks->ret == hex_known_sigs::RET_FLOAT) { wmask = 1ULL << 32u; v0_bits = 1u; }
              else if (ks->ret == hex_known_sigs::RET_DOUBLE) { wmask = 1ULL << 32u; v0_bits = 2u; }
              else if (ks->ret != hex_known_sigs::RET_VOID) { wmask = 1ULL; }
            }
            const bool wx0 = (sym == "_memcpy" || sym == "memcpy" || sym == "_memmove" || sym == "memmove" ||
                              sym == "_memset" || sym == "memset" || sym == "_bzero" || sym == "bzero");
            extra_known[extra_known_count++] =
                hex::decompiler::ir::Arm64KnownCallee{t, rmask, wmask, is_nr, v0_bits, false, wx0};
            continue;
          }
          const bool is_nr = hex::decompiler::ir::is_known_noreturn_symbol(
              sym_buf, static_cast<uint32_t>(sym.size()));
          const bool ret_is_void = proto.ret.type_name && hex::StringView(proto.ret.type_name) == "void";
          const bool arg_only_lib = proto.library_proto && proto.has_args && !proto.has_return;
          if (proto.variadic ||
              (!proto.has_args && proto.arg_count > 0u) ||
              (!proto.has_return && !is_nr && !ret_is_void && !proto.ret.indirect_result && !arg_only_lib) ||
              proto.arg_count > 8u) continue;
          uint64_t rmask = 0u;
          uint32_t gp_i = 0u, fp_i = 0u;
          bool ok = true;
          for (uint32_t a = 0u; a < proto.arg_count; ++a) {
            const auto& ad = proto.args[a];
            if (!ad.type_name || !ad.type_name[0] ||
                ad.swift_role != hex::abi::SwiftParamRole::NONE) { ok = false; break; }
            const hex::StringView tn(ad.type_name);
            if (ad.is_vector == hex::abi::TriBool::TRUE_VAL || tn == "double" || tn == "float") {
              if (fp_i >= 8u) { ok = false; break; }
              rmask |= 1ULL << (32u + fp_i++);
            } else {
              if (gp_i >= 8u) { ok = false; break; }
              rmask |= 1ULL << gp_i++;
            }
          }
          if (!ok) continue;
          if (proto.ret.indirect_result) rmask |= (1ULL << 8u);
          uint64_t wmask = 0u;
          uint8_t v0_bits = 0u;
          if (!is_nr && !proto.ret.indirect_result && proto.ret.type_name) {
            const hex::StringView rn(proto.ret.type_name);
            if (rn == "float") { wmask = 1ULL << 32u; v0_bits = 1u; }
            else if (rn == "double") { wmask = 1ULL << 32u; v0_bits = 2u; }
            else if (proto.ret.is_hfa == hex::abi::TriBool::TRUE_VAL &&
                     proto.ret.member_count >= 1u && proto.ret.member_count <= 4u) {
              wmask = ((1ULL << proto.ret.member_count) - 1ULL) << 32u;
              if (proto.ret.member_count == 1u && proto.ret.members) {
                if (proto.ret.members[0].bits == 32u) v0_bits = 1u;
                else if (proto.ret.members[0].bits == 64u) v0_bits = 2u;
              }
            }
            else if (proto.ret.is_aggregate == hex::abi::TriBool::TRUE_VAL &&
                     proto.ret.bits == 128u && proto.ret.is_hfa != hex::abi::TriBool::TRUE_VAL) {
              wmask = 3ULL;
            }
            else if (rn != "void") wmask = 1ULL;
          } else if (arg_only_lib && !is_nr && !proto.ret.indirect_result) {
            if (sym == "_swift_getSingletonMetadata" || sym == "_swift_getGenericMetadata" || sym == "_$sSaMa" ||
                sym == "_$sSqMa" || sym == "_$sSDMa" || sym == "_swift_updateClassMetadata2" ||
                sym == "_$s10Foundation3URLVMa" || sym == "_$s8Dispatch0A3QoSVMa" ||
                sym == "_$s10Foundation4DateVMa" || sym == "_$s8Dispatch0A13WorkItemFlagsVMa" ||
                sym == "_$s10Foundation10URLRequestVMa" ||
                sym == "_$sSo17OS_dispatch_queueC8DispatchE20AutoreleaseFrequencyOMa" ||
                sym == "_$sSo17OS_dispatch_queueC8DispatchE10AttributesVMa" ||
                sym == "_$s10Foundation11JSONEncoderCMa" || sym == "_$ss25FloatingPointRoundingRuleOMa" ||
                sym == "_$s10Foundation4UUIDVMa" || sym == "_$s10Foundation11JSONDecoderCMa" ||
                sym == "_$sSS10FoundationE8EncodingVMa" || sym == "_$s9CryptoKit0aB5ErrorOMa" ||
                sym == "_$s8Dispatch0A4TimeVMa" || sym == "_$s7Network13NWPathMonitorCMa" ||
                sym == "_$s10Foundation12CharacterSetVMa" || sym == "_$s10Foundation6LocaleVMa" ||
                sym == "_$sScMMa" ||
                sym == "_swift_allocError" || sym == "_swift_getAssociatedTypeWitness") {
              wmask = 3ULL;
            } else if (sym == "_$ss27_stringCompareWithSmolCheck__9expectingSbs11_StringGutsV_ADs01_G16ComparisonResultOtF") {
              wmask = 1ULL;
            } else {
              continue;
            }
          }
          const bool wx0 = (sym == "_memcpy" || sym == "memcpy" || sym == "_memmove" || sym == "memmove" ||
                            sym == "_memset" || sym == "memset" || sym == "_bzero" || sym == "bzero");
          extra_known[extra_known_count++] = hex::decompiler::ir::Arm64KnownCallee{t, rmask, wmask, is_nr, v0_bits, false, wx0};
        }
      }
    }
    const void* prev_extra_known = ctx.extra_known_callees;
    const uint32_t prev_extra_known_count = ctx.extra_known_callee_count;
    if (extra_known_count) {
      ctx.extra_known_callees = extra_known;
      ctx.extra_known_callee_count = extra_known_count;
    }
    hex::decompiler::ir::Arm64RodataRegion callee_ro[MachoImports::max_callee_const]{};
    for (uint32_t ci = 0u; ci < cc_slice_count; ++ci) {
      callee_ro[ci] = {cc_slices[ci].va, cc_slices[ci].bytes, cc_slices[ci].size};
    }
    const void* prev_callee_ro = ctx.callee_rodata;
    const uint32_t prev_callee_ro_count = ctx.callee_rodata_count;
    if (cc_slice_count) {
      ctx.callee_rodata = callee_ro;
      ctx.callee_rodata_count = cc_slice_count;
    }
    hex::decompiler::UserDecompileContext::ObjcCallSiteProto site_protos[MachoImports::max_direct_dispatch_sites]{};
    uint32_t site_proto_count = 0u;
    if (direct_proto_count && (flags & HEX_EMIT_FLAG_FOLD_GLOBALS) && !ctx.objc_c_syntax) {
      for (uint32_t di = 0u; di < direct_proto_count; ++di) {
        const auto& dp = direct_protos[di];
        if (!dp.argc || dp.argc > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) continue;
        auto& sp = site_protos[site_proto_count++];
        sp.pc = dp.pc;
        sp.arg_count = dp.argc;
        sp.ret_kind = dp.ret_kind;
        sp.proto_flags = dp.proto_flags;
        sp.is_verified_nslog = dp.is_verified_nslog;
        for (uint32_t k = 0u; k < dp.argc; ++k) sp.arg_kinds[k] = dp.arg_kinds[k];
        if (dp.is_verified_nslog && dp.argc >= 2u && hex_engine_decompile_get_abi_profile() != 2u) use_darwin = true;
        if (!ctx.lookup_name(dp.target)) {
          const char* sym_name = dp.is_verified_nslog ? "_NSLog"
                                 : (dp.is_super2 ? "_objc_msgSendSuper2" : "_objc_msgSend");
          const uint32_t sym_len = dp.is_verified_nslog ? 6u : (dp.is_super2 ? 19u : 13u);
          ctx.add_name(dp.target, sym_name, sym_len);
        }
      }
    }
    const auto* prev_objc_site_protos = ctx.objc_callsite_protos;
    const uint32_t prev_objc_site_proto_count = ctx.objc_callsite_proto_count;
    if (site_proto_count) {
      ctx.objc_callsite_protos = site_protos;
      ctx.objc_callsite_proto_count = site_proto_count;
    }
    const auto* previous = g_default_decomp_session.abi;
    if (use_darwin && !previous) g_default_decomp_session.abi = &kDarwinProfile;
    const auto status = installed ? emit() : HEX_ERR_UNSUPPORTED;
    g_default_decomp_session.abi = previous;
    ctx.objc_callsite_protos = prev_objc_site_protos;
    ctx.objc_callsite_proto_count = prev_objc_site_proto_count;
    ctx.callee_rodata = prev_callee_ro;
    ctx.callee_rodata_count = prev_callee_ro_count;
    ctx.extra_known_callees = prev_extra_known;
    ctx.extra_known_callee_count = prev_extra_known_count;
    ctx.chkstk_blr_pcs = prev_chkstk_pcs;
    ctx.chkstk_blr_count = prev_chkstk_count;
    ctx.disable_outlined_reg_shuffle = prev_disable_shuf;
    ctx.tlv_vars_va = prev_tlv_va;
    ctx.tlv_vars_size = prev_tlv_size;
    ctx.macho_image_base = prev_img_base;
    for (uint32_t i = 0; i < named_count; ++i) ctx.names[named_stubs[i]].supplies_x1 = false;
    ctx.name_count = names;
    ctx.call_proto_count = protos;
    for (uint32_t i = 0; i < changed; ++i) ctx.call_protos[indices[i]] = saved[i];
    return status;
  };
  auto status = refined();
  if (status != HEX_OK && allow_shuf) {
    allow_shuf = false;
    status = refined();
  }
  if (status != HEX_OK) {
    // REG-MACHO-FP-RETRY (wasm-first-migration): in fixture 4921 the
    // D0 return of CACurrentMediaTime rejects the combined refinement.
    // Retry once from the original context, retaining unrelated selectors
    // and GP imports. Do not discard an existing user name or prototype.
    bool skip_fp = false, keep = false;
    for (uint32_t i = 0; i < n; ++i) {
      if (!added[i]) continue;
      hex::abi::CallPrototype proto{};
      hex::abi::TypeDesc args[8]{};
      if (!rows[i].selector && hex::decompiler::passes::resolve_known_library_call_proto(
              imports.symbol(rows[i]).data(), &proto, args, 8, true) && proto.has_return &&
          ((proto.ret.type_name && (hex::StringView(proto.ret.type_name) == "double" ||
                                    hex::StringView(proto.ret.type_name) == "float")) ||
           (proto.ret.is_hfa == hex::abi::TriBool::TRUE_VAL &&
            proto.ret.member_count >= 2u && proto.ret.member_count <= 4u))) {
        rows[i].length = 0;
        skip_fp = true;
      } else {
        keep = true;
      }
    }
    if (skip_fp && keep) status = refined();
  }
  if (status != HEX_OK) {
    // REG-MACHO-OBJC-RETRY: if a non-nullary ObjC protocol prototype (e.g.
    // countByEnumeratingWithState:objects:count: in 0x1016a573c) triggers a
    // backend CLOBBER_FULL rejection on X1, drop only that prototype and retry
    // so unrelated import-stub and selector resolutions are preserved.
    bool dropped = false;
    for (uint32_t i = 0; i < n; ++i) {
      if (!rows[i].selector || !rows[i].objc_ret_kind || rows[i].class_argc < 3 ||
          rows[i].instance_argc) continue;
      rows[i].class_argc = 0;
      rows[i].objc_ret_kind = 0;
      rows[i].objc_proto_flags = 0;
      dropped = true;
    }
    if (dropped) status = refined();
  }
  return status == HEX_OK ? status : emit();
}

// Filter provisional (VA, byte count including NUL) pairs against whole
// records of one symbol or relocation table. Zero length means rejected.
HEX_WASM_EXPORT("hex_engine_elf_display_filter")
HexStatus hex_engine_elf_display_filter(const uint8_t* bytes, uint32_t size, uint32_t kind,
                                        uint64_t* spans, uint32_t count) {
  ensure_initialized();
  if (!count || count > 512u || !size || size > 49152u || (reinterpret_cast<uintptr_t>(spans) & 7u) ||
      !live_display_input(bytes, size) || !live_display_input(spans, count * 16u)) return HEX_ERR_INVALID_ARG;
  return hex::decompiler::ir::ElfDisplayStrings::filter_table(kind, bytes, size, spans, count)
      ? HEX_OK : HEX_ERR_INVALID_ARG;
}

// Batch for legacy global_ references and line notes. On return each
// input VA is replaced with a packed offset and byte length. Sparse
// results are provisional until every planned filter has completed.
// Optional uses contains one NUL-terminated context per candidate.
HEX_WASM_EXPORT("hex_engine_elf_display_strings")
HexStatus hex_engine_elf_display_strings(
    const uint8_t* image, uint32_t size, uint64_t* addresses, uint32_t count,
    uint64_t file_size, void* windows, const char* uses, uint32_t use_bytes) {
  ensure_initialized();
  using namespace hex::decompiler::ir;
  if (!count || count > ElfDisplayStrings::max_notes || (reinterpret_cast<uintptr_t>(addresses) & 7u) ||
      !live_display_input(image, size) || !live_display_input(addresses, count * 8u) ||
      (use_bytes && (use_bytes > 131072u || !live_display_input(uses, use_bytes)))) return HEX_ERR_INVALID_ARG;
  auto* ranges = static_cast<ElfDisplayRanges*>(windows);
  if (ranges) {
    if ((reinterpret_cast<uintptr_t>(ranges) & 7u) || !live_display_input(ranges, sizeof(*ranges)) ||
        ranges->have > ElfDisplayRanges::capacity) return HEX_ERR_INVALID_ARG;
    ranges->want = ranges->have;
  }
  ElfDisplayStrings strings({image, size}, file_size, ranges);
  if (!strings.valid()) return ranges && ranges->want > ranges->have ? HEX_OK : HEX_ERR_UNSUPPORTED;
  uint64_t out[ElfDisplayStrings::max_notes]{};
  uint64_t spans[2u * ElfDisplayStrings::max_notes]{};
  uint32_t pos = 0;
  for (uint32_t i = 0; i < count; ++i) {
    hex::StringView use;
    if (use_bytes) {
      const uint32_t start = pos;
      while (pos < use_bytes && uses[pos]) ++pos;
      if (pos == use_bytes) return HEX_ERR_INVALID_ARG;
      use = {uses + start, pos - start};
      ++pos;
    }
    const auto text = strings.at(addresses[i], /*for_notes=*/true, use);
    if (!text.empty()) {
      const auto offset = reinterpret_cast<const uint8_t*>(text.data()) - image;
      out[i] = (uint64_t{text.size()} << 32u) | static_cast<uint32_t>(offset);
      spans[i * 2u] = addresses[i];
      spans[i * 2u + 1u] = text.size() + 1u;
    }
  }
  if (!strings.check_tables(spans, count)) return HEX_ERR_RESOURCE_LIMIT;
  for (uint32_t i = 0; i < count; ++i) addresses[i] = spans[i * 2u + 1u] ? out[i] : 0u;
  return HEX_OK;
}

// Borrow a small linked image for the interactive AST projection only.
// The span does not persist across decompiles or scratch resets.
HEX_WASM_EXPORT("hex_engine_decompile_arm64_elf_display")
HexStatus hex_engine_decompile_arm64_elf_display(
    const uint32_t* words, uint32_t word_count, uint64_t base_addr,
    const char* func_name_utf8, uint32_t func_name_len, uint32_t emit_flags,
    const uint8_t* image, uint32_t size) {
  ensure_initialized();
  if (size <= 1024u * 1024u && live_display_input(image, size)) {
    g_default_decomp_session.display_elf = {image, size};
  }
  const HexStatus rc = hex_engine_decompile_arm64(
      words, word_count, base_addr, func_name_utf8, func_name_len, emit_flags);
  g_default_decomp_session.display_elf = {};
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

HEX_WASM_EXPORT("hex_engine_decompile_get_uncertain_call_pc")
uint64_t hex_engine_decompile_get_uncertain_call_pc(void) {
  return g_default_decomp_session.result.uncertain_call_pc;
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
  return (g_default_decomp_session.result.last_tier == HEX_DECOMP_TIER_PASS_IR_PIPELINE) ? 1u : 0u;
}

HEX_WASM_EXPORT("hex_engine_user_ctx_infer_arm64_leaf")
HexStatus hex_engine_user_ctx_infer_arm64_leaf(
    uint64_t addr, const uint32_t* words, uint32_t word_count) {
  if (!g_initialized || !addr || (addr & 3u) || !words || !word_count || word_count > 64u ||
      addr > UINT64_MAX - 4u * word_count) return HEX_ERR_INVALID_ARG;
  auto& ctx = hex::decompiler::get_user_decompile_context();
  if (ctx.lookup_call_proto(addr)) return HEX_ERR_UNSUPPORTED;
  hex::ArenaScope scope(g_scratch_arena);
  return hex::decompiler::passes::infer_arm64_leaf_proto(g_scratch_arena, ctx, addr, words, word_count);
}

HEX_WASM_EXPORT("hex_engine_decompile_arm64_ir_v2_probe")
uint32_t hex_engine_decompile_arm64_ir_v2_probe(
    const uint32_t* words, uint32_t n, uint32_t base_lo, uint32_t base_hi) {
  if (!g_initialized) return static_cast<uint32_t>(hex::decompiler::ir::IRV2_DECODE);
  clear_last_output();
  // B10-002: probe(nullptr, 0x100000) must fail at decode before a
  // dynamic lease grows memory. Preserve IR stage precedence for invalid
  // input versus a budget error (wave3-wasm-engine-bridge.test.mjs).
  if (!words || !n) return static_cast<uint32_t>(hex::decompiler::ir::IRV2_DECODE);
  if (n > HEX_ENGINE_MAX_DECOMP_WORDS) return static_cast<uint32_t>(hex::decompiler::ir::IRV2_BUDGET);
  ScopedPageLease scratch_lease{};
  hex::Arena dynamic_scratch_arena;
  bool lease_oom = false;
  hex::Arena* active_emit = select_decomp_emit_arena(n, &lease_oom);
  hex::Arena* active_scratch = (!lease_oom && active_emit)
      ? select_decomp_scratch_arena(n, scratch_lease, dynamic_scratch_arena, &lease_oom)
      : nullptr;
  if (lease_oom || !active_emit || !active_scratch) {
    return static_cast<uint32_t>(hex::decompiler::ir::IRV2_DECODE);
  }
  hex::ArenaScope probe_scratch_scope(*active_scratch);
  hex::decompiler::ir::IrV2Inputs in{};
  in.words = words;
  in.word_count = n;
  in.base_addr = static_cast<uint64_t>(base_lo) | (static_cast<uint64_t>(base_hi) << 32);
  in.abi_variant = hex::decompiler::abi_variant_of(g_default_decomp_session.abi);
  in.swift_abi = g_default_decomp_session.abi ? g_default_decomp_session.abi->swift_abi : false;
  in.user_ctx = g_default_decomp_session.uctx;
  if (g_default_decomp_session.rodata.bytes) {
    in.read_mem = hex::decompiler::RodataSlice::read;
    in.read_mem_user = &g_default_decomp_session.rodata;
  }
  hex::decompiler::ir::IrV2Result res{};
  (void)hex::decompiler::ir::decompile_arm64_ir_v2(*active_emit, *active_scratch, in, &res);
  return static_cast<uint32_t>(res.failed_stage);
}

HEX_WASM_EXPORT("hex_engine_decompile_set_rodata_slice")
void hex_engine_decompile_set_rodata_slice(
    uint32_t va_lo, uint32_t va_hi, const uint8_t* ptr, uint32_t len) {
  // REG-IR-RODATA (test_arm64_general_emit_native): the retired emitter
  // left this export inert, so a bounded LDR/BR lost its out-of-line table.
  ensure_initialized();
  auto& slice = g_default_decomp_session.rodata;
  slice = {};
  const uint64_t va = va_lo | (static_cast<uint64_t>(va_hi) << 32u);
  if (!ptr || !len || len > 256u * 1024u || va > UINT64_MAX - (len - 1u)) return;
  const uintptr_t start = reinterpret_cast<uintptr_t>(g_scratch_arena.base());
  const uintptr_t p = reinterpret_cast<uintptr_t>(ptr);
  if (p < start || len > g_scratch_arena.used() || p - start > g_scratch_arena.used() - len) return;
  slice = {va, ptr, len};
}

HEX_WASM_EXPORT("hex_engine_decompile_clear_rodata_slice")
void hex_engine_decompile_clear_rodata_slice(void) {
  g_default_decomp_session.rodata = {};
}

HEX_WASM_EXPORT("hex_engine_callee_code_map")
HexStatus hex_engine_callee_code_map(uint32_t va_lo, uint32_t va_hi, const uint32_t* words, uint32_t count) {
  ensure_initialized();
  auto& code = g_default_decomp_session.callee_code;
  const uint64_t va = va_lo | (static_cast<uint64_t>(va_hi) << 32u);
  const uintptr_t start = reinterpret_cast<uintptr_t>(g_scratch_arena.base());
  const uintptr_t p = reinterpret_cast<uintptr_t>(words);
  if (!words || !count || (va & 3u) || (p & 3u) || count > g_scratch_arena.used() / 4u ||
      va > UINT64_MAX - (4ULL * count - 1ULL) || p < start ||
      p - start > g_scratch_arena.used() - 4u * static_cast<size_t>(count)) return HEX_ERR_INVALID_ARG;
  if (code.count == hex::decompiler::CalleeCode::kMaxRegions) return HEX_ERR_RESOURCE_LIMIT;
  code.regions[code.count++] = {va, words, count};
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_engine_callee_code_clear")
void hex_engine_callee_code_clear(void) { g_default_decomp_session.callee_code.count = 0u; }

HEX_WASM_EXPORT("hex_engine_callee_code_missing")
uint32_t hex_engine_callee_code_missing(
    const uint32_t* words, uint32_t word_count, uint32_t base_lo, uint32_t base_hi, uint64_t* out, uint32_t cap) {
  ensure_initialized();
  if (!words || !word_count || word_count > HEX_ENGINE_MAX_DECOMP_WORDS || !out || !cap) return 0u;
  hex::ArenaScope scope(g_scratch_arena);
  constexpr uint32_t kMaxTargets = 1024u;
  auto* targets = g_scratch_arena.alloc<uint64_t>(kMaxTargets);
  auto* reads = g_scratch_arena.alloc<hex::decompiler::ir::Arm64CalleeReads>(kMaxTargets);
  if (!targets || !reads) return 0u;
  const uint64_t base = base_lo | (static_cast<uint64_t>(base_hi) << 32u);
  const uint32_t n = hex::decompiler::ir::collect_arm64_direct_targets(words, word_count, base, targets, kMaxTargets);
  const auto& code = g_default_decomp_session.callee_code;
  const auto& ctx = hex::decompiler::get_user_decompile_context();
  hex::decompiler::ir::Arm64KnownCallee* known = nullptr;
  uint32_t known_count = 0u;
  const uint32_t extra_cnt = (ctx.extra_known_callees && ctx.extra_known_callee_count)
                                 ? ctx.extra_known_callee_count
                                 : 0u;
  if (ctx.call_proto_count > 0u || extra_cnt > 0u || ctx.name_count > 0u) {
    constexpr uint8_t kCallProtoInferred = 2u;
    known = g_scratch_arena.alloc<hex::decompiler::ir::Arm64KnownCallee>(
        ctx.call_proto_count + extra_cnt + ctx.name_count);
    if (known) {
      for (uint32_t pi = 0u; pi < ctx.call_proto_count; ++pi) {
        const auto& pe = ctx.call_protos[pi];
        if (!pe.addr || (pe.proto_flags & 1u) != 0u || (pe.proto_flags & kCallProtoInferred) != 0u ||
            pe.verified_printf || pe.ret_kind == hex_known_sigs::RET_NONE ||
            pe.arg_count > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) {
          continue;
        }
        uint64_t rmask = 0u;
        uint32_t gp_i = 0u, fp_i = 0u;
        bool ok = true;
        for (uint32_t a = 0u; a < pe.arg_count; ++a) {
          const uint8_t ak = pe.arg_kinds[a];
          if (ak == hex_known_sigs::PK_NONE) { ok = false; break; }
          if (ak == hex_known_sigs::PK_DOUBLE || ak == hex_known_sigs::PK_FLOAT) {
            if (fp_i >= 8u) { ok = false; break; }
            rmask |= 1ULL << (32u + fp_i++);
          } else {
            if (gp_i >= 8u) { ok = false; break; }
            rmask |= 1ULL << gp_i++;
          }
        }
        if (!ok) continue;
        const char* sym_name = ctx.lookup_name(pe.addr);
        const bool is_nr = sym_name && hex::decompiler::ir::is_known_noreturn_symbol(sym_name, 0u);
        uint64_t wmask = 0u;
        uint8_t v0_bits = 0u;
        if (!is_nr) {
          if (pe.ret_kind == hex_known_sigs::RET_FLOAT) {
            wmask = 1ULL << 32u;
            v0_bits = 1u;
          } else if (pe.ret_kind == hex_known_sigs::RET_DOUBLE) {
            wmask = 1ULL << 32u;
            v0_bits = 2u;
          } else if (pe.ret_kind != hex_known_sigs::RET_VOID) {
            wmask = 1ULL;
          }
        }
        known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{pe.addr, rmask, wmask, is_nr, v0_bits};
      }
      if (extra_cnt > 0u) {
        const auto* extras = static_cast<const hex::decompiler::ir::Arm64KnownCallee*>(ctx.extra_known_callees);
        for (uint32_t ei = 0u; ei < extra_cnt; ++ei) {
          if (!extras[ei].target) continue;
          bool dup = false;
          for (uint32_t ki = 0u; ki < known_count; ++ki) {
            if (known[ki].target == extras[ei].target) { dup = true; break; }
          }
          if (!dup) known[known_count++] = extras[ei];
        }
      }
      for (uint32_t ni = 0u; ni < ctx.name_count; ++ni) {
        const auto& ne = ctx.names[ni];
        if (!ne.addr || !ne.name[0]) continue;
        if (!hex::decompiler::ir::is_known_noreturn_symbol(ne.name, 0u)) continue;
        bool dup = false;
        for (uint32_t ki = 0u; ki < known_count; ++ki) {
          if (known[ki].target == ne.addr) { dup = true; break; }
        }
        if (dup) continue;
        hex::abi::CallPrototype np{};
        hex::abi::TypeDesc nargs[8]{};
        if (!hex::decompiler::passes::resolve_known_library_call_proto(ne.name, &np, nargs, 8u, true)) continue;
        if (np.variadic || np.ret.indirect_result || (!np.has_args && np.arg_count > 0u) || np.arg_count > 8u) continue;
        uint64_t rmask = 0u;
        uint32_t gp_i = 0u, fp_i = 0u;
        bool ok = true;
        for (uint32_t a = 0u; a < np.arg_count; ++a) {
          const auto& ad = np.args[a];
          if (!ad.type_name || !ad.type_name[0] || ad.swift_role != hex::abi::SwiftParamRole::NONE) { ok = false; break; }
          const hex::StringView tn(ad.type_name);
          if (ad.is_vector == hex::abi::TriBool::TRUE_VAL || tn == "double" || tn == "float") {
            if (fp_i >= 8u) { ok = false; break; }
            rmask |= 1ULL << (32u + fp_i++);
          } else {
            if (gp_i >= 8u) { ok = false; break; }
            rmask |= 1ULL << gp_i++;
          }
        }
        if (!ok) continue;
        known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{ne.addr, rmask, 0u, true, 0u};
      }
    }
  }
  const auto* callee_ro = (ctx.callee_rodata && ctx.callee_rodata_count)
      ? static_cast<const hex::decompiler::ir::Arm64RodataRegion*>(ctx.callee_rodata)
      : nullptr;
  const uint32_t callee_ro_n = callee_ro ? ctx.callee_rodata_count : 0u;
  uint32_t missing = 0u;
  if (hex::decompiler::ir::analyze_arm64_callee_reads(
          g_scratch_arena, code.regions, code.count, targets, n, reads, out, cap, &missing,
          known, known_count, callee_ro, callee_ro_n) != HEX_OK) return 0u;
  return missing;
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
