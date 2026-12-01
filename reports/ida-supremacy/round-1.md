# Round 1 — IDA Supremacy Measurement

- **HEAD SHA**: `18d36578e58ba7b3954143b53139efc4669ac385`
- **GitHub Actions Run ID**: `46423484652` (`IDA Supremacy Benchmark`, `ida-supremacy/integrated`)
- **Conclusion**: `success` (workflow completed; `ida-differential --gate` still failing on `mismatch=25`, `hex_only_crashes=6`; `uncompilable_hex=0` passed!)
- **Artifacts**: `ida-supremacy-codefuse-results`, `ida-supremacy-holdout-results`

## Changes Merged in Round 1 (6 Non-Overlapping Lanes)
1. **Lane 1 (`js/binary/elf*.js`)**: Suppressed AAELF64 local `STT_NOTYPE` zero-sized mapping symbols (`$x`, `$d`, `$a`, `$t`, `$x.*`, `$d.*`) from naming unnamed PLT/function stubs while preserving `aarch64MappingSymbols` and `dataInCode`.
2. **Lane 2 (`js/core/hex-engine-bridge.js`, `js/decompiler/call-prototypes.js`)**: Cleared stale `rawLossFlags & 2` (`unknown-call-arguments`) after call-site/libc resolution; added POSIX prototypes (`fileno`, `unistd`, `mman`, `wait`, `socket`, `pthread`, `shm`).
3. **Lane 3 (`js/decompiler/ida-frame.js`)**: Fixed `promoteStackSlots()` bailouts on tokenized `case 0u: __hexlitN__`, Allman `switch`, `stack_ptr` naming, compound `sp -=`/`+=`, paren-free derefs, and renamed frame pointers.
4. **Lane 4 (`js/decompiler/ida-structure.js`)**: Fixed `structureStateMachine()` bailouts (Allman braces, braceless `while`, combined state decl, dead join block, non-void `gotoForm`) and added `passSimplifySwitchGotos()` + enhanced return-goto inlining.
5. **Lane 5 (`js/decompiler/ida-expr.js`, `js/decompiler/ida-names.js`, `js/decompiler/ida-layout.js`)**: Added `reexecutable: true` cast simplification, raw register local renaming (`sp`→`stack_ptr`, raw regs→`local_N`), and `uint128` decl grouping.
6. **Lane 6 (`js/decompiler/ida-style.js`)**: Added `repairClobberedHelperSignatures`, `demoteAliasedStackSlots`, `structureGuardedCountdownLoops`, and enabled `structureStateMachine`, `structureLoops`, and `promoteStackSlots` in `reexecutable: true` mode.

## Conditions 1–13 Status Table (Round 0 → Round 1)

| # | Condition | Round 0 | Round 1 | Target | Status |
|---|---|---|---|---|---|
| 1 | `complete` (overall / min compiler×opt) | 58.08% / 46.60% | **95.75%** (7,415/7,744) / min **95.34%** | ≥ 95% (all ≥ 90%) | **PASS** |
| 2 | Body lines Hex/IDA | 1.978x (200,775) | **1.579x** (160,299 / 101,495) | ≤ 1.10x | FAIL |
| 3 | Casts Hex/IDA | 5.671x (80,323) | **3.877x** (54,911 / 14,164) | ≤ 1.30x | FAIL |
| 4 | Register leak lines Hex vs IDA | 99,474 vs 37,872 | **78,118** vs 37,872 (2.06x) | ≤ 37,872 | FAIL |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | 1,213 | **53** | 0 | FAIL |
| 6 | `goto` count Hex vs IDA | 844 vs 322 | **3,706** vs 322 (from 306 unstructured state machines converted to `gotoForm`) | ≤ 322 | FAIL (regressed — priority #1 for Round 2) |
| 7 | Differential (`match / mismatch / hex_only_crashes / uncompilable_hex`) | 2491 / 25 / 12 / 11 | **2502 / 25 / 6 / 0** | ≥2531 / 0 / 0 / ≤5 | FAIL (`uncompilable_hex` PASS) |
| 8 | Holdout `partial` / `__hex_state` | zstd 80.96% / 57.74% | zstd **28.05% / 0.76%**, brotli **29.31% / 0.43%**, lz4 **19.53% / 1.78%** | ≤ 10% / ≤ 1% | FAIL (`__hex_state` PASS on zstd & brotli) |
| 9 | DWARF structs & fields (`*(T*)(p+off)` in `-g`) | 843 funcs (7,851 sites) | **623 funcs (2,597 sites)** | 0 | FAIL |
| 10 | Stripped function discovery ratio | 100.0% / 100.0% | **100.0% / 100.0%** | ≥ 98% | **PASS** |
| 11 | Holdout speed (10MB `.so` / `ubuntu-latest`) | zstd 134.1s | zstd **114.6s** (brotli est10MB 59.8s) | ≤ 60s | FAIL |
| 12 | Mapping symbols (`$x`, etc.) | 160 + 3 | **0 + 0** | 0 | **PASS** |
| 13 | Blind 200-func readability | NOT RUN | NOT RUN | ≥ 60% | NOT RUN |
