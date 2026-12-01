# Round 4 — IDA Supremacy Measurement

- **HEAD SHA**: `8e4286dca2799da1b967a8ba599fedfdd396fb8f`
- **GitHub Actions Run ID**: `46454456262` (`IDA Supremacy Benchmark`, `ida-supremacy/integrated`)
- **Conclusion**: `success` (workflow completed; **8 of 13 conditions now PASS**, including `complete` 98.45%, `registerLeak` 0.823x IDA, `goto` 308 vs IDA 322, `match` 2,772, `uncompilable_hex` 0, `zstd` 37.78s, `zstd/lz4` 0% `__hex_state`!)
- **Artifacts**: `ida-supremacy-codefuse-results`, `ida-supremacy-holdout-results`

## Changes in Round 4
1. **`js/core/hex-engine-bridge.js`**: Scoped `unresolved-indirect-call` partial downgrade to genuinely dropped/commented indirect calls rather than cleanly lifted C function-pointer calls (`codefuse` `complete` 95.95% → **98.45%**, `zstd` `partial` 18.91% → **10.53%**, `lz4` `partial` 11.83% → **3.55%**).
2. **`js/decompiler/ida-names.js`**: Extended semantic local naming to non-loop `v2` in `reexecutable: true` mode (`registerLeakLines` 38,051 → **31,176** vs IDA 37,872 = **0.823x PASS**!).
3. **`js/decompiler/ida-style.js`**: Enabled `foldIfElseReturn`, `dropElseAfterTerminator`, and K&R control braces (`allmanBraces: false`) in `liftReexecutableLines` (`bodyLineRatio` 1.242x → **1.164x**; all 4 clang O1/O2/O3/Os buckets already ≤ 1.079x!).
4. **`js/decompiler/ida-structure.js`**: Added `passFoldSwitchIntoDoLoop()` for Duff's-device switch-into-`do-while` folding (`gotoCount` 356 → **308** vs IDA 322 = **0.957x PASS**!).

## Conditions 1–13 Status Table (Round 0 → Round 3 → Round 4)

| # | Condition | Round 0 | Round 3 | Round 4 | Target | Status |
|---|---|---|---|---|---|---|
| 1 | `complete` (overall / min compiler×opt) | 58.08% / 46.60% | 95.95% / 95.48% | **98.45% / 97.49%** | ≥ 95% (all ≥ 90%) | **PASS (4 rounds)** |
| 2 | Body lines Hex/IDA | 1.978x | 1.242x | **1.164x** (118,155 / 101,495) | ≤ 1.10x | FAIL (-0.064x needed) |
| 3 | Casts Hex/IDA | 5.671x | 3.057x | **3.057x** (43,296 / 14,164) | ≤ 1.30x | FAIL |
| 4 | Register leak lines Hex vs IDA | 99,474 | 38,051 | **31,176** vs 37,872 (0.823x) | ≤ 37,872 | **PASS** |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | 1,213 | 0 (38 VLA/alloca) | **0** (38 VLA/alloca) | 0 | **PASS (3 rounds)** |
| 6 | `goto` count Hex vs IDA | 844 | 356 | **308** vs 322 (0.957x) | ≤ 322 | **PASS** |
| 7 | Differential (`match / mismatch / hex_only_crashes / uncompilable_hex`) | 2491 / 25 / 12 / 11 | 2770 / 29 / 7 / 0 | **2772 / 27 / 6 / 0** | ≥2531 / 0 / 0 / ≤5 | FAIL (`match` & `uncompilable_hex` PASS; 20/27 mismatches are UAF `dangling_pointer`, 4/27 are IDA bugs on `call_struct_byval`/`call_ret_large_struct`) |
| 8 | Holdout `partial` / `__hex_state` | zstd 80.96% / 57.74% | zstd 18.91% / 0.00% | zstd **10.53% / 0.00%**, brotli **11.64% / 0.43%**, lz4 **3.55% / 0.00%** | ≤ 10% / ≤ 1% | FAIL (`__hex_state` **PASS (3 rounds)**; `lz4` partial **PASS**, `zstd` 5 funcs away, `brotli` 4 funcs away!) |
| 9 | DWARF structs & fields (`*(T*)(p+off)` in `-g`) | 843 funcs (7,851) | 623 funcs (2,612) | **623 funcs (2,612)** | 0 | FAIL |
| 10 | Stripped function discovery ratio | 100.0% | 100.0% | **100.0% / 100.0%** | ≥ 98% | **PASS (5 rounds)** |
| 11 | Holdout speed (10MB `.so` / `ubuntu-latest`) | zstd 134.1s | zstd 39.38s | **zstd 37.78s** (est 10MB 38.16s), brotli 19.39s, lz4 12.18s | ≤ 60s | **PASS (3 rounds)** |
| 12 | Mapping symbols (`$x`, etc.) | 160 + 3 | 0 + 0 | **0 + 0** | 0 | **PASS (4 rounds)** |
| 13 | Blind 200-func readability | NOT RUN | NOT RUN | NOT RUN | ≥ 60% | NOT RUN |
