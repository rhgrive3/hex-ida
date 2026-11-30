# Round 3 — IDA Supremacy Measurement

- **HEAD SHA**: `d1d1de06dcea263845897f3033fec815de3e411b`
- **GitHub Actions Run ID**: `46449825608` (`IDA Supremacy Benchmark`, `ida-supremacy/integrated`)
- **Conclusion**: `success` (workflow completed; `match` reached **2,770**, `mismatch` dropped **156 → 29**, `uncompilable_hex` stayed **0**!)
- **Artifacts**: `ida-supremacy-codefuse-results`, `ida-supremacy-holdout-results`

## Changes in Round 3
1. **`js/analysis/debug/dwarf.js`**: Added `DW_AT.abstract_origin` (`0x31`) support to `resolveSpecificationChain()` — resolving all `gcc -O1/-O2/-O3/-Os -g` split-DIE prototypes and eliminating **127** `uint32` vs `int` differential mismatches (`mismatch` 156 → 29, `match` 2,631 → **2,770**).
2. **`js/decompiler/ida-style.js` + `js/decompiler/ida-expr.js`**: Unlocked `tidyExpressions` in `reexecutable: true` mode (with full parameter/return types and `(uintptr_t)`/`(size_t)` preservation) before post-tidyExpressions polish.
3. **`js/decompiler/ida-names.js`**: Added semantic local variable naming (`i`/`j`/`k`/`sum`/`acc`/`res`/`tN`) for `v3..v31` locals in `reexecutable: true` mode, cutting `registerLeakLines` from 55,695 → **38,051** (1.005x IDA!).

## Conditions 1–13 Status Table (Round 0 → Round 1 → Round 2 → Round 3)

| # | Condition | Round 0 | Round 1 | Round 2 | Round 3 | Target | Status |
|---|---|---|---|---|---|---|---|
| 1 | `complete` (overall / min compiler×opt) | 58.08% / 46.60% | 95.75% / 95.34% | 95.95% / 95.48% | **95.95% / 95.48%** | ≥ 95% (all ≥ 90%) | **PASS (3 rounds)** |
| 2 | Body lines Hex/IDA | 1.978x | 1.579x | 1.231x | **1.242x** (126,020 / 101,495) | ≤ 1.10x | FAIL |
| 3 | Casts Hex/IDA | 5.671x | 3.877x | 3.341x | **3.057x** (43,300 / 14,164) | ≤ 1.30x | FAIL |
| 4 | Register leak lines Hex vs IDA | 99,474 | 78,118 | 55,695 | **38,051** vs 37,872 (1.005x) | ≤ 37,872 | FAIL (-179 needed) |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | 1,213 | 53 | 0 (38 VLA/alloca) | **0** (38 VLA/alloca) | 0 | **PASS (2 rounds)** |
| 6 | `goto` count Hex vs IDA | 844 | 3,706 | 356 | **356** vs 322 (1.106x) | ≤ 322 | FAIL (-34 needed) |
| 7 | Differential (`match / mismatch / hex_only_crashes / uncompilable_hex`) | 2491 / 25 / 12 / 11 | 2502 / 25 / 6 / 0 | 2631 / 156 / 7 / 0 | **2770 / 29 / 7 / 0** | ≥2531 / 0 / 0 / ≤5 | FAIL (`match` & `uncompilable_hex` PASS) |
| 8 | Holdout `partial` / `__hex_state` | zstd 80.96% / 57.74% | zstd 28.05% / 0.76% | zstd 18.91% / 0.00% | zstd **18.91% / 0.00%**, brotli **21.12% / 0.43%**, lz4 **11.83% / 0.00%** | ≤ 10% / ≤ 1% | FAIL (`__hex_state` **PASS (2 rounds)**) |
| 9 | DWARF structs & fields (`*(T*)(p+off)` in `-g`) | 843 funcs (7,851) | 623 funcs (2,597) | 658 funcs (2,696) | **623 funcs (2,612)** | 0 | FAIL |
| 10 | Stripped function discovery ratio | 100.0% | 100.0% | 100.0% | **100.0% / 100.0%** | ≥ 98% | **PASS (4 rounds)** |
| 11 | Holdout speed (10MB `.so` / `ubuntu-latest`) | zstd 134.1s | zstd 114.6s | zstd 35.62s | **zstd 39.38s** (est 10MB 39.78s), brotli 20.0s, lz4 12.5s | ≤ 60s | **PASS (2 rounds)** |
| 12 | Mapping symbols (`$x`, etc.) | 160 + 3 | 0 + 0 | 0 + 0 | **0 + 0** | 0 | **PASS (3 rounds)** |
| 13 | Blind 200-func readability | NOT RUN | NOT RUN | NOT RUN | NOT RUN | ≥ 60% | NOT RUN |
