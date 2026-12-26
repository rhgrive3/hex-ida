# hex-ida Unified C++/WASM Engine C ABI Specification

- **ABI Version**: `HEX_ENGINE_ABI_VERSION = 0x00010000` (`hex_engine_version()`, `cpp/src/engine_runtime.hpp`)
- **Distribution Artifact**: `wasm/hex_engine.wasm` & `js/core/hex-engine-wasm.js` (Base64-embedded freestanding `hex_engine.wasm`; current raw/gzip size, export count and import count: [`docs/generated/FACTS.md`](docs/generated/FACTS.md); **0 external imports**, max **64 MiB [1024 pages]**, built via `node scripts/build-wasm.mjs` using `clang++ --target=wasm32 -std=c++20 -O3 -nostdlib -fno-exceptions -fno-rtti -mbulk-memory` + `wasm-opt -O3 --enable-bulk-memory`, zero Emscripten)
- **Host Boundary**: `js/ui/`, `js/ai/`, `js/auth/`, `js/userscript/` MUST access WASM exclusively through `js/core/hex-engine-bridge.js`. `js/core/hex-engine-wasm.js` is a bridge-internal implementation detail and MUST NOT be imported directly from Host layers (enforced by `tests/performance/wave6-release-gates.test.mjs`).

## 1. Error Codes & Decompiler Loss Flags (`cpp/include/hex_abi.hpp`)

### Error Codes (`HexStatus`, `int32_t`)
- `0` (`HEX_OK`): Success
- `1` (`HEX_ERR_INVALID_ARG`): Invalid pointer, size, or argument
- `2` (`HEX_ERR_OOM`): Fixed arena capacity exhausted (fail-closed)
- `3` (`HEX_ERR_RESOURCE_LIMIT`): Budget or safety limit exceeded (fail-closed)
- `4` (`HEX_ERR_UNSUPPORTED`): Unsupported architecture, instruction, or parity gate fallback
- `5` (`HEX_ERR_INTERNAL`): Internal invariant or unexpected state error (fail-closed)

### Decompiler Loss Flags (`uint32_t`, returned by `hex_engine_decompile_get_loss_flags()`)
- `0u` (`HEX_DECOMP_LOSS_NONE`): No semantic loss recorded
- `1u << 0` (`HEX_DECOMP_LOSS_UNRESOLVED_INDIRECT_BRANCH`): Unresolved indirect branch encountered
- `1u << 1` (`HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS`): Call site with unknown argument arity/types
- `1u << 2` (`HEX_DECOMP_LOSS_DROPPED_TAIL_CALL`) includes ARM64 tail calls whose return type could not be established. The displayed body can still contain the call. A caller-inferred argument list alone cannot establish the return type.
- `1u << 3` (`HEX_DECOMP_LOSS_UNSUPPORTED_INSN`): Unsupported instruction encountered during lifting
- `1u << 4` (`HEX_DECOMP_LOSS_INDIRECT_CALL`): Indirect call site emitted without typed argument count (degraded fallback)

## 2. Exported C ABI Surface (`HEX_WASM_EXPORT`)

### Unified Runtime & Runtime Profile (`cpp/src/engine_runtime.hpp`, `cpp/src/engine_runtime.cpp`, `cpp/include/hex_runtime_profile.hpp`)
- `hex_engine_init() -> HexStatus`
- `hex_engine_version() -> uint32_t` (`0x00010000`)
- `hex_engine_scratch_alloc(uint32_t bytes) -> void*`
- `hex_engine_scratch_reset() -> void`
- `hex_engine_decompile_set_abi_profile(uint32_t target_kind) -> HexStatus` and `hex_engine_decompile_get_abi_profile() -> uint32_t`: additive ARM64 ABI-profile exports (0 = AAPCS64, 1 = Darwin ARM64, 2 = Darwin Swift ARM64). Profile state is process-global, persists across decompile/probe calls, and resets on initialization or explicit selection of 0. Invalid profile values are rejected. These exports do not change the existing C ABI signatures; callers requiring them must check availability independently of the existing ABI version.
- `hex_engine_decompile_arm64(const uint32_t* words, uint32_t word_count, uint64_t base_addr, const char* func_name_utf8, uint32_t func_name_len, uint32_t emit_flags) -> HexStatus`
- `hex_engine_decompile_get_text_ptr`, `hex_engine_decompile_get_text_len`, `hex_engine_decompile_get_linemap_ptr`, `hex_engine_decompile_get_linemap_count`, `hex_engine_decompile_get_loss_flags`
- `hex_engine_decompile_set_rodata_slice`, `hex_engine_decompile_clear_rodata_slice`
- `hex_set_runtime_profile`, `hex_get_runtime_profile`, `hex_get_runtime_limits`

#### ARM64 call results and Darwin arguments

For verified library imports, integer and pointer return recovery requires a matching C declaration in the backend. The coarse prototype table alone can misrepresent signedness, for example on `getuid`. A direct `BL` can supply the enclosing function's integer or pointer return type when every reachable return forwards the same type unchanged. The engine checks both the SSA result and the decoded instructions before `RET`. A conversion, an unrelated exit or a user-supplied return type prevents this inference. See `test_verified_bl_returns`.

For Darwin C calls in a verified fixed frame, a scalar `LDR D0` can supply both a register argument and an eight-byte frame store. The call snapshot and store must refer to the same live value. Replay preserves its bits and clears the upper lane of V0. The variadic argument extent remains unknown. See `test_darwin_loaded_d0`.

An explicit Darwin GP argument in the same fixed-frame path may select a 32-bit constant at a control-flow join. Each incoming value must be a live GP word constant in `[0, INT32_MAX]`, so signed and unsigned widening agree on every edge. This rule does not apply to X8 or implicit arguments. See `test_darwin_word_phi`.

#### ARM64 receiver evidence

`hex_engine_user_ctx_set_flags(uint32_t flags, const char* cxx_this_class, uint32_t cxx_this_class_len)` accepts a class name and an optional ARM64 receiver binding. Bit 2 enables the binding. Bits 8–12 hold the X register number. X0–X7 map to `a1`–`a8` and Swift X20 maps to `swift_self`. A missing class or a clear bit 2 leaves this binding inactive. Bits 0 and 1 retain their Objective-C syntax and beginner-mode meanings.

Explicit user bindings and names take precedence. A field name can identify the address of a wider load without determining its width. In that case the display retains the machine access and may annotate its location. Call `hex_engine_user_ctx_reset()` after each function to clear the session's hints.

### Core: Identity, Byte Search & SHA-256 (`cpp/src/core/`)
- Identity: `hex_identity_reset`, `hex_identity_alloc`, `hex_identity_fnv64_bytes`, `hex_identity_digest_utf8`, `hex_identity_digest_bytes`, `hex_identity_stable_stringify`, `hex_identity_merge_origins`, `hex_identity_merge_origins_sorted`
- Byte Search: `hex_byte_search_find`
- SHA-256: `hex_sha256_compress_blocks`, `hex_sha256_hash`

### Binary: Image Store, String Scanner, ELF Symbols & Crypto/Entropy (`cpp/src/binary/`)
- Image Store: `hex_image_alloc_input`, `hex_image_open`, `hex_image_close`, `hex_image_get_info`, `hex_image_section_count`, `hex_image_get_section`, `hex_image_scratch_alloc`, `hex_image_scratch_reset`
- String Scanner & ELF Symbols: `hex_string_scan_ranges`, `hex_elf_extract_symbols`
- Crypto & Entropy: `hex_shannon_entropy_x1000`, `hex_scan_high_entropy_windows`, `hex_crypto_scan_buffer`

### CFG, Loops & Deobfuscation (`cpp/src/cfg/`, `cpp/src/decompiler/mba_simplifier.cpp`, `cpp/src/analysis/{mini_arm64_emu,deobf_eval_arm64}.cpp`)
- CFG & Loops: `get_heap_base`, `cfg_reset`, `cfg_alloc`, `cfg_analyze`, `cfg_get_result_ptr`, `hex_loop_reset`, `hex_loop_alloc`, `hex_loop_analyze`, `hex_loop_get_ptr`
- Deobfuscation & MiniArm64Emu: `hex_deobf_scratch_ptr`, `hex_deobf_scratch_size`, `hex_cff_unflatten`, `hex_mba_eval`, `hex_mba_verify_equiv`, `hex_mba_simplify`, `hex_arm64_emu_init`, `hex_arm64_emu_step`, `hex_arm64_emu_run`, `hex_deobf_eval_opaque_branch`, `hex_deobf_resolve_indirect_target`

### Target Decoders & Target Decompilers (`cpp/src/targets/`)
- ARM64 / ARM64e Decoder (24 exports): `hex_arm64_classify_word`, `hex_arm64_kind_capability`, `hex_arm64_is_decompiler_supported`, `hex_arm64_kind_name`, `hex_arm64_atomic_op_name`, `hex_arm64_ordering_name`, `hex_arm64_mem_mode_name`, `hex_arm64_decode_word`, `hex_arm64_decode_batch`, `hex_arm64_decode_batch_pcs`, `hex_arm64_classify_batch`, `hex_arm64_branch_imm26`, `hex_arm64_cond_branch_target`, `hex_arm64_literal_target`, `hex_arm64_word_target`, `hex_arm64_pc_rel_target`, `hex_arm64_paired_offset`, `hex_arm64_memory_access`, `hex_arm64_compare_immediate`, `hex_arm64_is_stp_to_sp`, `hex_arm64_is_sub_sp`, `hex_arm64_looks_like_prologue`, `hex_arm64_looks_like_end`, `hex_arm64_is_pac_word`
- x86_64 Decoder (6 exports): `hex_x86_64_decode_one`, `hex_x86_64_decode_batch`, `hex_x86_64_insn_length`, `hex_x86_64_kind_decomp_cap`, `hex_x86_64_is_decompiler_supported`, `hex_x86_64_kind_name`
- x86_64 Decompiler & Semantic Emitter (10 exports): `hex_engine_decompile_x86_64`, `hex_x86_64_decomp_get_text_ptr`, `hex_x86_64_decomp_get_text_len`, `hex_x86_64_decomp_get_linemap_ptr`, `hex_x86_64_decomp_get_linemap_count`, `hex_engine_decompile_x86_64_semantic`, `hex_x86_64_semantic_get_text_ptr`, `hex_x86_64_semantic_get_text_len`, `hex_x86_64_semantic_get_linemap_ptr`, `hex_x86_64_semantic_get_linemap_count`
- RISC-V 64-bit Decoder (5 exports): `hex_riscv64_insn_length`, `hex_riscv64_decode_one`, `hex_riscv64_decode_batch`, `hex_riscv64_is_decompiler_supported`, `hex_riscv64_kind_name`

### Resident IR, Optimizer, Region Decompiler & C Emitter (`cpp/src/semantics/`, `cpp/src/decompiler/`)
- Resident IR: `hex_ir_create`, `hex_ir_release`, `hex_ir_add_block`, `hex_ir_add_edge`, `hex_ir_add_inst`, `hex_ir_run_cfg_and_ssa`, `hex_ir_get_stats`
- Optimizer & C Emitter: `hex_decomp_optimize_ir`, `hex_decomp_reset`, `hex_decomp_emit_c`, `hex_decomp_emit_c_ex`, `hex_decomp_get_text_ptr`, `hex_decomp_get_text_len`, `hex_decomp_get_linemap_ptr`, `hex_decomp_get_linemap_count`
- Region Decompiler / Stack Web / Asm Island / Typed Emit: `hex_region_extract`, `hex_stack_web_split`, `hex_asm_island_classify`, `hex_asm_island_register`, `hex_typed_emit_format`

### Analysis, Metadata, Type System (TIL), Signatures (HEX-SIG) & 4-ABI Demangler (`cpp/src/analysis/`)
- Scanners & Metrics: `hex_scan_arm64_rmw_fields`, `hex_scan_x86_64_rmw_fields`, `hex_scan_vtables`, `hex_scan_vtables_ext`, `hex_scan_arm64_vtable_refs`, `hex_arm64_program_scan_init`, `hex_arm64_program_scan_add_func_starts`, `hex_arm64_program_scan_chunk`, `hex_scan_arm64_jumptables`, `hex_infer_arm64_abi`, `hex_scan_const_tables`, `hex_bitfield_struct_scan`, `hex_sparse_switch_detect`, `hex_lsda_parse`, `hex_scan_objc_ptr_list`, `hex_scan_swift5_rel32_list`, `hex_scan_swift5_fieldmd`, `hex_swift_unwrap_arm64_thunk_batch`, `hex_swift_resolve_vtable_labels_batch`
- Fingerprinting, Callgraph & Classification: `hex_fingerprint_arm64_func`, `hex_simhash_hamming64`, `hex_match_fingerprints`, `hex_callgraph_scratch_bytes`, `hex_analyze_callgraph`, `hex_analyze_callgraph_scc_order`, `hex_propagate_sig_window`, `hex_sig_prop_run`, `hex_classify_arm64_behavior`, `hex_classify_x86_64_behavior`
- Type Arena & TIL Engine: `hex_type_arena_init`, `hex_type_arena_slot_cap`, `hex_type_arena_slot_used`, `hex_type_arena_slot_info`, `hex_type_arena_slot_ptr`, `hex_type_arena_alloc_slot`, `hex_type_arena_bump_alloc`, `hex_type_arena_reset_slot`, `hex_type_arena_reset_volatile`, `hex_type_arena_reset_all`, `hex_til_mount`, `hex_til_load`, `hex_til_mount_pack`, `hex_til_unmount_pack`, `hex_til_purge_packs`, `hex_til_lookup_symbol`, `hex_til_lookup`, `hex_til_lookup_selector`, `hex_til_lookup_type`, `hex_til_get_type`, `hex_til_get_type_name`, `hex_til_stats`
- HEX-SIG Engine: `hex_hexsig_mount`, `hex_hexsig_normalize_arm64`, `hex_hexsig_normalize_x64`, `hex_hexsig_match_fn`, `hex_hexsig_strip_arm64_landing_pads`, `hex_hexsig_normalize_arm64_ex`, `hex_hexsig_match_fn_ex`, `hex_hexsig_match_batch`, `hex_hexsig_extract_arm64_struct_features_batch`, `hex_hexsig_score_struct_batch` (PODs in `cpp/include/hex_hexsig.hpp`: `HexSigBatchReq` 16B `alignas(4)`, `HexArm64StructReq` 16B `alignas(8)`, `HexArm64StructFeatures` 160B `alignas(8)`, `HexStructScoreCand` 88B `alignas(4)`, `HexStructScoreOut` 16B `alignas(4)`, `HexStructGroupResult` 16B `alignas(4)`; 64 KiB BSS non-recursive Heapsort index)
- 4-ABI Symbol Demangler (Itanium C++, Rust, Apple Swift 5, Microsoft MSVC): `hex_demangle_in_buf_ptr`, `hex_demangle_in_buf_cap`, `hex_demangle_out_buf_ptr`, `hex_demangle_out_buf_cap`, `hex_demangle_out_len_ptr`, `hex_demangle_detect_kind`, `hex_demangle_symbol`

### Manual Recovery (`cpp/src/recovery/`)
- Recovery Scratch & Reset: `hex_recovery_scratch_ptr`, `hex_recovery_scratch_size`, `hex_manual_recovery_reset_all`
- Manual Segments: `hex_manual_seg_reset`, `hex_manual_seg_add`, `hex_manual_seg_add_entry`, `hex_manual_seg_load_entries`, `hex_manual_seg_remove`, `hex_manual_seg_lookup`, `hex_manual_seg_get_at`, `hex_manual_seg_count`, `hex_manual_seg_capacity`
- Function Chunks: `hex_func_chunk_reset`, `hex_func_chunk_add`, `hex_func_chunk_remove`, `hex_func_chunk_find_owner`, `hex_func_chunk_list_for_fn`, `hex_func_chunk_merge_cfg_ranges`, `hex_func_chunk_count`, `hex_func_chunk_capacity`
- Custom ABI, Stack Overrides & Shifted Pointers: `hex_custom_abi_{reset,set,get,count,capacity}`, `hex_stack_override_{reset,set,get,get_ex,count,capacity}`, `hex_shifted_ptr_{reset,set,get,count,capacity}`

## 3. Memory Ownership & Isolation

- Physically isolated fixed-capacity arenas (`init_fixed()`, `allow_wasm_grow_ = false`, capacities defined in `cpp/src/engine_runtime.hpp`) eliminate dynamic heap allocation (`malloc`/`free`) and JS GC churn:
  - `g_image_arena` (`HEX_ENGINE_IMAGE_ARENA_BYTES = 1 MiB` / `1024 KiB`): binary image store
  - `g_ir_arena` (`HEX_ENGINE_IR_ARENA_BYTES = 768 KiB`): resident IR store
  - `g_scratch_arena` (`HEX_ENGINE_SCRATCH_ARENA_BYTES = 1.5 MiB` / `1536 KiB`): transient call inputs and per-pass working buffers (RAII `ArenaScope`)
  - `g_cfg_arena` (`HEX_ENGINE_CFG_ARENA_BYTES = 512 KiB`) & `g_loop_arena` (`HEX_ENGINE_LOOP_ARENA_BYTES = 512 KiB`): CFG and loop analysis arenas
  - `g_emit_arena`: dedicated C emitter output and linemap buffer (survives subsequent `hex_engine_scratch_alloc` calls; `HEX_ENGINE_MAX_DECOMP_WORDS = 8192`)
  - Dedicated subsystem arenas/buffers for `TypeArena`, `TIL`, `HEX-SIG`, `Recovery`, `Deobf`, and `Demangle`
- Whenever any WASM call may touch linear memory, JS callers re-acquire `DataView`/`TypedArray` views from `exports.memory.buffer` before reading output pointers.

### Automatic instruction verification

These internal commands use the engine scratch buffer. They require the matching
engine build. Invalid packets or unavailable operations fail the automatic job
with `AUTO_WASM_REQUIRED`.

- `hex_auto_rank_text` mode 19 returns one u32 goal mask per selector, including
  zero for misses. Its bit positions match the goal IDs in mode 15. Modes 2
  and 15 include a cumulative mask in each sparse hit for that spelling.
- `hex_auto_rank_fields` uses reserved selectors `0xa0000001`, `0xa0000002` and
  `0xa0000003` for owner indexing, goal selection and multi-goal accessor
  matching. Only the current investigation can reuse a column. Changes to
  source metadata invalidate the affected results.
- `hex_auto_fusion` commands 24 and 25 take 23 f64 values per field after the
  shared evidence header. Command 24 emits the scores for global ordering.
  Command 25 emits 20 summary values and the fusion record for each selected
  row. The limit applies after global ordering, including ties across packets.

The automatic worker receives a private instruction window with one u32 word
and two display strings per row. The sender retains the disassembly chunks.
Only dedicated buffers may be transferred. Manual analysis keeps its original
chunk and explicit JS interfaces.
