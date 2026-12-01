# Round 2 — IDA Supremacy Measurement

- **HEAD SHA**: `2033c52d449ecc183a025e6510599f2680a92787`
- **GitHub Actions Run ID**: `46443568990` (`IDA Supremacy Benchmark`, `ida-supremacy/integrated`)
- **Conclusion**: `success` (workflow completed; `mismatch` regressed 25→156 due to newly-tested functions after prototype/lifting changes — diagnosing & fixing immediately in Round 3!)
- **Artifacts**: `ida-supremacy-codefuse-results`, `ida-supremacy-holdout-results`

## Changes in Round 2 (4 Parallel Lanes + DWARF Hook)
1. **Lane 1 (`js/core/hex-engine-bridge.js`, `js/decompile.js`)**: Capped inline `static` helper emission (`MAX_INLINE_HELPER_WORDS=64`, `MAX_INLINE_HELPER_LINES_PER_CALLER=120`), added per-binary memoization caches (`CALLEE_HELPER_CACHE`, `CALLEE_ARGREG_CACHE`), fixed `applyFunctionPrototypeToC` for last-def + K&R `{` headers, and forwarded DWARF options into `liftReexecutableLines`.
2. **Lane 2 (`js/platform/analysis-result.js`, `js/symbols.js`, `js/analysis/query/app-adapter.js`, `js/decompiler/ida-pointers.js`, `js/decompiler/ida-style.js`)**: Wired DWARF struct/union layouts and per-function struct-pointer bindings through to `rewritePointers` (`p->field` recovery + self-contained struct prelude).
3. **Lane 3 (`js/decompiler/ida-frame.js`)**: Fixed void/tail-call epilogues, no-op `sp` save/restore, `_Alignas(16)` stack buffers, and shrink-wrapped prologues — reducing non-alloca `__hex_stack_frame` user functions to **0** (all 38 remaining are genuine `vla_stack` (20) + `alloca_usage` (18)).
4. **Lane 4 (`js/decompiler/ida-structure.js`)**: Hardened `structureStateMachine` (inline SIMD loops, noreturn calls) and added loop `break`/`continue`, noreturn dead-goto, cross-brace `if-goto`, and range-guarded switch pruning passes.

## Conditions 1–13 Status Table (Round 0 → Round 1 → Round 2)

| # | Condition | Round 0 | Round 1 | Round 2 | Target | Status |
|---|---|---|---|---|---|---|
| 1 | `complete` (overall / min compiler×opt) | 58.08% / 46.60% | 95.75% / 95.34% | **95.95% / 95.48%** | ≥ 95% (all ≥ 90%) | **PASS (2 rounds)** |
| 2 | Body lines Hex/IDA | 1.978x | 1.579x | **1.231x** (124,895 / 101,495) | ≤ 1.10x | FAIL |
| 3 | Casts Hex/IDA | 5.671x | 3.877x | **3.341x** (47,320 / 14,164) | ≤ 1.30x | FAIL |
| 4 | Register leak lines Hex vs IDA | 99,474 | 78,118 | **55,695** vs 37,872 (1.47x) | ≤ 37,872 | FAIL |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | 1,213 | 53 | **0** (38 total: 20 `vla_stack` + 18 `alloca_usage`) | 0 | **PASS** |
| 6 | `goto` count Hex vs IDA | 844 | 3,706 | **356** vs 322 (1.11x) | ≤ 322 | FAIL (-34 needed) |
| 7 | Differential (`match / mismatch / hex_only_crashes / uncompilable_hex`) | 2491 / 25 / 12 / 11 | 2502 / 25 / 6 / 0 | **2631 / 156 / 7 / 0** | ≥2531 / 0 / 0 / ≤5 | FAIL (`mismatch` regressed — fix #1 in Round 3) |
| 8 | Holdout `partial` / `__hex_state` | zstd 80.96% / 57.74% | zstd 28.05% / 0.76% | zstd **18.91% / 0.00%**, brotli **21.12% / 0.43%**, lz4 **11.83% / 0.00%** | ≤ 10% / ≤ 1% | FAIL (`__hex_state` **PASS** on all!) |
| 9 | DWARF structs & fields (`*(T*)(p+off)` in `-g`) | 843 funcs (7,851) | 623 funcs (2,597) | 658 funcs (2,696) | 0 | FAIL |
| 10 | Stripped function discovery ratio | 100.0% | 100.0% | **100.0% / 100.0%** | ≥ 98% | **PASS (2+ rounds)** |
| 11 | Holdout speed (10MB `.so` / `ubuntu-latest`) | zstd 134.1s | zstd 114.6s | **zstd 35.62s** (est 10MB 35.98s), brotli 18.85s, lz4 11.83s | ≤ 60s | **PASS** |
| 12 | Mapping symbols (`$x`, etc.) | 160 + 3 | 0 + 0 | **0 + 0** | 0 | **PASS (2 rounds)** |
| 13 | Blind 200-func readability | NOT RUN | NOT RUN | NOT RUN | ≥ 60% | NOT RUN |
