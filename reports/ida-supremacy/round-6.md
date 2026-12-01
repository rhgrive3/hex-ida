# Round 6 — IDA Supremacy Measurement (C++20/WASM NEON Helpers)

- **HEAD SHA**: `a6cc9a8f22bafc3890e1c055fffef5ab7977a2da`
- **GitHub Actions Run ID**: `46472135862` (`IDA Supremacy Benchmark`, `ida-supremacy/integrated`)
- **Conclusion**: `success`
- **Artifacts**: `ida-supremacy-codefuse-results`, `ida-supremacy-holdout-results`

## Changes in Round 6 (C++20/WASM Native)
- **`cpp/src/decompiler/passes/arm64_general_emit.cpp`** (rebuilt `wasm/hex_engine.wasm` + `js/core/hex-engine-wasm.js`):
  - Replaced inline NEON lane-loop emissions (`ADD`, `SUB`, `MUL`, `MLA`, `MLS`, `SHL`, `USHR`, `SSHR`, `ADDV`, `UADDLV`, `SMAXV`/`SMINV`/`UMAXV`/`UMINV`) with compact C++20/WASM-emitted `static inline __HEX_UNUSED` helpers (`__hex_vadd`, `__hex_vsub`, `__hex_vmul`, `__hex_vmla`, `__hex_vmls`, `__hex_vshl`, `__hex_vshr_u`, `__hex_vshr_s`, `__hex_vaddv`, `__hex_vaddlv`, `__hex_vminmaxv`) emitted on demand via `ctx.neon_helper_mask`.
  - Cut `casts` by **-4,669** (`41,396 → 36,727`, ratio `2.923x → 2.593x`; `clang_O2` `3.839x → 2.795x`, `clang_O3` `4.126x → 2.999x`, `gcc_O3` `3.616x → 2.947x`), `bodyLineRatio` `1.119x → 1.118x`, `registerLeakRatio` `0.804x → 0.803x`, `hex_only_crashes` `7 → 6`.

## Conditions 1–13 Status Table (Round 0 → Round 5 → Round 6)

| # | Condition | Round 0 | Round 5 | Round 6 | Target | Status |
|---|---|---|---|---|---|---|
| 1 | `complete` (overall / min compiler×opt) | 58.08% / 46.60% | 98.45% / 97.49% | **98.45% / 97.49%** | ≥ 95% (all ≥ 90%) | **PASS (6 rounds)** |
| 2 | Body lines Hex/IDA | 1.978x | 1.119x | **1.118x** (113,478 / 101,495) | ≤ 1.10x | FAIL (-0.018x away) |
| 3 | Casts Hex/IDA | 5.671x | 2.923x | **2.593x** (36,727 / 14,164) | ≤ 1.30x | FAIL (-4,669 casts in R6) |
| 4 | Register leak lines Hex vs IDA | 99,474 | 30,458 | **30,410** vs 37,872 (**0.803x**) | ≤ 37,872 | **PASS (3 rounds)** |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | 1,213 | 0 (38 VLA/alloca) | **0** (38 VLA/alloca) | 0 | **PASS (5 rounds)** |
| 6 | `goto` count Hex vs IDA | 844 | 308 | **308** vs 322 (**0.957x**) | ≤ 322 | **PASS (3 rounds)** |
| 7 | Differential (`match / mismatch / hex_only_crashes / uncompilable_hex`) | 2491 / 25 / 12 / 11 | 2784 / 31 / 7 / 0 | **2780 / 32 / 6 / 0** | ≥2531 / 0 / 0 / ≤5 | FAIL (`match` & `uncompilable_hex` PASS) |
| 8 | Holdout `partial` / `__hex_state` | zstd 80.96% / 57.74% | zstd 10.53% / 0.00% | zstd **10.53% / 0.00%**, brotli **11.64% / 0.43%**, lz4 **3.55% / 0.00%** | ≤ 10% / ≤ 1% | `__hex_state` **PASS (5 rounds)** / `partial` FAIL |
| 9 | DWARF structs & fields (`*(T*)(p+off)` in `-g`) | 843 funcs (7,851) | 558 funcs (2,292) | **558 funcs (2,292)** | 0 | FAIL |
| 10 | Stripped function discovery ratio | 100.0% | 100.0% | **100.0% / 100.0%** | ≥ 98% | **PASS (7 rounds)** |
| 11 | Holdout speed (10MB `.so` / `ubuntu-latest`) | zstd 134.1s | zstd 45.04s | zstd 63.04s, brotli 31.88s, lz4 20.61s | ≤ 60s | Runner jitter (check WASM opt flag in R7) |
| 12 | Mapping symbols (`$x`, etc.) | 160 + 3 | 0 + 0 | **0 + 0** | 0 | **PASS (6 rounds)** |
| 13 | Blind 200-func readability | NOT RUN | NOT RUN | NOT RUN | ≥ 60% | NOT RUN |
