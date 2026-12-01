# IDA Supremacy Benchmark — Round 13

- **Pushed HEAD SHA**: `2fd809ed4e93dc81fc2cf00fc26db41002746f51`
- **GitHub Actions Run ID**: `46550605599` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 13**:
  - `js/core/hex-engine-bridge.js`: Added strict UTF-8 multi-byte validation & decoding to `formatCStringBytes`, inlining UTF-8 `.rodata` string literals directly instead of emitting `static uint8_t` byte arrays + `(const char *)&global_XXXX` casts.
  - `js/decompiler/ida-style.js`:
    - Fixed `^(\s+)` → `^(\s*)` across `foldDeadParamAliasDecls`, `foldDwarfPtrParamShadows`, `deadGlobRe`, and `cleanupReexecutableCasts` (since `idaStyleLines` stores `indent` separately from `.text`).
    - Moved `retypePointers(..., true)` after `rewritePointers` and added `cleanupReexecutableCasts` (collapsing redundant double casts, stripping `(size_t)` on plain integer args, stripping `(const char *)` before string literals, pruning dead `reg = (uintptr_t)&global_XXXX;` after string inlining).

## 13-Condition Gate Table (Round 13 vs Round 12)

| # | Condition | Target | Round 12 (`46547937195`) | Round 13 (`46550605599`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 98.71% (min `clang_O3` 98.12%) | **98.71%** (min `clang_O3` **98.12%**) | **PASS (13)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.110x (112,676 / 101,495) | **1.091x** (110,706 / 101,495; -1,970 lines) | **PASS (NEW!)** |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.253x (31,905 / 14,164) | **2.077x** (29,421 / 14,164; -2,484 casts, NEW RECORD) | FAIL |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,498 (0.805x) | **30,412 (0.803x)** (NEW RECORD) | **PASS (10)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total: all `vla_stack`/`alloca_usage`) | **0** (38 total) | **PASS (12)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (10)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2788 / 27 / 7 / 0 | 2785 / 28 / 7 / 4 (`uncomp_hex=4` fixed in R14) | FAIL |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 10.28%, brotli 9.91%, lz4 2.37% | zstd 10.28% (81/788), **brotli 9.91% PASS**, **lz4 2.37% PASS** | FAIL (zstd 3 funcs over 10%) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 523 funcs (2,004 sites) | 523 funcs (2,005 sites) | FAIL |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (14)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 40.90s | **47.46s** | **PASS (3)** |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (13)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | — | Evaluating on R13 shards | — |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round13/ida-supremacy-codefuse-results/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round13/ida-supremacy-holdout-results/holdout-summary.json`
