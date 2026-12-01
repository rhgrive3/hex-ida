# IDA Supremacy Benchmark — Round 11

- **Pushed HEAD SHA**: `03c4affa572acf74d59f6c87f19304f897548546`
- **GitHub Actions Run ID**: `46543401662` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 11**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp`: Dropped `(uintptr_t)` in `emit_mem_addr`/`emit_mem_deref_typed` (including `sp`/`x29`), NEON `LD2..4`/`ST2..4`, and stack arg loads. (Note: dropping `(uintptr_t)` on `sp`/`x29` broke `ida-frame.js` regex matching on unpromoted stack slots, causing +1,137 body lines and +834 casts — reverted for `sp`/`x29` only in Round 12.)
  - `js/core/hex-engine-bridge.js`: Fixed $O(N^2)$ `byteBufGlobals` regex scan (restoring `zstd_backend_c.so` speed from `65.29s` → `48.55s` PASS) and simplified `*(T *)((uint64)(uintptr_t)p)` → `*(T *)p` in `applySignatureToDecompiledC`.

## 13-Condition Gate Table (Round 11 vs Round 10)

| # | Condition | Target | Round 10 (`46540813794`) | Round 11 (`46543401662`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 98.45% (min `gcc_O3` 97.49%) | **98.45%** (min `gcc_O3` **97.49%**) | **PASS (11)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.111x (112,790 / 101,495) | 1.122x (113,927 / 101,495; `sp`/`x29` `ida-frame.js` regression → reverted in R12) | FAIL |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.297x (32,537 / 14,164) | 2.356x (33,371 / 14,164) | FAIL |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,262 (0.799x) | **30,497 (0.805x)** | **PASS (8)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total: all `vla_stack`/`alloca_usage`) | **0** (38 total) | **PASS (10)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (8)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2787 / 28 / 7 / 0 | **2769 / 25 / 7 / 0** (new record low `mismatch=25`) | FAIL |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 10.28%, brotli 9.91%, lz4 2.37% | zstd 10.28% (81/788), **brotli 9.91% PASS**, **lz4 2.37% PASS** | FAIL (zstd 3 funcs over 10%) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 563 funcs (2,256 sites) | 629 funcs (2,415 sites) | FAIL |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (12)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 65.29s | **48.55s** | **PASS** |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (11)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | 110/200 (55.0%) | — (re-evaluating on Round 12) | FAIL |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round11/codefuse/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round11/holdout/holdout-summary.json`
