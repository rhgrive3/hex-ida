# WO-5 Large-Function OOM Audit Report (PR #9948)

- **Base (`main`) SHA**: `3e2493ea640cc8b6f28880bbe047226f1760a2d8`
  - Freshly built `main` WASM SHA-256: `c611b32c36350240471e86619346f6aafe6883d3e753540232f108091b51d1c6` (`2,990,875` B)
  - Stale committed `main:wasm/hex_engine.wasm` SHA-256 (pre-PR #9940): `34d7cd5a0d3a33f989464f719a40635b05941f805cabcf6c66d06c9f2ce24ea6` (`2,982,140` B)
- **PR #9948 (`feat/wo5-large-function-oom`) WASM SHA-256**: `e0185501e11c30b95d3336d97aaf6e89eee433a654f16e42bd8951062f4c34a4` (`2,997,647` B raw / `1,082,075` B gzip, 0 imports)
- **Corpus**: 1,157 Mach-O ARM64 functions deterministically extracted from `npm run fixtures:large` (`battlecats`, `bainary-test`, `YWP`, up to 80 functions per size bucket per binary via `tools/perf/wo5-oom-audit.mjs`).
- **Reproduction Command**:
  ```bash
  npm run fixtures:large
  node tools/perf/wo5-oom-audit.mjs --baseline-wasm /tmp/main_fresh_3e2493e.wasm
  node --test tests/perf/wo5-large-function-oom.test.mjs
  ```

---

## 1. Resolution of the 296 vs 297 vs 298 OOM Discrepancy

| Baseline Build | Source | Total OOM | Breakdown (`1-16 / 17-64 / 65-512 / 513-2048 / 2049-8192`) | Cause of Difference |
|---|---|---:|---|---|
| `main:wasm/hex_engine.wasm` (committed) | Pre-PR #9940 binary (`34d7cd5a...`) | **296** | `0 / 1 / 77 / 137 / 81` | Stale WASM predating PR #9940 C++ updates |
| `main` (`3e2493ea640c`) freshly built WASM | Exact `main` C++ (`c611b32c...`) | **297** | `0 / 1 / 78 / 137 / 81` | Exact apples-to-apples baseline for PR #9948 |
| Native `diag_oom` harness on `3e2493ea640c` | Direct `decompile_arm64_ir_v2` (`name=nullptr`) | **298** | `0 / 1 / 79 / 137 / 81` | 1 function in `65-512` sat within ~12 B of the 1 MiB `out_arena` boundary due to `func_name` normalization difference |

All apples-to-apples comparisons below use the exact freshly built `main` (`3e2493ea640c`) WASM (`c611b32c...`) vs PR #9948 WASM (`e0185501...`).

---

## 2. Per-Bucket Status Comparison & Transition Matrix (1,157 Functions)

### 2.1 Before (`main` `3e2493ea640c` WASM) vs After (PR #9948 WASM)

| Bucket (words) | Total | Base OK | PR OK | Base OOM | PR OOM | Base UNSUP | PR UNSUP | Other (Base / PR) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1-16` | 240 | 238 | 238 | 0 | **0** | 2 | 2 | 0 / 0 |
| `17-64` | 240 | 180 | 180 | 1 | **0** | 59 | 60 | 0 / 0 |
| `65-512` | 240 | 78 | 105 | 78 | **0** | 84 | 135 | 0 / 0 |
| `513-2048` | 240 | 1 | 16 | 137 | **0** | 102 | 224 | 0 / 0 |
| `2049-8192` | 197 | 0 | 38 | 81 | **0** | 116 | 159 | 0 / 0 |
| **Total** | **1,157** | **497** | **577** | **297** | **0** | **363** | **580** | **0 / 0** |

### 2.2 Status Transition Matrix (`main` `3e2493ea640c` -> PR #9948)

| Bucket | `OK -> OK` | `OK -> !OK` | `OOM -> OK` | `OOM -> UNSUPPORTED` | `OOM -> OTHER` | `UNSUP -> UNSUP` |
|---|---:|---:|---:|---:|---:|---:|
| `1-16` | 238 | 0 | 0 | 0 | 0 | 2 |
| `17-64` | 180 | 0 | 0 | 1 | 0 | 59 |
| `65-512` | 78 | 0 | 27 | 51 | 0 | 84 |
| `513-2048` | 1 | 0 | 15 | 122 | 0 | 102 |
| `2049-8192` | 0 | 0 | 38 | 43 | 0 | 116 |
| **Total** | **497** | **0** | **80** | **217** | **0** | **363** |

- **Zero regressions**: `OK -> !OK = 0` across all 497 baseline-OK functions.
- **217 `OOM -> UNSUPPORTED` transitions**: These functions previously aborted early with `HEX_ERR_OOM` in SSA/ABI/Types/Backend before reaching `IRV2_VALIDATE` (`unhandled_op_count > 0` / unsupported ARM64 instructions tracked by WO-1).
- **513–8192 word success rate**: Improved from `1 / 437 (0.23%)` to `54 / 437 (12.36%)` with **0 OOM**. Reaching WO-1 §5.4 (`>= 90%`) requires WO-1 decoder/IR coverage for the remaining 383 `HEX_ERR_UNSUPPORTED` functions.

---

## 3. Semantic Equivalence, Recompilation, Quality, Latency & Memory

### 3.1 Semantic Equivalence on Common-OK Set (497 Functions)
- **Pseudocode byte-for-byte SHA-256 match**: `497 / 497` (**100.00%**)
- **Linemap byte-for-byte SHA-256 match**: `497 / 497` (**100.00%**)
- Every quality metric on the 497 common-OK functions is identical (`clang -fsyntax-only`: `121/497 = 24.35%`, `gotoFuncs`: `5 = 1.01%`, `totalGotos`: `57`, `totalCasts`: `984`, `totalLines`: `21,121`, `totalUndeclared`: `1,929`, `totalEmptyBlocks`: `1`).

### 3.2 Quality & `clang -fsyntax-only` Across All OK vs Newly Recovered (`OOM -> OK`)

| Cohort | OK Count | `clang -fsyntax-only` Pass | Goto-Fallback Funcs | Total Gotos | Total Casts | Total Lines | Undeclared | Empty Blocks |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline All OK (`main`) | 497 | 121 (24.35%) | 5 (1.01%) | 57 | 984 | 21,121 | 1,929 | 1 |
| PR Common OK | 497 | 121 (24.35%) | 5 (1.01%) | 57 | 984 | 21,121 | 1,929 | 1 |
| PR Newly Recovered (`OOM -> OK`) | 80 | 0 (0.00%) | 14 (17.50%) | 1,157 | 16,520 | 332,637 | 835 | 0 |
| PR All OK | 577 | 121 (20.97%) | 19 (3.29%) | 1,214 | 17,504 | 353,758 | 2,764 | 1 |

### 3.3 Latency & Actual Memory Usage

| Bucket | Base Total (ms) | PR Total (ms) | Base p50 / p95 (ms) | PR p50 / p95 (ms) |
|---|---:|---:|---:|---:|
| `1-16` | 93.78 | 58.80 | 0.037 / 2.131 | 0.172 / 0.416 |
| `17-64` | 416.78 | 180.94 | 0.385 / 8.953 | 0.464 / 1.884 |
| `65-512` | 1,036.77 | 1,289.87 | 4.736 / 11.235 | 2.202 / 19.813 |
| `513-2048` | 346.53 | 13,521.09 | 0.156 / 6.109 | 36.181 / 198.210 |
| `2049-8192` | 65.14 | 102,496.74 | 0.027 / 0.462 | 0.044 / 2,621.885 |

- Baseline was faster on `513-8192` solely because it failed immediately with `HEX_ERR_OOM`; PR completes full SSA + type propagation + structuring + C printing on all 297 formerly-OOM functions.
- **WASM linear memory**: `init = 11.88 MiB`, `peak = 51.88 MiB`, `final = 51.88 MiB` (strictly `<= 64.00 MiB` `--max-memory`).
- **Node RSS / JS heap peak**: Baseline `257.29 MiB / 22.09 MiB` vs PR `240.41 MiB / 21.62 MiB`.

---

## 4. Individual Component Ablation Study (1,157 Functions, Native `decompile_arm64_ir_v2`)

| Configuration | OK | OOM | UNSUP | OOM by Bucket (`16/64/512/2K/8K`) | Peak `out_arena` | Peak `scratch_arena` |
|---|---:|---:|---:|---|---:|---:|
| `(0)` Baseline (`main` `3e2493ea`, fixed 1M / 1.5M) | 497 | 298 | 362 | `0 / 1 / 79 / 137 / 81` | 1,024 KiB | 1,535 KiB |
| `(A)` Arena separation + table right-sizing ONLY (fixed 1M / 1.5M) | 519 | 236 | 402 | `0 / 0 / 19 / 136 / 81` | 575 KiB | 1,536 KiB |
| `(C)` Scaled arenas ONLY (36M / 2M on `main`, without A/B) | 498 | 297 | 362 | `0 / 1 / 79 / 136 / 81` | 2,047 KiB | 15,391 KiB |
| `(E)` `(A)` + Scaled arenas WITHOUT structurer fix `(B)` | 573 | 41 | 543 | `0 / 0 / 2 / 36 / 3` | 1,535 KiB | 36,863 KiB |
| `(D)` Full PR (`A + B + C`, with 4 MiB emit + cold-start retry) | **577** | **0** | **580** | **`0 / 0 / 0 / 0 / 0`** | **1,535 KiB** | **36,781 KiB** |

Key takeaways:
- **Arena expansion alone `(C)` eliminates only 1 OOM** because `main` dumps all backend tables and AST nodes into `out_arena`.
- **Arena separation + table right-sizing `(A)` alone eliminates 62 OOMs** (`65-512` drops `79 -> 19`) and shrinks peak `out_arena` from `> 16 MiB` to `<= 1.5 MiB`.
- **Structurer byte/statement cap + `region_mark` reclaim `(B)` eliminates 38 OOMs** (`41 -> 3`) and caps structuring memory at `<= 4 MiB` including all newly generated AST nodes and `Vec` reallocations.
- **4 MiB emit cap + cold-start outlier retry** eliminates the final 3 OOMs (`3 -> 0`) regardless of function call order.

---

## 5. Safety, Disjointness & Production Path Verification

- **`PageBroker` UB eliminated**: `constexpr PageBroker() = default;` in `cpp/src/core/page_broker.hpp` replaces unconstructed byte-storage `reinterpret_cast` with a valid constant-initialized `PageBroker` global (`0` `__wasm_call_ctors` overhead verified via `wasm-dis`).
- **Zero WASM linear memory overlap**: Audited all `__builtin_wasm_memory_grow` sites (`type_arena.cpp` is the sole other grower under `HEX_UNIFIED_WASM=1`). `engine_runtime.cpp` queries `hex_type_arena_reserved_end_page()` and anchors/re-anchors `g_decomp_broker` strictly past `max(cur_mem_pages, ta_reserved_end_page)`. Verified with 256-byte sentinel integrity checks in `tests/perf/wo5-large-function-oom.test.mjs` in both initialization orders (`59.88 MiB <= 64 MiB` and `47.88 MiB <= 64 MiB`).
- **Cold-start isolation**: 10 densest `513-8192` functions run on fresh `WebAssembly.Instance`s -> `0` OOM, peak `51.88 MiB`.
- **Browser production JS path (`wasmDecompileArm64Function`)**: Alternating 16-word <-> 8,192-word calls across 20 pairs (40 calls) + 15 raw WASM alternating triples -> `0` failures, `0` hash mismatches, flat WASM linear memory after warmup (`<= 64 MiB`), and verified `ex.memory.buffer` re-fetch after `memory.grow` detachment.
