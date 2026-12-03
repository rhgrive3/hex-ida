# WO-5 B4: Size-Limit & Reason-Code Audit

Audit of `64 * 1024 * 1024` (64 MiB) and whole-file size caps across `js/`.

| Location | Previous Behavior | Category | Action Taken / Status |
|---|---|---|---|
| `js/app.js:1415` (`resolveStrippedObjcMethods`) | Skipped ObjC recovery > 64 MiB & called whole-file `file.arrayBuffer()` <= 64 MiB | (a) Eliminated via `RangeReader` | Replaced with `resolveStrippedObjcMethodsFromReader` (reads only ObjC/metadata sections, removes 64 MiB file cap; emits `objc_method_recovery:size-limit` only if packed metadata exceeds 64 MiB) |
| `js/app.js:3775` (`ensureSwift`) | Skipped fast local read > 64 MiB & called whole-file `file.arrayBuffer()` <= 64 MiB | (a) Eliminated via `RangeReader` | Replaced with `RangeReader.fromAny(file)` range reads |
| `js/platform/worker.js:21` (`SUBTLE_SHA256_MAX_BYTES`) | Allocated whole-file `ArrayBuffer` up to 64 MiB | (a) Eliminated via streaming | Lowered threshold to 1 MiB; files > 1 MiB stream in 1 MiB slices via `IncrementalSha256` |
| `js/platform/worker.js:500` (`DWARF_PREFETCH_MAX_BYTES`) | Silently returned `null` when DWARF > 64 MiB | (c) → (b) Hard cap + reason code | Emits `recordFallback('dwarf_prefetch:size-limit')` |
| `js/analysis/wasm-input-builder.js` (`MAX_CODE_BYTES` / `MAX_TOTAL_IMAGE_BYTES`) | Clamped code/sections without telemetry reason code | (c) → (b) Hard cap + reason code | Uses `RangeReader` for slice reads and emits `recordFallback('wasm_input_builder:size-limit')` |
| `js/bytesource/range-reader.js` (`Number.MAX_SAFE_INTEGER`) | N/A (new) | (b) Hard cap + reason code | Rejects > 2^53-1 with `RangeReaderError(..., 'size-exceeds-safe-integer')` and `recordFallback('range_reader:size-limit')` |
| `js/ui/binexport2-writer.js:73` (`MAX_BINEXPORT2_BYTES`) | Export output safety cap | (b) Necessary hard cap | Kept as output cap |
| `js/userscript/{loader,decompress,chatgpt-sandbox-host}.js` | Runtime bundle integrity cap | (b) Necessary hard cap | Owned by WO-2 |
| `js/binary/{macho,elf,pe}-budget.js`, `js/metadata/provider.js` | Structured parser budgets | (b) Necessary hard cap | Bounded budgets return `partial` / budget errors |
