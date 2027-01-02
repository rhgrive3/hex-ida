# hex-ida Unified C++/WASM Engine C ABI Specification

- **ABI Version**: `HEX_ENGINE_ABI_VERSION = 0x00010000` (`hex_engine_version()`, `cpp/src/engine_runtime.hpp`)
- **Distribution Artifact**: `wasm/hex_engine.wasm` & `js/core/hex-engine-wasm.js` (Base64-embedded freestanding `hex_engine.wasm`; current raw/gzip size, export count and import count: [`docs/generated/FACTS.md`](docs/generated/FACTS.md); **0 external imports**, max **80 MiB [1280 pages]**, built via `node scripts/build-wasm.mjs` using `clang++ --target=wasm32 -std=c++20 -O3 -nostdlib -fno-exceptions -fno-rtti -mbulk-memory` + `wasm-opt -O3 --enable-bulk-memory`, zero Emscripten)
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
- `1u << 3` (`HEX_DECOMP_LOSS_UNSUPPORTED_INSN`) is a legacy aggregate. ARM64 Display clients should read the following detail bits when present.
- `1u << 7` (`HEX_DECOMP_LOSS_AMBIGUOUS_RETURN`) indicates an uncertain return register bank.
- `1u << 8` (`HEX_DECOMP_LOSS_UNMODELED_OPERATION`) indicates an operation without exact C semantics.
- `1u << 9` (`HEX_DECOMP_LOSS_POST_CALL_VALUE`) marks an unknown register value after a call.
- `1u << 10` (`HEX_DECOMP_LOSS_JUMP_TABLE`) marks an unresolved jump table.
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
- The optional `hex_engine_decompile_get_uncertain_call_pc() -> uint64_t` returns the lowest recorded address with unknown or inferred call arguments in the last output, or `UINT64_MAX` when unavailable.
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
- `hex_number_search(bytes, size, starts, address_mod4, narrow, wide, flags, hits, capacity)` scans up to 262,144 bytes for overlapping little-endian values or aligned ARM64 constants. Only offsets below `starts` are emitted, allowing a 15-byte lookahead across blocks. Flags select raw 32/64, W/X move-wide sequences, and S/D immediate FMOV (bits 0–5). The return value is the number of packed hits written (capacity 1–4096), or −1 for invalid arguments. See `cpp/src/core/byte_search.hpp` for hit tags.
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
  Mode 20 runs mode 18's raw kind-7 expressions with IDs 0–31. It writes
  the union of matching ID bits for each input at the end of the buffer
  in input order and returns the number of masks, including misses.
  Mode 21 accepts column zero and projects the scope flags of mode 16
  for a batch of owner spellings. Each matching owner emits one sparse
  row in input order with ID zero. The flags and length words hold the
  peripheral and context-only goal masks, respectively, using bits 0–30.
  Misses emit no row. Field selection requests these masks only for the
  projected owners of each goal and reuses them by exact spelling within
  the investigation.
  Mode 22 scores the final RTTI column for a free-text query. In addition
  to primary and secondary tokens (14 and 15), kind 16 carries a nonempty
  UTF-16 literal for the last column and a weight in tenths (6 or 10).
  The engine checks identifier boundaries, plural endings and normalized
  spelling when token matching yields no score. Invalid weights reject
  the packet. Weighted matches that need an expanding or contextual
  lowercase mapping (U+0130, U+03A3) or contain surrogate units reject
  the batch. The output uses the same sparse rows as mode 12.
  For these queries bit 8 of the `hex_auto_rank_classes` flags suppresses
  vendor conflict penalties when no conflict provider was requested.
- `hex_auto_rank_fields` uses reserved selectors `0xa0000001`, `0xa0000002` and
  `0xa0000003` for owner indexing, goal selection and multi-goal accessor
  matching. Only the current investigation can reuse a column. Changes to
  source metadata invalidate the affected results.
- `hex_auto_fusion` commands 24 and 25 take 23 f64 values per field after the
  shared evidence header. Command 24 emits the scores for global ordering.
  Command 25 emits 20 summary values and the fusion record for each selected
  row. The limit applies after global ordering, including ties across packets.
- `hex_auto_purpose` command 4 takes a 32-word header, up to 8192
  occurrence IDs numbered from 1 in first-seen order, then one u32
  length per distinct string and the corresponding UTF-16 strings,
  each padded to a u32 boundary. The count argument is the dictionary
  size. Lengths are overwritten with format flags. Header words 0–14
  have the same counts and first occurrence indices as command 2.
- `hex_auto_fusion` command 28 groups up to 65,536 sites in a buffer of
  `52+14*n` eight-byte slots. Each of the last n triples contains a raw
  u64 function key, a raw u64 site key and f64 flags (bit 0 for no function,
  bits 1 and 3 for opaque function and site keys, bit 4 for a store).
  With m=1, rank without a target class and return command 23's top 40
  linked groups. With m=0, return the owner query count in slot 0, then
  n triples at slot 52 followed by the queried indices. Each triple starts
  with the first function index (bits 0–15), first site index (bits 16–31)
  and store bit (32), encoded as an exact f64 integer. Fill the remaining
  slots with the class ID and owner count. Command 29 reads the target ID,
  those triples and m parent IDs from the end of a `52+14*n+m` slot buffer
  and returns command 23's groups. Class IDs start at one, with zero for
  an unknown class. A parent entry of -1 for a missing class record
  blocks a subclass proof, including a match on its own name. Both commands use zero-based site indices.
- `hex_auto_fusion` commands 26 and 27 retain the 52-f64 header and
  outputs of commands 5 and 20. Each of 1–4096 rows has six f64 values.
  The first is a six-bit mask for verified evidence, missing physical
  offset, verified candidate, checked, null offset and peripheral scope
  (low bit first). Log odds, raw log odds, name contribution, corroboration
  scale and verification contribution follow. The m argument is zero.

- `hex_auto_function` stage 15 merges ranked, shape and RTTI inputs by
  dense key ID. The first three inputs are key, source and strength input.
  Columns 3–5 return the first row, strength and repeated-owner flag.
  Header 0 marks the first ranked duplicate or the row count. Stage 16
  takes the existing length and combined length, with one u32 text ID and
  one u32 scratch slot per element. It returns incoming positions to append.
  A missing incoming entry uses ID 0xffffffff. Stage 17 takes a count and
  class ID per candidate, followed by owner triples (class ID, RTTI flag,
  evidence index). Retained rows return an index to replace or −1 to append.
- `hex_auto_function_labels` accepts count bit 31 for grouped rows. The
  first row of each group has bit 0 set in the selection word, the role
  flag in bit 1 and the vendor in bits 2–5. Text IDs are local to the
  packet and disjoint across groups. Each result is zero or rank 1–4 in
  its own group. Grouped reason rows use header 2 and row columns 4–5
  for group and low vendor confidence.

- `hex_auto_function` stages 18 and 19 use one u32 token per input.
  Stage 18 takes the prior dictionary size as tail. New IDs are dense
  and positions for all new edges are returned in input order, including
  repeated edges within this batch. Stage 4 subtracts the prior size in
  header word 6 before deduplicating edges by priority. Stage 19 returns
  0 if the target token in tail was already observed, otherwise 1.

The automatic worker receives a private instruction window with one u32 word
and two display strings per row. The sender retains the disassembly chunks.
Only dedicated buffers may be transferred. Manual analysis keeps its original
chunk and explicit JS interfaces.

### Reexecutable pseudo-C

- `hex_ida_cleanup` operation 23 accepts 1–65536 raw lines in the
  8 MiB scratch limit. Three u32 words per line precede the NUL-terminated
  UTF-8 strings. Bits 0–2 mark signature, blank and declaration, bit 5
  identifies an object line and bit 6 selects the explicit indentation
  starting at bit 8. The operation masks literals, computes whitespace
  and emits the operation 14 plan without intermediate text copies to JS.

### Automatic recognition and fingerprint batches

- `hex_auto_recognition` accepts count bit 31 for ordered evidence.
  In this mode input flags bit 6 denotes a runtime import. The u32 name
  length becomes the evidence mask after the name is consumed. Bits 0–7
  denote ObjC type, Swift type, state writes, application entry path,
  unknown vendor, runtime import, generated name and runtime name in
  public order. The last two masks each suppress all other reasons.
  The 8192-row, 1 MiB limit and unflagged mode are unchanged.
- `hex_auto_recognize_symbols` accepts count tag 0xE0000000 on 1–8192
  rows in the existing 2 MiB packet. Each 24-byte input contains u64
  address and exclusive end, u32 lengths and u32 owner count. Length
  bits 0–18 count name units, 19–30 count class units and bit 31
  carries an end of 2^64 with zero low bits. A 28-entry palette of
  24-byte decisions follows the rows, then one UTF-16 name and class
  per row. Only a unique owner contributes to the v4 digest.
- Output contains the f64 extent, u32 Swift prefix length, u32 palette
  index with bit 5 marking a present digest, and the u64 FNV-1a digest
  of the canonical UTF-8 JSON. Each referenced palette entry contains
  the u32 classification and evidence mask, f64 confidence and f64 score.
  Index bits 0 and 1 indicate unique ownership and Swift metadata.
  The original limit of 524276 name units and the 4 MiB escaped scalar
  budget still apply.
- Tag 0xF0000000 reserves zero class units and returns zero digest words.
  Bit 5 then requests a metadata row in the existing native
  `hex_auto_symbol_fingerprints` batch. This keeps custom JSON serialization
  outside scratch leases and preserves original page boundaries when
  class data cannot fit. All other packet modes are unchanged.

### Automatic analysis batches

- `hex_auto_merge_calls` flag 16 retains the unread tail of a stream
  (flag 4). Window width, up to 65536, is derived from the full allocation.
  Both call columns and the optional kind column use that width even for
  the final short page. On return the unconsumed calls occupy their
  prefixes. Flag 32 requires flag 16. It adds one u16 per node after the
  stream cursor and before the kind bytes. This selects the uncapped
  graph of distinct indexed destinations. The ordinary per-caller
  budget remains 200 distinct destinations including off-index calls.
- `hex_auto_vtable_refs` capacity 0x80000000 builds the scan plan from
  the packed function pairs and flags of `hex_auto_vtable_ranges` mode 4.
  Mode 5 of that planner emits only absolute offsets. The scan packet
  is the larger of 32n and 8(n+36)+12v+786432 bytes for at most 262144
  functions and 262144 vtables. After the n range pairs, the 288-byte
  cursor holds six u32 words (count, first, exclusive last, byte start,
  exclusive end, sort state) and 33 u64 words of ARM64 page state.
  Upload v u64 vtable addresses once after initialization, reserve v
  u32 ordinals, then a 256 KiB code window and 512 KiB for result pairs.
  For each nonempty byte request, capacity 0x80000001 advances the
  cursor and returns the number of (original function byte offset,
  original vtable ordinal) pairs. A zero byte end signals completion.
- Structure 49 screens ObjC dispatch names in one scratch lease. Mode 0
  takes a header word and 1–262143 UTF-16 pairs at indices 1 and 8
  (low and high halfword respectively). It returns the count and ordered
  candidate indices. Mode 1 retains the header and n slots, appends one
  u32 length per candidate and up to 1048576 UTF-16 units (m) padded to
  a word. It returns a count and packed hits. Bits 0–4 hold 1 for a
  dispatcher or the selector offset. Higher bits hold the input index.
- Structure 51 uses the resident extent table of command 39, with
  1–65,536 sites, one u32 owner ordinal per site padded to eight bytes,
  and the command 28 fusion workspace of 52+14*n eight-byte slots.
  The last n pairs are u64 site addresses and u64 store flags (0 or 1).
  It returns one-based extent ordinals (zero if unknown) and expands the
  pairs into command 28 triples in place. The same instance runs fusion
  before releasing memory. Neither command modifies the extent table.
  The entire allocation including extents is limited to 8 MiB.
- Structure 50 uses the same result and allocation as Structure 30 mode
  zero. The leading u64 prefix maximum is followed by workspace, then n
  u64 starts (1–8192), one successor if flag bit 0 is set, flags >> 1
  declared u64 ends and up to 65536 region triples. Topology overrides
  and non-typed starts continue to use Structure 30.
- `hex_auto_rank_fields` accepts 0xc0c00000 with the preset column in
  bits 24–28 and goal flags in the low byte. The existing member packet
  holds a right-aligned input of two words per owner (member count,
  source flags with vendor at bit 8, category at 12, name hit at 23)
  and one source/type word per member. Bits 14 and 15 indicate optional
  name and property mask triples, nm in total. Each retained link returns
  the owner index and group length at bit 10, member slot and flags at
  bit 18, fit at 27 and strength at 29, then sibling count. The return
  value encodes the retained count above the byte 224 | column.
  Mode 0xa0000004 right-aligns selector pairs (ID shifted by one, address
  presence in bit 0, then goal mask) in the original method area.
  A zero want selects 32 counters per class as in mode 0xa0000003.
  Values 1–31 request one column without the counter prefix.
- Tree 29 modes 1 and 2 consume n folder triples (parent, flags, member
  count) followed by m payload slots. The low bytes of flags hold kind
  and source. Bits 16 and 17 mark reserved and shared folders. The result
  starts with n (parent, locality flags) pairs. The m slots at word 3n
  receive the folder ID or helper vote for each run member. Mode 3 uses
  a folder ID in place of the count, m = 0, and returns a triple (parent,
  locality flags, vote) for each row.
- Tree 25 mode 38 preserves probe addresses. Its header contains the
  number of folders, two zeros and UINT32_MAX. After n keys and m probes
  (u64), reserve m output labels padded to an even word count, then the
  Tree 29 packet and hash slots. Tree 30 and 31 with UINT32_MAX flags
  use the contiguous probe, padded label and parent-pair columns, with
  n targets and m folders. Tree 30 marks original anchors in bit 31.
  Tree 31 consumes those marks, filling only gaps and packing the
  locality reason above the 30-bit folder ID.
- Tree 25 mode 39 takes the mode 32 layout with zero prior and lazy
  ranges, UINT32_MAX limit and m owner IDs appended after the hash
  slots. The first 2n words become canonical node indices and owner IDs
  for Tree 48. Only the first index of a duplicate VA owns a label.
  Modes 38 and 39 retain the 8 MiB snapshot limit. Tree 29–31 retain
  their 4 MiB limits even when operating on a subrange of a snapshot.
- Tree 25 mode 40 resumes a semantic queue. It uses the eight MiB
  snapshot limit, m = 0, and mode 37's header with two extra words
  (compact prefix flag, common upper address word). A prior prefix
  excludes evidence lengths. When compact, its distinct low words start
  at word 12. New u64 keys always start at word 12 + 2 * prior. After
  the join, words 0–3 hold eager and lazy counts, a new prefix flag and
  the upper word. If flagged, the retired hash slots hold low words in
  prior, new eager and new lazy order. Duplicate-only pages reuse the
  previous prefix. Mixed upper words continue with full u64 addresses.
- Tree 25 mode 41 joins the first mode 40 queue page to m nonempty
  metadata probes. It requires zero prior rows. The probes follow the
  n keys before the handles and hash slots. Header word 10 selects
  full u64 input (0) or n + m low words sharing word 11 (2). Reserve
  the full u64 space in both cases. The consumed keys at word 12
  return a one-based first metadata probe per eager row, zero for
  misses. Word 4 is one if every probe matched an admitted key.
  The prefix, membership masks and lazy ordinals are unchanged.
- Tree 25 mode 42 uses the mode 32 allocation with m = 0 for metadata
  source keys in xref, unified method and RTTI order. Header words
  1 and 2 bound the half-open method range. Header words 0 and 3
  are zero and UINT32_MAX for full u64 keys, or the common high word
  and zero for n low words. Output words 0 and 1 count distinct keys
  overall and within the method range. At words 4, 4 + n and 4 + 2n
  are the last one-based method ordinal per distinct key (zero if
  absent), distinct method ordinals and distinct input ordinals.
  Both distinct lists use zero-based first occurrence in their
  respective ranges. Modes 41 and 42 retain the 8 MiB snapshot limit.

- `hex_auto_vtable_ranges` mode 4 uses the mode 2 allocation of 32n
  bytes. Input consists of n f64 start and bound pairs followed by n
  flag bytes. Bit 0 marks functions with known owners and bit 1 selects
  size instead of absolute end. Addresses use the existing safe-integer
  text range. The output plan matches mode 2. Scan pages recover each
  function address from the original batch base and the relative span.

- `hex_arm64_scan_loop_kills` accepts sparse page events when mode bit 9
  is set. Bits 10–31 give the input length in u32 words. The page starts
  with range and imported-header counts, then pairs of range bounds,
  sorted (target, last source) slots and ordered (source, target) edges.
  Offsets are bytes relative to the region. Only the imported prefix of
  the 68-word header slots needs initialization. The masks buffer needs
  one word per edge, one live count and one scratch word per instruction.
  On success the live count follows the edge masks and the corresponding
  headers occupy the start of the slot buffer. Dense mode is unchanged.
- `hex_auto_helper_ids` accepts count bit 31 for sparse results. It returns
  a u32 hit count followed by ordered (local input index, helper ID) u32
  pairs. The input count excluding bit 31 remains 1–8192.
- `hex_auto_shapes` command 9 combines key joins and scoring within the
  existing 288n + 16m byte limit. Input is the first 17 doubles per row,
  m double hit counts, 5n u32 key fields and m u32 edge keys. Only the
  n full scoring rows are output. Command 10 takes the same four input
  columns as command 4, returning order, edges, ends and group count at
  word 4n. Commands 11 and 12 take n u32 end positions and m nine-word
  site events within the original fold capacity. Output is n complete
  36-word fold rows followed by m hit counts.
- Structure 26 mode 2 takes 1–8192 64-byte windows with zero region end
  and region bits 2, 4 and 16 clear, then up to 65536 ordered u64
  (start, end, prefix max end) triples. The result matches mode 1,
  with n u64 ends followed by ceil(n/32) carry words.

  Mode 3 uses a u32 declared-end count, a u32 successor presence flag,
  a u64 successor, n u64 starts and the declared prefix of u64 ends.
  Sparse records in increasing row order contain a row and flags (u32)
  followed by the topology cap and two loader bounds (u64). The region
  triples and 8*ceil(n/64) reserved bytes follow. Output matches mode 2.

### Automatic map batches

- Structure 28 modes 7 and 8 share one lease of 8 + 8n + 20*65536 bytes
  with a zero split and 65536–884735 rows. Mode 7 reads n u64 targets after
  two header words. It replaces the targets with n u32 IDs and n stable
  row indices. Word 0 returns the distinct count or zero to request the
  paged native sort on the original input. Workspace holds 65536 u64 keys,
  65536 u32 run ends and 131072 u32 hash slots reused for sorted IDs.
  After reading the indices, mode 8 expands the sorted targets in place
  and replaces the sorted IDs with exclusive run ends.

- Tree 14 mode 2 takes 2 + 3n u32 words. The total and one padding word
  precede n f64 slots and n masks. Bits 0–3 signal owner, shared, vtable
  and known class. Bits 4–31 hold the saturated owner count. The output
  is the updated total followed by n flag words, as in mode 1.

- Tree 23 with nonzero flags accepts up to 8192 triples starting with
  each owner's UTF-16 length, followed by a dictionary and owner strings.
  Arguments m and flags specify dictionary and total UTF-16 units. Each
  output triple holds the first matching rule bit, literal length and
  identifier length. Literal and identifier strings follow the triples.
  Zero flags retain mask accumulation.
- Tree 51 uses flags 0 and up to 4 MiB of u32 words. For n target
  states, each row holds the visit count, owner count, eight owner IDs,
  and the last Map entry ID. The m four-word edges hold zero-based
  source and target indices, a Map entry ID (zero for indexed edges),
  and an owner ID (zero for an unnamed caller). Both counts must be
  positive. States persist between windows. The engine replaces the edges
  with a count followed by accepted (target index, owner ID) pairs in order.
- Tree 50 accepts up to 131072 read-modify-write hits with a four-word
  header, n u64 addresses, n handles, m hash slots, n prior counts if
  flag 1 is set, and one byte per hit padded to a u32 boundary. Bits 0
  and 1 mark current and prior clamping. Header word 0 returns the number
  of distinct addresses. Each output pair is the first ordinal in the
  current packet with its clamp bit at 31 and the cumulative count.
- Tree 41 flags `0xe0000000 | units` select shared card rows with optional
  evidence spans. Three confidence totals and the result length precede
  n pairs of u32 words, m marker words and `units` UTF-16 code units.
  The first word of each pair is an owner handle, or a marker-table
  offset when bit 24 of the second word is set. In that case the two
  words immediately before the offset give the owner handle and the
  hint, string and API counts in the low three bytes. Their handles
  begin at the offset in that order. The low 24 bits of the second
  word retain the existing proof flags. Marker word 0 is the dictionary
  length. It may be zero only when the packet has no text, direct string
  or API labels, or selected siblings. The result layout and limits of
  1024 rows and 4 MiB are unchanged.
- Tree 42 flag 1 accepts up to 8192 metadata rows in the existing format.
  It emits a count and one word per hit with the row in bits 0–12,
  write, keep and multi flags in bits 17, 20 and 23 and the three
  two-bit source fields starting at bit 24. Flag 0 retains dense results.

These internal commands use the existing exports and synchronous little-endian
scratch ABI. The sender owns the source columns. All returned views are copied
or consumed before a lease ends. An unavailable or rejected automatic command
fails the report with `AUTO_WASM_REQUIRED`.

- Summary 22 takes up to 256 classes. Modes 0 and 1 start and resume a page.
  The three-word header gives the active count, completed count and exclusive
  state end. Only active descriptors and occupied votes travel to the next
  page. Mode 2 totals groups of 20 counts.
- Xref 19 joins sorted function starts to symbol IDs and exclusive ends.
  Xref 20 builds the sorted table and its kind keys in one pass through the
  boundary. The running-maximum column initially contains the kind numbers.
  Xref 21 expands four-word events in place. The low two selector bits
  encode the source and the remaining bits carry the table key or base mask.
  Merge-call command 259 consumes starts with a successor, ends, region
  pairs, optional 1-based region codes and carry bytes. Merge flag 4 holds
  both function columns in a single 8 MiB lease. After the edge columns a
  16-byte trailer carries the first excluded site (u64, valid with flag 8)
  and returns complete callers and consumed sites (two u32s). Sites can be
  retained for overlapping callers. A page without progress fails.
  Tiny passes 3 and 4 exchange copy spans and compact classification results.
- Structure 43–47 handle grouped addresses and words, reference clusters,
  region codes and site ordinals. A private instance may retain one immutable
  range table between requests. Switching table or engine invalidates it.
  Structure 30 returns a dense end column in mode zero. Commands 35 and 36
  group references by original ordinal and admit samples in encounter order.
  Command 37 returns owner IDs and 46 validates range keys and lookahead.
  For 43 and 44, flag 4 keeps the four lowest distinct keys in each group.
  Structure 48 validates raw field records and expands each over the
  indicated owner run before ranking. Each record occupies 56 bytes.
- Tree 47 and 48 consume complete dense edge columns within 8 MiB. They use
  `2*(nodes+edges)` and `3*(nodes+edges)` u32 words respectively. Caller order,
  distinct caller limits and the first accepted owner determine the output.
  Larger graphs use bounded native windows. Tree 25 flags 32–34 also allow
  8 MiB for immutable address columns, probes, handles and hash slots.
  They return first occurrences, bound handles or eager and lazy partitions.
  Tree 25 mode 35 takes the first key index, total key count, cursor and
  number of processed functions, followed by rename flags and aligned u64
  function and key columns. Overlapping key pages preserve cursor position.
  Rename flags become 1-based hits or zero. Mode 36 appends a u32 tag per
  address in the same order. Tags 0 and 1 represent BigInt and Number.
  Tags starting at 2 are UTF-16 spelling ranks shared by both columns.
  Only string pairs compare by rank. Hits require matching types and
  values. Both modes retain the 4 MiB limit.
  Mode 37 extends mode 34's four-word header with six source lengths for
  strings, APIs, hints, read-modify-write sites, xrefs and callers. It
  uses up to 8 MiB with no probes or prior rows. Eager results combine
  a 20-bit index and membership bits 20–25 in source order. Lazy indices
  retain their original encoding.
  Shared evidence uses both high bits of the unit count and four words per
  card. Tree 13 mode 2 updates two binding views from one method record.
  Tree 35 mode 1 reuses the prior handle and flags as the result handle and
  action. Segment IDs 1 and 2 represent root and Unclassified. Action bit
  3 reserves the plain ID. Tree 49 returns the first available numeric
  suffix in an eight-bit occupancy window or zero to advance the window.
  Other tree commands retain their 4 MiB limit.
- Swift field metadata scanner capacity 0x80000001 selects a single
  descriptor probe. It takes a 16-byte header and the remaining length
  (u64), marks success with bit 31, and uses the zero descriptor offset
  for the high 32 bits of the consumed length.
- RTTI supports packed owners and batches of descriptor, slot and name
  requests. Tagged success uses bit 30 with a bounded count or selection
  mask. A negative status is always an error. Addresses retain all 64 bits.
  Slot encodings 6 and 7 produce separate table and slot columns (u16 or
  u32) for owner modes 4 and 5. In index window mode (count bit 31), the
  consumed prefix is overwritten with links and its length follows the keys.

### Resident reference events

`hex_auto_xref` command 22 consumes 1–16,384 events in a private instance.
The final argument is a count of 1–196,608 sorted function ranges. The
packet holds u64 start/end pairs (exclusive end, zero is open), one u32
tag state per range, a u32 table count up to 65,536 and one u32 last-owner
cursor per table. This prefix is followed by four u32 counters (vtable,
method, constant, emitted) and four words per event (low/high VA, command
21 type/payload, kind). In place of the input, each admitted event returns
its zero-based input and owner ordinals, accumulated tags and selected
base index. Gaps and repeated constant references are omitted. The bridge
mirrors admitted updates for reentrant table changes. Larger provider
tables retain the bounded native page lookup and command 21.

### ARM64 display plan

`hex_ida_cleanup` operation 24 takes the number of lines (including
a final empty line), three u32 inputs (nonnegative outer-signature
index, raw loss mask, original unknown-argument and unproven-argument
bits), and space for two u32s per line. A length of UINT32_MAX selects
the current engine emission before any host callbacks. Otherwise the
UTF-8 text follows the reserved rows. On success the function returns
the line count and replaces the first two inputs with the legacy-mode
bit and final loss mask. Each pair is display flags and the count of
leading UTF-16 whitespace units. Bits 0–2 select blank, declaration,
signature, control, comment or statement. Bits 3–8 flag prelude, brace,
synthetic assignment, variable, source-map entry and folded statement.
Two-bit fields at bits 9 and 11 select address list and first address
origins (none, function entry, line map). Invalid packets return -1.

For an unmodified resident IR v2 result, option bit 2 requests both the
display plan and its distinct source addresses. It requires the resident
length sentinel and a lease of at least `16 + 12 * lines + 16 * count`
bytes, where count is the emitter's map length (at most 32,768). The
emitter's one-based line numbers must be nondecreasing and in range.
The option word retains bit 2 and reports callee-saved parameter leakage
in bit 3. After the pairs, one u32 per line gives its exclusive end in
the u64 address column that follows, aligned to eight bytes with zero
padding. Addresses retain their first occurrence order per line. The
caller snapshots the occupied prefix before invoking any symbol reader.
The original raw line map, including block IDs, stays unchanged.
A 20-byte empty-line probe (one line, length and options zero) returns
one with option bit 4 set if the engine supports packing. Manual callers
may retry without packing only when an older op 24 leaves this word zero.
Automatic mode rejects a missing or invalid packed result.

### IR v2 global symbol names

`hex_ida_cleanup` operation 25 uses two independent, synchronous leases.
The `n` parameter selects discovery (1), naming for export (2), or display
naming (3). The length parameter is the source byte count. Each packet
starts with a u32 name count, one u32 byte length per name, the UTF-8
source, then the concatenated UTF-8 names without terminators. The caller
reserves additional space within the lease for tables and output.

Discovery takes zero names. It returns the number of distinct visible
`unk_<hex>` spellings, in first-use order including declarations. The
first two words give the byte offset and length of a newline-separated
list of `0x` addresses. The caller copies this list and releases scratch
before calling the resolver. Each spelling gets one lookup even when two
spellings identify the same address. The host folds display `$` and `.`
to `_` and checks the shared C/POSIX dictionary. Missing or reserved
names occupy zero-length slots.

The second call repeats the same source with one name per discovered
spelling. The engine excludes comments and literals, aggregates scalar
and address uses by full address, and rejects name collisions. Success
returns the same count and two words for the edited source offset and
length. A zero output length means unchanged. Both phases reject malformed
sizes, mismatched counts, exhausted tables or scratch with -1. Limits are
32,768 distinct spellings and 8 MiB per lease. Automatic use fails closed.
Interactive tools keep the original unresolved spellings if the engine
is unavailable or rejects either phase. The host performs each name
lookup at most once. No JS rewriting pass is retried.

### ELF64 relocation write spans

For #10321, `hex_ida_cleanup(packet, bytes, count, machine, 27)` takes
a chunk of one little-endian ELF64 table. The bridge reads current
section and program headers, maps PT_DYNAMIC pointers to file offsets,
checks table and symbol bounds, and gathers only referenced records.
The shared C++ engine validates REL(A)COUNT prefixes, classifies entries,
expands RELR bitmaps and calculates write ranges for browser and worker
calls. This keeps address mapping in the file reader and avoids copying
the editable image into the engine's 8 MiB scratch lease. In the #10321
streaming regression, one RELA in a 1,201,280-byte image uses a 72-byte
packet. A 1,025-entry RELR table takes two calls with one reusable lease.

The six u32 header words hold table type (4 RELA, 9 REL, 19 RELR),
the remaining relative prefix within this chunk, a RELR cursor-valid bit,
a reserved zero and the low/high cursor words. Start each table with
a cleared cursor and retain the returned cursor for subsequent chunks.
Each 32-byte row holds the u64 offset or RELR word, u64 r_info and
referenced u64 st_size (zero if unknown), a u32 skip flag for unrelated
x86-64 targets and a u32 result. Results are 0 for no binding, 1 for
a RELATIVE constructor and 2 for a potential symbol binding. The bridge
reads names and explicit addends from the indexed file records.

The operation returns the number of u64 start/end pairs directly after
the rows. Ends are exclusive, with zero denoting 2^64. A RELR row may
produce up to 32 disjoint pairs. The host sends at most 1,024 rows per
call. Invalid relocation evidence returns -2. A malformed packet or
insufficient capacity returns -1. Both discard all prior chunks. An
unavailable operation leaves manual requests unresolved and raises
`AUTO_WASM_REQUIRED` for automatic materialization. See
`tests/ir-v2-elf-relocation.test.mjs` and `cpp/tests/test_wasm_batch_native.cpp`.

### IR v2 global materialization extents

`hex_ida_cleanup` operation 26 takes modes 1, 3, 5 or 6 for text, with the
UTF-8 source byte count. Reserve three u32s followed by that source and scratch in the
same lease (8 MiB maximum). The bridge blanks exact printer extern
declarations first. Other occurrences, including comments and literals,
participate in the scan. The scanner can blank Unicode whitespace bytes
in place, preserving byte positions.

Success returns the distinct spelling count (at most 32,768). The three
output words are the byte offsets of the row table and reference column
and the number of u32 references. Each row in first-use order has ten
u32s giving the spelling's source byte offset and length, flags, total
uses, access uses, exact and padded typed extents, then three exclusive
ends in the reference column. Starting at the previous row's final end
(or zero), those runs give indexed offsets, scaled pointer additions,
and raw byte additions, each in source order. A cast addition contributes
both its scaled and raw offsets. A finite offset outside 64 KiB forces
an extent above 65,536 and needs no reference entry.

Mode 1 uses the legacy format with the indexed BSS output width in
bits 3 and above. Mode 3 adds read evidence instead. Bit 3 indicates
an address escape, bits 4–20 encode the exclusive read end (65,537
signals overflow), and bit 21 marks a proven forward index. Mode 5
uses the same read fields and reserves bits 22 and above for the
independent BSS output width (0, 2, 4 or 8 bytes). A width requires
one indexed store and one return. The bridge must verify the actual
ELF extent separately. See REG-EXTENT-MODES in wasm-pseudoc-batch.

Mode 6 preserves the mode 5 fields. Immediately after the reference
column it appends two u32s per row in first-use order. These give the
minimum byte offset and exclusive upper bound of all proven reads for
selecting linked sections. The pair (0, 0) marks incomplete evidence.
A byte-pointer load can prove separation from a relocated table without
proving the size of an entire copied object. The separate mode 5 escape
and read-end fields keep their existing meanings. Both interactive and
automatic analysis use the WASM packet. An unavailable packet leaves
interactive storage unresolved and fails automatic analysis.

Mode 4 verifies an ELF guard slot. It requires a 24-byte header followed
by the exact image bytes. The length argument excludes the header.
The header holds the little-endian u64 slot address, then four u32s
for the relocation, symbol, spelling and linked-image flag (0 or 1).
It returns 1 for a verified slot, 0 for insufficient evidence, and -1
for an invalid packet. It never parses the image as source text.

Bit 0 marks a declaration or definition found after masking comments
and literals. Bit 1 marks a scaled index requiring the existing
masked-table proof. Bit 2 marks dynamic access. Raw string tails still
require the byte source. The bridge owns the result before releasing
scratch and invoking readers. Invalid modes, lengths, exhausted tables
and insufficient space return -1. If the required packet is unavailable
or invalid, interactive callers leave storage unresolved. Automatic
and engine-only callers fail with `AUTO_WASM_REQUIRED`.

#### Automatic type and structure bindings (UCT1)

`hex_engine_user_ctx_bind_var_struct(0, 0x31544355, packet, byteCount)` reserves a previously invalid null-slot call. The existing scalar form is unchanged. Call once after context reset and optional flags and renames, before populating any type, structure-field or binding table. On failure the batch publishes none of these tables. The bridge resets the context and automatic decompilation reports `AUTO_WASM_REQUIRED` on rejected overlays, including engines without UCT1.

The packet begins with a little-endian u32 receiver mode (0 for normal processing, 1 to check x86 receiver renames, 2 to also bind unclaimed x86 receiver slots to the class from the flags). Ordered records follow to the end of the packet. Each contains five little-endian u32 values (kind, name bytes, type bytes, field offset, field size), then the two unpadded UTF-8 slices. Kind 1 registers a variable type. Kind 2 declares a structure, including an empty one, with an empty type slice. Kind 3 adds a field of the preceding declaration. Types precede declarations. Up to 256 type records, 16,384 total records and 8 MiB are accepted subject to existing context and scratch capacities. Explicit matching slots bind first, then the first matching parameter in source order supplies each unclaimed register alias. This uses one scratch allocation and one native call for the note types, structures and bindings. No pseudocode or expanded alias strings are returned.

### x86-64 read-modify-write batches

`hex_auto_xref` command 23 accepts 1–65,536 x86-64 scanner records and
1–n nonempty groups in the last argument. The packet has exactly
`3 + 3 * groups + 11 * n` u32 words. The first three are the remaining
output limit (0–262,144), previous truncation bit and exclusive load
cutoff (next chunk start relative to the packet origin, all ones at EOF).
Each group has a relative chunk start (at most 0x7fffffff and below
the cutoff), record count and `guardBytes | (scannerCapacity << 8)`,
followed by that many 20-byte records from `hex_scan_x86_64_rmw_fields`.
The guard is 0–16 and capacity is 1–16,384. A first group with zero
start and policy carries previous overlap records. The final 6n words
are scratch. Load, arithmetic and store offsets must be nondecreasing
within a record and below 960 KiB.

The engine excludes loads inside the guard, sorts by load and store,
and keeps the largest flags byte per pair, breaking ties by first
occurrence. The output header is emitted count, truncation bit and
carry count. A saturated scanner group or excess distinct pairs set
truncation. Emitted records use packet-relative offsets. Carry records
follow and use offsets relative to the next chunk. The host keeps the
absolute packet origin outside the u32 columns.

#### Automatic instruction verification (`cpp/src/analysis/auto_verify.cpp`)

- `hex_auto_verify_candidate(uint32_t* buf, uint32_t bytes, uint32_t n, uint32_t flags, uint32_t strings, uint32_t input) -> HexStatus` retains the existing 68-word result when bit 6 of `flags` is clear. Bits 7 and above are invalid.
- Bit 6 (`0x40`) requests behavior, ABI v2 and function fingerprint results from the same `n` ARM64 words at `buf + 86`. This mode requires 1–6000 words and at least 152 workspace bytes in addition to the input. The workspace must also accommodate the existing candidate analysis. The scanners reuse it after that analysis. `input` counts 32-bit words, including alignment padding, and must be even.
- On `HEX_OK` with bit 6 set, `buf[16]` contains the raw `hex_fingerprint_simhash_version()` and `buf[17]` contains 152. At `buf + input`, the byte offsets are 0 for the 32-byte behavior record, 32 for the 56-byte ABI v2 record and 88 for the 64-byte fingerprint record. Each record uses its standalone scanner layout, including the ABI scanner’s truncation flag above 4096 words. Copy the records before resetting scratch. Reject a failed call or missing size marker.
- `hex_auto_verify` keeps its original layout when bit 31 of `names` is clear.
  Set this bit for 1–6,000 rows and a symbol count of 0–8,192 in the
  remaining bits. Summary words 14 and 15 give version 2 and the packed
  length in words, `3*steps + 15*n + 12*updates`. The packet begins
  `16 + 60*n` words from the summary in the original scratch allocation.
  It contains three words per step (u64 value and packed row, operation,
  source, other, origin and clamp at bits 0, 13, 19, 21, 28 and 31),
  ten per row (u64 immediate, target and threshold, then bytes for the
  operation, widths, comparison, operands, projection, destinations,
  writeback, base and ordered unique reads), eight per sorted update
  (u64 source offset, root, u16 row and load, base/source/size/register
  bytes, first step, count/score/origin bytes and operation), four per
  field (u64 offset, flags and guard or kind for each row then update),
  then one self mask per row. All-ones register fields represent absence.
