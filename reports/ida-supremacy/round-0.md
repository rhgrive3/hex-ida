# Round 0 (Baseline) — IDA Supremacy Measurement

- **HEAD SHA**: `ab076f1273566fd0ad85ca57a47d01896eae87bc` (base `b7f57b654` + workflow/measurement scripts only)
- **GitHub Actions Run ID**: `46404618096` (`IDA Supremacy Benchmark`, `ida-supremacy/integrated`)
- **Conclusion**: `success` (workflow completed; `ida-differential --gate` failed as expected on baseline)
- **Artifacts**: `ida-supremacy-codefuse-results`, `ida-supremacy-holdout-results`

## Conditions 1–13 Status Table

| # | Condition | Baseline (Round 0) | Target | Status |
|---|---|---|---|---|
| 1 | `complete` (user funcs / min compiler×opt) | **58.08%** (4,498/7,744), min `clang_O0` **46.60%** | ≥ 95% (all buckets ≥ 90%) | FAIL |
| 2 | Body lines Hex/IDA | **1.978x** (200,775 / 101,495) | ≤ 1.10x | FAIL |
| 3 | Casts Hex/IDA | **5.671x** (80,323 / 14,164) | ≤ 1.30x | FAIL |
| 4 | Register leak lines Hex vs IDA | **99,474** vs 37,872 (2.63x) | ≤ IDA (37,872) | FAIL |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | **1,213** functions | 0 | FAIL |
| 6 | `goto` count Hex vs IDA | **844** vs 322 (2.62x) | ≤ IDA (322) | FAIL |
| 7 | Differential (`match` / `mismatch` / `hex_only_crashes` / `uncompilable_hex`) | **2491 / 25 / 12 / 11** | ≥2531 / 0 / 0 / ≤5 | FAIL |
| 8 | Holdout `partial` / `__hex_state` | zstd **80.96% / 57.74%**, brotli **81.03% / 57.33%**, lz4 **81.07% / 27.22%** | ≤ 10% / ≤ 1% | FAIL |
| 9 | DWARF structs & fields (`*(T*)(p+off)` in `-g` funcs) | **843/3,873** funcs (7,851 sites) | 0 | FAIL |
| 10 | Stripped function discovery ratio | zstd **100.0%**, brotli **100.0%** | ≥ 98% | PASS |
| 11 | Holdout speed (10MB `.so` on `ubuntu-latest`) | zstd (9.9MB): **134.1s** (stripped 70.4s) | ≤ 60s | FAIL |
| 12 | Mapping symbols (`$x`, `$d`, etc.) | **160** (codefuse) + **3** (holdout) | 0 | FAIL |
| 13 | Blind 200-func readability (Hex win+tie) | Not yet run (defer until structural gaps shrink) | ≥ 60% | NOT RUN |

## Per-(Compiler, Optimization) Breakdown (Round 0)

| Bucket | Complete | Rate | Line Ratio | Cast Ratio | Pseudo-Stack | Goto (Hex/IDA) |
|---|---:|---:|---:|---:|---:|---:|
| `clang_O0` | 370/794 | 46.60% | 2.390x | 8.231x | 310 | 88/14 |
| `gcc_O0` | 376/796 | 47.24% | 2.379x | 6.326x | 131 | 0/16 |
| `clang_O1` | 496/778 | 63.75% | 1.742x | 4.196x | 104 | 44/38 |
| `gcc_O1` | 468/784 | 59.69% | 1.974x | 4.563x | 100 | 0/18 |
| `clang_O2` | 466/744 | 62.63% | 1.721x | 5.781x | 82 | 306/56 |
| `gcc_O2` | 468/778 | 60.15% | 1.922x | 4.519x | 108 | 0/24 |
| `clang_O3` | 466/744 | 62.63% | 1.768x | 6.044x | 84 | 306/54 |
| `gcc_O3` | 476/798 | 59.65% | 2.072x | 6.662x | 110 | 0/60 |
| `clang_Os` | 460/744 | 61.83% | 1.790x | 5.540x | 86 | 72/24 |
| `gcc_Os` | 452/784 | 57.65% | 2.119x | 4.385x | 98 | 28/18 |
