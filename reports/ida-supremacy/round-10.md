# IDA Supremacy Benchmark — Round 10

- **Pushed HEAD SHA**: `380357219a0f513c669f3107ce950e526de212c7`
- **GitHub Actions Run ID**: `46540813794` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 10**:
  - `cpp/src/decompiler/passes/arm64_memory_emit.cpp`: Removed redundant `(uintptr_t)` from 32-bit/64-bit loads and stores.
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp`: Widened `resolve_const_reg_before` lookback from 6 to 16 instructions, added `ORR xR, xzr, #bitmask_imm` decoding, and ignored store instructions whose `Rt` is bits 0..4.
  - `js/core/hex-engine-bridge.js`: Scoped `isGlobalMultiByteNumericDerefInCode` register-indirect check to 12 lines until register reassignment; restricted `(*(uint64 *)__hex_global_XXXX_buf)` macro rewrite to value-dereferenced globals; updated Step 2b writable global clustering regexes.

## 13-Condition Gate Table (Round 10 vs Round 9)

| # | Condition | Target | Round 9 (`46537175289`) | Round 10 (`46540813794`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 98.45% (min `gcc_O3` 97.49%) | **98.45%** (min `gcc_O3` **97.49%**) | **PASS (10)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.121x (113,820 / 101,495) | **1.111x** (112,790 / 101,495, -1,030 lines) | FAIL (1,146 lines over 1.100x) |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.633x (37,287 / 14,164) | **2.297x** (32,537 / 14,164, -4,750 casts) | FAIL |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,262 (0.799x) | **30,262 (0.799x)** | **PASS (7)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total: all `vla_stack`/`alloca_usage`) | **0** (38 total: all `vla_stack`/`alloca_usage`) | **PASS (9)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (7)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2789 / 26 / 7 / 0 | 2787 / 28 / 7 / 0 | FAIL |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 10.28%, brotli 9.91%, lz4 2.37% | zstd 10.28% (81/788, 0% state), **brotli 9.91% PASS**, **lz4 2.37% PASS** | FAIL (zstd 3 funcs over 10%) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 558 funcs (2,251 sites) | 563 funcs (2,256 sites; NEON `uint128` vector loads) | FAIL |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (11)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 41.42s | 65.29s (O(N²) regex in `byteBufGlobals`; fixed in Round 11) | FAIL (regression; fixed in R11) |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (10)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | 117/200 (58.5%) | 110/200 (55.0%; Hex win 33, Tie 77, IDA win 90) | FAIL |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round10/codefuse/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round10/holdout/holdout-summary.json`
- `/working_dir/c_c16d2f963f03ade8/artifacts/blind200/{blind-pairs-r10.json,blind-key-r10.json,blind-results-r10.json}`
