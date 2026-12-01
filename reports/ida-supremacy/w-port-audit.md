# Selective Port Audit: `origin/wasm-supremacy/w5..w7-integrated` (`f591858`) → `main` (`d641fc3b4`)

## 1. Summary
`origin/wasm-supremacy/w5..w7-integrated` (`f591858`) was audited file-by-file against `main` (`d641fc3b4`, post-PR #9847 C++20 WASM migration) and Run `46660093553` (`1924834` baseline).
Instead of blind-merging `w5..w7-integrated` (which regressed `gotoRatio` to `4.58x`, `castRatio` to `4.65x`, and disguised `pseudoStack=0` via `local_buf` renaming), only verified beneficial passes were cleanly ported to the C++20 WASM pipeline.

## 2. Kept (Ported) Changes

| Component / Pass | Source in `w5..w7` (`f591858`) | Target on `main` | Rationale & Expected Impact |
|---|---|---|---|
| Stack Canary / Callee-Save Spill Helpers | `arm64_frame_helpers.hpp` | `cpp/src/decompiler/passes/arm64_frame_helpers.hpp` | Filters `stack_chk_guard` / `stack_chk_fail` and callee-save spills from inflating stack-frame variable counts (`pseudoStack`). |
| `x29` SP Alias Promotion & `__builtin_alloca` Dynamic SP Split | `arm64_general_emit.cpp`, `arm64_ir_pipeline.cpp` | `cpp/src/decompiler/passes/arm64_general_emit.cpp`, `cpp/src/decompiler/passes/arm64_ir_pipeline.cpp` | Eliminates `3/*` `vla_stack` / `alloca_usage` pseudo-stack arrays legitimately (without renaming `__hex_stack_frame` to `local_buf`). |
| `SUB/ADD sp` Prologue Frame Size Recovery & Multi-Call Scratch Reuse | `arm64_frame_multicall_emit.cpp` | `cpp/src/decompiler/passes/arm64_frame_multicall_emit.cpp` | Improves multi-call stack slot reuse and reduces redundant stack temporaries. |
| `CSEL`/`CSINC`/`CSINV`/`CSNEG` & `CBNZ`/`CBZ` / `TBNZ`/`TBZ` Clean Folding | `arm64_simple_emit.cpp`, `arm64_memory_emit.cpp`, `ir_optimizer.cpp` | `cpp/src/decompiler/passes/arm64_simple_emit.cpp`, `arm64_memory_emit.cpp`, `ir_optimizer.cpp` | Reduces ternary/branch noise and intermediate casts while keeping `goto <= 312`. |
| `stack_web` & `c_emitter` Type/Cast Hygiene | `stack_web.cpp`, `c_emitter.cpp` | `cpp/src/decompiler/stack_web.cpp`, `cpp/src/decompiler/c_emitter.cpp` | Propagates cleaner element types across stack webs and reduces redundant `(uint64_t)` / pointer casts. |
| User Context & Provenance Application | `user_context_apply.cpp`, `hex_region_decomp.hpp` | `cpp/src/decompiler/user_context_apply.cpp`, `cpp/include/hex_region_decomp.hpp` | Preserves user-supplied names/types cleanly in the C++20 WASM emitter. |

## 3. Discarded (Rejected) Changes

| Component / Pass | Source in `w5..w7` (`f591858`) | Reason for Rejection |
|---|---|---|
| `__hex_stack_frame` → `local_buf` Renaming | `w5..w7` frame emitter | Cosmetic disguise that bypassed `PSEUDO_STACK_RE` (`pseudoStack: 38 -> 0` artificially) and broke `ida_frame_match.cpp`. |
| `arm64_readable_emitter.cpp` + `c11_safe_post` | `w5..w7` emitter | Collided with PR #9847's C++20 `ida_*_wasm.cpp` pipeline and caused `gotoRatio 4.58x` and `castRatio 4.65x` regressions. |
| `dead_inst` Placeholder / `if (0)` Emission | `w5..w7` IR fallback | Emitted dead placeholder statements that degraded semantic clarity and increased `bodyLineRatio`. |
| Unbounded Budget Inflation | `w5..w7` experimental limits | Violated Prompt 6 performance/memory constraints (open ≤120s, RSS ≤6GB, p95 ≤2s). |

## 4. Non-Regression Gates (vs. Run `46660093553` `1924834` Baseline)
- `completeRate`: baseline `99.51%` (target `> 99.51%`)
- `pseudoStack`: baseline `38` (target `< 38` without `local_buf` disguise)
- `castRatio`: baseline `1.963` (target `<= 1.963`)
- `goto`: baseline `312` (target `<= 312`)
- `bodyLineRatio`: baseline `1.071` (target `<= 1.10`)
- `mismatch`: baseline `29` (target `<= 29`)
- `hex_only_crashes`: baseline `5` (target `<= 5`)
- `holdout partial`: below baseline zstd `5.3%`, brotli `8.2%`, lz4 `2.4%`
