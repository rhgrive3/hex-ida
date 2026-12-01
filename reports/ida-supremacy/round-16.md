# IDA Supremacy Benchmark — Round 16

- **Pushed HEAD SHA**: `cd55f189acab676dd332dba9400f3d33795b679b`
- **GitHub Actions Run ID**: `46565985928` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 16**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp` (WASM rebuilt: `wasm/hex_engine.wasm` 1,347,016 B raw / 409,283 B gzip):
    - Dropped redundant `(int32_t)` on `return x0;` in `int`-returning functions.
    - Restored `kMaxTextCap` (`131072u`) and `kMaxLineMapCap` (`8192u`).
  - `js/core/hex-engine-bridge.js`:
    - Added ELF `.symtab` `STT_OBJECT` (`dataSyms`) and `STB_LOCAL` `STT_FUNC` (`localFuncSyms`) symbol resolution, renaming self-contained static/buffered globals (`global_func_ptr`, `file_scope_static`, `global_array`, `signal_received`, etc.) and local helper calls.
  - `js/decompiler/ida-style.js`:
    - Added `FILE *` local variable retyping, optimized `inlineRoStringGlobalDefines`, and added operator-precedence guards to shift-to-multiply folding (fixing all 4 `param_opaque_predicate` mismatches from R15; `match` jumped to all-time record **2,820**!).

## 13-Condition Gate Table (Round 16 vs Round 15)

| # | Condition | Target | Round 15 (`46559192292`) | Round 16 (`46565985928`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 99.51% (min 99.46%) | **99.51%** (min **99.46%**, 0 PARTIAL user funcs) | **PASS (16)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.091x (110,704 / 101,495) | **1.092x** (110,796 / 101,495) | **PASS (4)** |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.072x (29,353 / 14,164) | 2.082x (29,492 / 14,164) | FAIL |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,406 (0.803x) | **30,619 (0.808x)** | **PASS (13)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total) | **0** (38 total) | **PASS (15)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (13)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2778 / 33 / 0 / 0 | **2820** (NEW RECORD!) / 27 / **0** (2nd PASS!) / **0** | FAIL (20 UAF + 4 IDA-bug) |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 10.28%, brotli 9.91%, lz4 2.37% | zstd 10.28% (81/788), **brotli 9.91% PASS**, **lz4 2.37% PASS** | FAIL (stalled 5 rounds) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 523 funcs (2,005 sites) | 543 funcs (2,075 sites) | FAIL (stalled 5 rounds) |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (17)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 65.04s | 66.00s | FAIL (investigating in R17) |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (16)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | — | Evaluating on R16 shards | — |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round16/codefuse/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round16/holdout/holdout-summary.json`
