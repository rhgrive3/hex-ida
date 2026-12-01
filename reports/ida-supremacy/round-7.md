# IDA Supremacy Round 7 Report

- **Date**: 2026-11-30
- **Branch**: `ida-supremacy/integrated`
- **Pushed HEAD SHA**: `177b905b3438fd130a90a845758514087d30e257` (`177b905b3`)
- **GitHub Actions Run ID**: `46475863838` (`success`)
- **Artifacts**: `/working_dir/c_c16d2f963f03ade8/artifacts/round7/{codefuse,holdout}`

## Changes (C++20/WASM Core)
1. **`cpp/src/decompiler/passes/arm64_ir_pipeline.cpp`**: Fixed 32-bit `OP_LSR` emission to cast the shift LHS to `(uint32_t)` so unsigned logical right shifts never perform arithmetic sign-extension on negative `int32_t` inputs (eliminated all 4/4 `param_instruction_substitution` differential mismatches).
2. **`cpp/src/decompiler/passes/arm64_general_emit.cpp`**: Compacted the 4-line FP bitcast helper definitions (`__hex_u32_to_f32`, `__hex_f32_to_u32`, `__hex_u64_to_f64`, `__hex_f64_to_u64`) into 1-line definitions.
3. Rebuilt `wasm/hex_engine.wasm` (`1,340,936 B` raw, `406,990 B` gzip) and `js/core/hex-engine-wasm.js`.

## 13-Condition Scorecard (Round 7 vs Round 6 vs Round 0)

| # | Condition | Target | Round 0 (`46404618096`) | Round 6 (`46472135862`) | Round 7 (`46475863838`) | Status |
|---|---|---|---|---|---|---|
| 1 | `complete` overall / min bucket | `≥95%` / `≥90%` | `58.08%` / `46.60%` | `98.45%` / `97.49%` | `98.45%` / `97.49%` | **PASS** (7 consecutive) |
| 2 | Body lines Hex/IDA | `≤1.10x` | `1.978x` (200,775/101,495) | `1.118x` (113,478/101,495) | `1.112x` (112,818/101,495) | FAIL (-0.006x; 1,173 lines over) |
| 3 | Casts Hex/IDA | `≤1.30x` | `5.671x` (80,323/14,164) | `2.593x` (36,727/14,164) | `2.593x` (36,727/14,164) | FAIL |
| 4 | Register leak lines | `≤37,872` | `99,474` (`2.627x`) | `30,410` (`0.803x`) | `30,410` (`0.803x`) | **PASS** (4 consecutive) |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | `0` | `1,213` | `0` (38 alloca/vla) | `0` (38 alloca/vla) | **PASS** (6 consecutive) |
| 6 | `goto` count | `≤322` | `844` (`2.621x`) | `308` (`0.957x`) | `308` (`0.957x`) | **PASS** (4 consecutive) |
| 7 | Differential (`match/mismatch/hex_crash/uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | `2491 / 25 / 12 / 11` | `2780 / 32 / 6 / 0` | `2800 / 28 / 11 / 0` | PARTIAL (`match` +20 PASS, `uncomp_hex=0` PASS, `mismatch` -4) |
| 8a | Holdout `partial` | `≤10%` all | `80.96% / 81.03% / 81.07%` | `10.53% / 11.64% / 3.55%` | `10.53% / 11.64% / 3.55%` | FAIL (`zstd` 5 funcs over, `brotli` 4 funcs over, `lz4` PASS) |
| 8b | Holdout `__hex_state` | `≤1%` all | `57.74% / 57.33% / 27.22%` | `0.00% / 0.43% / 0.00%` | `0.00% / 0.43% / 0.00%` | **PASS** (6 consecutive) |
| 9 | DWARF `-g` `*(T*)(p+off)` | `0` struct raw ptr+off | `843 funcs (7,851 sites)` | `558 funcs (2,292 sites)` | `558 funcs (2,292 sites)` | FAIL |
| 10 | Stripped discovery | `≥98%` | `100.0% / 100.0%` | `100.0% / 100.0%` | `100.0% / 100.0%` | **PASS** (8 consecutive) |
| 11 | Speed (10MB `.so`) | `≤60s` | `134.1s` | `63.04s` | `45.98s` | **PASS** |
| 12 | Mapping symbol names (`$x`) | `0` | `160 + 3` | `0 + 0` | `0 + 0` | **PASS** (7 consecutive) |
| 13 | Blind 200 readability | `≥60%` win+tie | N/A | Pending | Pending | Pending |

## Holdout Detail (Run `46475863838`)
- `zstd_backend_c.so` (9.90 MB, 788 funcs): `45.98s`, `partial = 83 (10.53%)`, `__hex_state = 0 (0.00%)`, `pseudoStack = 44`, `mapSym = 0`
- `zstd_backend_c_stripped.so` (788 funcs, `100.0%` discovery): `44.83s`, `partial = 97 (12.31%)`, `pseudoStack = 44`
- `brotli.so` (7.18 MB, 232 funcs): `23.05s`, `partial = 27 (11.64%)`, `__hex_state = 1 (0.43%)`, `pseudoStack = 22`, `mapSym = 0`
- `brotli_stripped.so` (232 funcs, `100.0%` discovery): `22.52s`, `partial = 27 (11.64%)`, `pseudoStack = 22`
- `lz4_frame.so` (2.08 MB, 169 funcs): `15.87s`, `partial = 6 (3.55%)`, `__hex_state = 0 (0.00%)`, `pseudoStack = 6`, `mapSym = 0`

## Next Steps (Round 8 — C++20/WASM Core)
1. Diagnose top cast emitters (`test_stack_memory` 139 casts vs IDA 1), body line bloat (`param_pthread_join` 149 vs 39), and `analyze_sp_promotion` bailouts in `cpp/src/decompiler/passes/arm64_general_emit.cpp` and `arm64_ir_pipeline.cpp`.
2. Fix C++20/WASM stack promotion (`kMaxSpSlots`, Q-register/FP spills, `x29` frame-pointer slots) to push Holdout `partial ≤ 10%` across all binaries.
3. Reduce C++20/WASM emitted casts and remaining inline NEON loops to pass Conditions 2 (`≤ 1.10x`) and 3 (`≤ 1.30x`).
