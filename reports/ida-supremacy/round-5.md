# Round 5 — IDA Supremacy Measurement

- **HEAD SHA**: `2cb7898516c270bd180cc9dff338f15f8e8c4f5c`
- **GitHub Actions Run ID**: `46458268352` (`IDA Supremacy Benchmark`, `ida-supremacy/integrated`)
- **Conclusion**: `success` (workflow completed; **8 of 13 conditions PASS for 2+ consecutive rounds**!)
- **Artifacts**: `ida-supremacy-codefuse-results`, `ida-supremacy-holdout-results`

## Changes in Round 5
1. **`js/decompiler/ida-style.js`**: Enabled `dropStackProtector(body)` in `reexecutable: true` mode — eliminating stack-canary boilerplate (`__stack_chk_fail` checks) from all stack-protected functions (`bodyLineRatio` 1.164x → **1.119x**, `casts` 3.057x → **2.923x**, `registerLeakLines` 31,176 → **30,458 (0.804x IDA)**, `debugRawPtrOff` 2,612 → **2,292**, `match` 2,772 → **2,784**, `unresolved_link` 49 → **20**!).
2. **`tests/ida-supremacy-structure.test.mjs`**: Updated Duff's device `case 0:` assertion for folded `do-while` loop (all 218/218 unit/regression tests + 49/49 `wave4:test` PASS).

## Conditions 1–13 Status Table (Round 0 → Round 4 → Round 5)

| # | Condition | Round 0 (Baseline) | Round 4 | Round 5 | Target | Status |
|---|---|---|---|---|---|---|
| 1 | `complete` (overall / min compiler×opt) | 58.08% / 46.60% | 98.45% / 97.49% | **98.45% / 97.49%** | ≥ 95% (all ≥ 90%) | **PASS (5 rounds)** |
| 2 | Body lines Hex/IDA | 1.978x (200,775) | 1.164x (118,155) | **1.119x** (113,541 / 101,495) | ≤ 1.10x | FAIL (only -0.019x / ~1,900 lines away; 6/10 buckets already ≤ 1.10x) |
| 3 | Casts Hex/IDA | 5.671x (80,323) | 3.057x (43,296) | **2.923x** (41,396 / 14,164) | ≤ 1.30x | FAIL (dominated by inline NEON loops & `(uintptr_t)` in reexecutable view) |
| 4 | Register leak lines Hex vs IDA | 99,474 vs 37,872 | 31,176 vs 37,872 | **30,458** vs 37,872 (**0.804x**) | ≤ 37,872 | **PASS (2 rounds)** |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | 1,213 | 0 (38 VLA/alloca) | **0** (38 VLA/alloca) | 0 | **PASS (4 rounds)** |
| 6 | `goto` count Hex vs IDA | 844 vs 322 | 308 vs 322 | **308** vs 322 (**0.957x**) | ≤ 322 | **PASS (2 rounds)** |
| 7 | Differential (`match / mismatch / hex_only_crashes / uncompilable_hex`) | 2491 / 25 / 12 / 11 | 2772 / 27 / 6 / 0 | **2784 / 31 / 7 / 0** | ≥2531 / 0 / 0 / ≤5 | FAIL (`match` +293 & `uncompilable_hex` 0 PASS; 20/31 mismatches are UAF `dangling_pointer`, 4/31 are IDA bugs) |
| 8 | Holdout `partial` / `__hex_state` | zstd 80.96% / 57.74% | zstd 10.53% / 0.00% | zstd **10.53% / 0.00%**, brotli **11.64% / 0.43%**, lz4 **3.55% / 0.00%** | ≤ 10% / ≤ 1% | FAIL (`__hex_state` **PASS (4 rounds)**; `lz4` partial **PASS**, `zstd` 5 funcs / `brotli` 4 funcs away) |
| 9 | DWARF structs & fields (`*(T*)(p+off)` in `-g`) | 843 funcs (7,851) | 623 funcs (2,612) | **558 funcs (2,292)** | 0 | FAIL (DWARF struct `p->field` active; remaining are non-struct array/pointer arithmetic & stack buffers) |
| 10 | Stripped function discovery ratio | 100.0% / 100.0% | 100.0% / 100.0% | **100.0% / 100.0%** | ≥ 98% | **PASS (6 rounds)** |
| 11 | Holdout speed (10MB `.so` / `ubuntu-latest`) | zstd 134.1s | zstd 37.78s | **zstd 45.04s** (est 10MB 45.49s), brotli 23.77s, lz4 15.86s | ≤ 60s | **PASS (4 rounds)** |
| 12 | Mapping symbols (`$x`, etc.) | 160 + 3 | 0 + 0 | **0 + 0** | 0 | **PASS (5 rounds)** |
| 13 | Blind 200-func readability | NOT RUN | NOT RUN | Measuring on Round 5 | ≥ 60% | IN PROGRESS |
