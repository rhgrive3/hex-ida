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
- `1u << 2` (`HEX_DECOMP_LOSS_DROPPED_TAIL_CALL`): Tail call could not be preserved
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
  Mode 20 runs mode 18's raw kind-7 expressions with IDs 0–31. It writes
  the union of matching ID bits for each input at the end of the buffer
  in input order and returns the number of masks, including misses.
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

### Automatic analysis batches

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
- Tree 50 accepts up to 131072 read-modify-write hits with a four-word
  header, n u64 addresses, n handles, m hash slots, n prior counts if
  flag 1 is set, and one byte per hit padded to a u32 boundary. Bits 0
  and 1 mark current and prior clamping. Header word 0 returns the number
  of distinct addresses. Each output pair is the first ordinal in the
  current packet with its clamp bit at 31 and the cumulative count.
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
