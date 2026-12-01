# IDA Supremacy Benchmark — Round 9

- **Pushed HEAD SHA**: `39a58e657157ce20f40639c28187fac581f9c5da`
- **GitHub Actions Run ID**: `46537175289` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 9**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp`: Added `resolve_const_reg_before` to fold constant-register `SUB/ADD SP, SP, xR` (large >4KB ARM64 frames) in `analyze_sp_promotion` and `process_insn`.
  - `js/core/hex-engine-bridge.js`: Extended `isGlobalMultiByteNumericDerefInCode` to detect register-indirect multi-byte derefs and non-zero offset accesses; rewrote `uint8_t __hex_global_XXXX_buf` macros to `(*(uint64 *)__hex_global_XXXX_buf)` to prevent 1-byte truncation on 8-byte global loads.
  - `js/decompiler/ida-style.js`: Added `foldDeadParamAliasDecls` to fold consecutive single-use parameter alias declarations in `-O0` functions.

## 13-Condition Gate Table (Round 9 vs Round 8)

| # | Condition | Target | Round 8 (`46534749979`) | Round 9 (`46537175289`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 98.45% (min `gcc_O3` 97.49%) | **98.45%** (min `gcc_O3` **97.49%**) | **PASS (9)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.110x (112,648 / 101,495) | 1.121x (113,820 / 101,495) | FAIL (regression from over-broad `assignRe` in `isGlobalMultiByteNumericDerefInCode`) |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.296x (32,523 / 14,164) | 2.633x (37,287 / 14,164) | FAIL (regression from over-broad `assignRe` + unconditional `(*(uint64 *)...)`) |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,262 (0.799x) | **30,262 (0.799x)** | **PASS (6)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total: all `vla_stack`/`alloca_usage`) | **0** (38 total: all `vla_stack`/`alloca_usage`) | **PASS (8)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (6)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2793 / 29 / 6 / 0 | **2789 / 26 / 7 / 0** (`mismatch -3`: `loop_break`, `call_asm_clobber`, `call_struct_byval` fixed) | FAIL (20 UAF `dangling_pointer`, 2 IDA `call_ret_large_struct`, 2 IDA `call_memcmp`, 2 real: `1/1_gcc_O1_g loop_break`, `3/3_clang_O0_no_g vla_stack`) |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 11.42%, brotli 10.34%, lz4 2.37% | zstd **10.28%** (81/788, 0% state), **brotli 9.91% PASS** (0.43% state), **lz4 2.37% PASS** (0% state) | FAIL (zstd only 3 funcs over 10%; brotli & lz4 PASS) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 563 funcs (2,256 sites; NEON `uint128` vector loads) | 558 funcs (2,251 sites) | FAIL |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (10)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 43.67s | **41.42s** | **PASS (3)** |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (9)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | — | **117/200 (58.5%)** (Hex win 33, Tie 84, IDA win 83) | FAIL (3 funcs shy of 60%) |

## Holdout Detail (Run `46537175289`)

| Binary | Size | Funcs | Elapsed | `partial` | `__hex_state` | `pseudoStack` | `mapSym` |
|---|---|---|---|---|---|---|---|
| `zstd_backend_c.so` | 9.90 MB | 788 | 41.42s | 81 (10.28%) | 0 (0.00%) | 42 | 0 |
| `zstd_backend_c_stripped.so` | 9.90 MB | 788 (100.0%) | 42.17s | 95 (12.06%) | 0 (0.00%) | 42 | 0 |
| `brotli.so` | 7.18 MB | 232 | 21.22s | 23 (9.91%) | 1 (0.43%) | 18 | 0 |
| `brotli_stripped.so` | 7.18 MB | 232 (100.0%) | 20.25s | 23 (9.91%) | 1 (0.43%) | 18 | 0 |
| `lz4_frame.so` | 2.08 MB | 169 | 14.26s | 4 (2.37%) | 0 (0.00%) | 4 | 0 |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round9/codefuse/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round9/holdout/holdout-summary.json`
- `/working_dir/c_c16d2f963f03ade8/artifacts/blind200/{blind-pairs-r9.json,blind-key-r9.json,blind-results-r9.json}`
