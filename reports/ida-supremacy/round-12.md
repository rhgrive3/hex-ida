# IDA Supremacy Benchmark — Round 12

- **Pushed HEAD SHA**: `fa5d62f931123665cfabecf59a465458232b524f`
- **GitHub Actions Run ID**: `46547937195` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 12**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp` (WASM rebuilt: `wasm/hex_engine.wasm` 1,343,603 B raw / 408,489 B gzip):
    - Fixed bounds-checked indirect function-pointer tail-calls (`!has_rel_add && !has_table_va` → `jt.is_indirect_tail = true`), flipping `large_jump_table` & `call_func_ptr_array` from `PARTIAL` to `PASS` (`completeRate` rose to **98.71%**, min bucket **98.12%**).
    - Dropped redundant `(uintptr_t)` in `emit_indirect_call_expr`.
    - Restored `(uintptr_t)` only on `sp`/`x29` (`rn == 31u || rn == 29u`) for `ida-frame.js` stack promotion compatibility.
  - `js/decompiler/ida-style.js`:
    - Enabled `retypePointers` in `reexecutable: true` mode with standard C fixed-width types (`uint32 *`, `uint64 *`, etc.) when pointer parameters are unconditionally dereferenced.
    - Added `foldDwarfPtrParamShadows`.

## 13-Condition Gate Table (Round 12 vs Round 11)

| # | Condition | Target | Round 11 (`46543401662`) | Round 12 (`46547937195`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 98.45% (min `gcc_O3` 97.49%) | **98.71%** (min `clang_O3` **98.12%**) | **PASS (12, NEW RECORD)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.122x (113,927 / 101,495) | 1.110x (112,676 / 101,495; 1,032 lines over 1.10x) | FAIL |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.356x (33,371 / 14,164) | **2.253x** (31,905 / 14,164, NEW RECORD) | FAIL |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,497 (0.805x) | **30,498 (0.805x)** | **PASS (9)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total: all `vla_stack`/`alloca_usage`) | **0** (38 total) | **PASS (11)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (9)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2769 / 25 / 7 / 0 | 2788 / 27 / 7 / 0 (`match` +19) | FAIL |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 10.28%, brotli 9.91%, lz4 2.37% | zstd 10.28% (81/788), **brotli 9.91% PASS**, **lz4 2.37% PASS** | FAIL (zstd 3 funcs over 10%) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 629 funcs (2,415 sites) | **523 funcs (2,004 sites)** (NEW RECORD LOW) | FAIL |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (13)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 48.55s | **40.90s** (NEW RECORD) | **PASS (2)** |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (12)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | — | — (evaluating on Round 13) | FAIL |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round12/codefuse/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round12/holdout/holdout-summary.json`
