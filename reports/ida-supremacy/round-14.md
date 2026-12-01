# IDA Supremacy Benchmark — Round 14

- **Pushed HEAD SHA**: `6e6dcee3032b79134fdd438230165e4d1c2f891e`
- **GitHub Actions Run ID**: `46556449239` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 14**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp` & `arm64_ir_pipeline.cpp` (WASM rebuilt: `wasm/hex_engine.wasm` 1,346,776 B raw / 409,073 B gzip):
    - Added native ARM64 handlers for `DMB`/`DSB`/`ISB` (`__sync_synchronize()`), `CLREX`, `SYS`/`SYSL`, `MRS`, `MSR`, NEON `ADDP`, and NEON `MUL (by element)` — eliminating `100%` of `kLossUnsupportedInsn` in `codefuse-arm64` (`completeRate` jumped `98.71% → 99.51%`, `0` PARTIAL user functions!).
    - Eliminated redundant double/triple casts in `emit_extended_reg`, `emit_shifted_reg` (64-bit `ASR`), `switch`, `SBFM` (`SXTW`/`SXTB`/`SXTH`/`ASR`/`SBFX`/`SBFIZ`), `LDPSW`, and `arm64_ir_pipeline.cpp`.
  - `js/decompiler/ida-frame.js`: Made parentheses around `stack_buf` optional in `rewriteTypedDynamicAccesses` (linear-time regex), converting `*(uint32_t *)((uintptr_t)stack_buf + idx * 4)` → `stack_buf[idx]`.
  - `js/decompiler/ida-style.js`: Fixed `foldDeadParamAliasDecls` nested `}` liveness scan (`uncompilable_hex: 4 → 0`), added 1D/2D typed array rewrite and `printf`-family return/void cast cleanup in `cleanupReexecutableCasts`.

## 13-Condition Gate Table (Round 14 vs Round 13)

| # | Condition | Target | Round 13 (`46550605599`) | Round 14 (`46556449239`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 98.71% (min `clang_O3` 98.12%) | **99.51%** (min **99.46%**, 0 PARTIAL user funcs!) | **PASS (14, NEW RECORD)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.091x (110,706 / 101,495) | **1.091x** (110,722 / 101,495) | **PASS (2)** |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.077x (29,421 / 14,164) | **2.061x** (29,199 / 14,164, NEW RECORD) | FAIL |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,412 (0.803x) | **30,416 (0.803x)** | **PASS (11)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total) | **0** (38 total) | **PASS (13)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (11)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2785 / 28 / 7 / 4 | **2793** (NEW RECORD) / 29 / **6** (NEW RECORD LOW) / **0** | FAIL |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 10.28%, brotli 9.91%, lz4 2.37% | zstd 10.28% (81/788), **brotli 9.91% PASS**, **lz4 2.37% PASS** | FAIL (zstd 3 funcs over 10%) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 523 funcs (2,005 sites) | 523 funcs (2,005 sites) | FAIL |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (15)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 47.46s | **46.55s** | **PASS (4)** |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (14)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | 80/200 (40.0%; Hex 33, Tie 47, IDA 120) | — (re-evaluating after R15) | FAIL |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round14/ida-supremacy-codefuse-results/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round14/ida-supremacy-holdout-results/holdout-summary.json`
- `/working_dir/c_c16d2f963f03ade8/artifacts/blind200/{blind-pairs-r13.json,blind-key-r13.json,blind-results-r13.json}`
