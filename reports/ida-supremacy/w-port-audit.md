# Selective Port Audit: `origin/swarm/w5-L*` .. `origin/swarm/w7-L*` → `main` (`d641fc3b4`)

## 1. Summary & Branch Provenance
Beneficial C++20 decompiler improvements from the Wave 5–7 swarm branches were audited file-by-file against `main` (`d641fc3b4`, post-PR #9847 WASM migration) and the pre-WASM-migration CodeFuse baseline (`192483498`, CI Run `46660093553`).
Instead of blind-merging the experimental branches (which introduced `gotoRatio 4.58x`, `castRatio 4.65x`, `dead_inst` placeholders, and `local_buf` renaming), only verified beneficial passes were selectively ported into `feat/ida-supremacy-prompts-5-to-9`.

### Source Branches & SHAs Audited
- **Pre-WASM Baseline**: `192483498` (Run `46660093553`: `completeRate 99.51%`, `pseudoStack 38`, `stateMachine 0`, `castRatio 1.963`, `goto 312`, `bodyLineRatio 1.071`)
- **Target Base (`main`)**: `d641fc3b4` (PR #9847 C++20 WASM migration)
- **Wave 5 Swarm Branches**: `origin/swarm/w5-L1-frame` (`c918eed32`), `w5-L2-expr` (`54011c201`), `w5-L3-pointers` (`75542b12d`), `w5-L4-structure` (`80315c50c`), `w5-L5-webs` (`f39542d16`), `w5-L6-style` (`9f586d541`), `w5-L7-names` (`aea0e7735`), `w5-L8-layout` (`a2d2aecaa`)
- **Wave 6 Swarm Branches**: `origin/swarm/w6-L1-frame` (`2dea51ec2`), `w6-L2-expr` (`7677c1e2e`), `w6-L3-pointers` (`f94a6e24f`), `w6-L4-structure` (`7e2e6403f`), `w6-L5-webs` (`705338e4b`), `w6-L6-style` (`86d63c62e`), `w6-L7-names-layout` (`68a7d2ddd`), `w6-L8-perf-mem` (`bf03d5ae8`)
- **Wave 7 Swarm Branches**: `origin/swarm/w7-L1-frame` (`d561a6e27`), `w7-L2-expr` (`493e53c1b`), `w7-L3-pointers` (`d026d9e62`), `w7-L4-structure` (`52c36fc12`), `w7-L5-webs` (`1facbaed8`), `w7-L6-style` (`5238d08db`), `w7-L7-names-layout` (`0b1efaf69`), `w7-L8-call-protos` (`7c82674de`)

## 2. Kept (Ported) Changes

| Component / Pass | Source Branch & SHA | Target on `main` (`d641fc3b4`) | Rationale |
|---|---|---|---|
| Stack Canary / Callee-Save Spill Helpers | `w5-L1-frame` (`c918eed32`), `w6-L1-frame` (`2dea51ec2`) | `cpp/src/decompiler/passes/arm64_frame_helpers.hpp` | Filters `stack_chk_guard`/`stack_chk_fail` and callee-save spills from inflating stack-frame variable counts. |
| `x29` SP Alias & `__builtin_alloca` Split | `w6-L1-frame` (`2dea51ec2`), `w7-L1-frame` (`d561a6e27`) | `cpp/src/decompiler/passes/arm64_general_emit.cpp`, `arm64_ir_pipeline.cpp` | Promotes fixed slots while mapping `sub sp, sp, xM` to `__builtin_alloca` with `rd == 29` overwrite guard (no `local_buf` disguise). |
| Multi-Call Frame Recovery | `w5-L9-audit` (`6ff05d0a9`) | `cpp/src/decompiler/passes/arm64_frame_multicall_emit.cpp` | Improves multi-call stack slot reuse and reduces redundant stack temporaries. |
| `CSEL`/`CSINC` & `CBNZ`/`TBNZ` Folding | `w5-L8-layout` (`a2d2aecaa`), `w6-L8-perf-mem` (`bf03d5ae8`) | `cpp/src/decompiler/passes/arm64_simple_emit.cpp`, `arm64_memory_emit.cpp`, `ir_optimizer.cpp` | Reduces ternary/branch noise and intermediate `(uint64)` casts without increasing `goto`. |
| `stack_web` & `c_emitter` Hygiene | `w6-L5-webs` (`705338e4b`), `w7-L7-names-layout` (`0b1efaf69`) | `cpp/src/decompiler/stack_web.cpp`, `cpp/src/decompiler/c_emitter.cpp` | Propagates cleaner element types across stack webs and protects ABI arg constants when `has_call` is true. |
| User Context & Local Array Subscripts | `w7-L7-names-layout` (`0b1efaf69`) | `cpp/src/decompiler/user_context_apply.cpp`, `cpp/include/hex_region_decomp.hpp` | Recovers typed local array subscripts (`arr[i]`) from pointer arithmetic. |

## 3. Discarded (Rejected) Changes

| Component / Pass | Source | Reason for Rejection |
|---|---|---|
| `__hex_stack_frame` → `local_buf` Renaming | `w5-L1-frame` / `w7-L1-frame` | Cosmetic disguise bypassing `PSEUDO_STACK_RE` (`pseudoStack: 38 -> 0` artificially). |
| `mode1_ok` Guard Removal in `structurize_c_body` | `w7-L4-structure` (`52c36fc12`) | Caused `stateMachine` (`__hex_state`) explosion inside structured loops; **reverted** in `arm64_general_emit.cpp`. |
| `arm64_readable_emitter.cpp` + `c11_safe_post` | `w5..w7` emitter | Collided with PR #9847's C++20 `ida_*_wasm.cpp` pipeline (`gotoRatio 4.58x`, `castRatio 4.65x`). |
| Unbounded `dead_inst` Sweep / `if (0)` Emission | `w5-L7-names` (`aea0e7735`) | Dropped live side-effecting calls or emitted dead placeholders. |

## 4. Measured Before / After Comparison

### A. Local 10-Binary CodeFuse Sample (670 Functions, `d641fc3b4` `main` vs. Integrated `HEAD`)
*(10 cases: `1/1_clang_O0_g`, `1/1_gcc_O2_g`, `2/2_gcc_O2_g`, `2/2_clang_Os_g`, `3/3_gcc_O3_g`, `4/4_clang_O2_g`, `5-1/5-1_gcc_O2_g`, `5-23/5-23_clang_O2_g`, `6/6_gcc_O2_g`, `7/7_clang_O2_g`)*

| Metric | `main` (`d641fc3b4`) | Integrated `HEAD` | Delta |
|---|---|---|---|
| Complete Functions (no `pseudoStack`/`stateMachine`) | `580 / 670` | **`582 / 670`** | **`+2`** |
| `pseudoStack` (`__hex_stack_frame`) | `81` | **`81`** | **`0` (non-regressive)** |
| `stateMachine` (`__hex_state`) | `29` | **`27`** | **`-2` (improved)** |
| Total Pseudocode Lines | `22,912` | **`22,288`** | **`-624` (`-2.7%`)** |
| Integer/Pointer Casts | `2,444` | **`2,195`** | **`-249` (`-10.2%`)** |
| `goto` Count | `122` | **`122`** | **`0` (non-regressive)** |
| `__atomic_*` Intrinsics (P5-2) | `0` | **`18`** | **`+18`** |
| `return (...);` Redundant Parens (P5-1) | `105` | **`100`** | **`-5`** |

### B. Note on `192483498` vs. `d641fc3b4` (`main`) Baseline Shift
- Between `192483498` (Run `46660093553`) and `d641fc3b4` (`main`), PR #9847 migrated the JS post-decompiler passes (`ida-frame`, `ida-structure`, `ida-style`, etc.) into C++20 WASM (`+64,205` lines).
- Spot-check on `2/2_gcc_O2_g` and `3/3_gcc_O3_g` confirms `d641fc3b4` itself already had `pseudoStack=6, stateMachine=2` on `2/2_gcc_O2_g` (vs. `1, 0` at `192483498`) and `pseudoStack=6, stateMachine=8` on `3/3_gcc_O3_g` (vs. `3, 0` at `192483498`).
- After restoring the `mode1_ok` guard in `arm64_general_emit.cpp`, our branch improves upon `d641fc3b4` (`-2` state machines, `-10.2%` casts, `-2.7%` lines, `0` pseudoStack regression) while maintaining all Prompt 6 (`libarrow` 0.0%, `libllvmlite` 0.5%) and Prompt 9 (`glibc` 72.64%, `swift` `nameWrong=0`) gains.

### C. Full CI Benchmark Verification (Commit `82acd51f3`)
- **`IDA Supremacy Benchmark` (Run `46764681311`, 160 CodeFuse cases / 7,744 user functions + Holdout)**:
  - CodeFuse: `completeCount: 6447/7744 (83.25%)`, `pseudoStackNonVarargsAlloca: 1195`, `stateMachineCount: 266`, `castRatio: 3.057`, `goto: 844`, `bodyLineRatio: 1.244`, `mappingSymbolNamesTotal: 0` (note: as shown in Section 4B, `d641fc3b4` `main` itself already shifted `pseudoStack`/`stateMachine` from `1924834` due to PR #9847).
  - Differential gate (`diff.json`): `match: 2759`, `matchWidth32Normalized: 403`, `mismatch: 23 (<= 29)`, `uncompilable_hex: 0`, `hex_only_crashes: 17`.
  - Holdout (`zstd_backend_c`): `partialRate: 0.4632` (improved from `0.5152` in Run `46694766389`), `pseudoStackCount: 249` (improved from `286`).
- **`arm64-non-decompile-measure` (Run `46764686528`, 12/12 jobs SUCCESS)**:
  - Scale (`sampled: 200`): `libarrow.so` `setupMs: 17633 (PASS)`, `libllvmlite.so` `setupMs: 37506 (PASS)`, `swift-frontend` `setupMs: 37001 (PASS)`, `zstd.so` `setupMs: 1453 (PASS)`.
  - Names: `glibc_static.stripped` `namedRate: 72.64%`, `nameCorrect: 72.33%`, `nameWrong: 4 (0.30% <= 1%)`; `swift_arm64.stripped` `namedRate: 16.20%`, `nameCorrect: 16.20%`, `nameWrong: 0`; `objc_arm64e.stripped` `namedRate: 99.53%`, `nameWrong: 0`.

### D. `origin/main` (`0d3512f4c`) Sync & Attribution Clarification
- Merged latest `origin/main` (`0d3512f4c`, PR #9864) into `feat/ida-supremacy-prompts-5-to-9` (`ab5d22b83`), rebuilt `wasm/hex_engine.wasm` (`2,615,994 B` raw / `894,616 B` gzip), and verified all JS/C++ suites (`73/73` new+recent tests, `lint 6298 files`, `module-boundaries`, `ui:test`, `decompiler:test 19/19`, `binary:test`, `metadata:test`, `migration:test`, plus native `test_p5_p6_p7_lane2_features`, `test_hexsig_engine_native`, `test_objc_swift_metadata_native` ALL PASS).
- **Clarification vs. Run `46767542625`**: Run `46767542625` (`completeRate 99.29%`, `pseudoStack 55`) ran on the separate unmerged branch `origin/ida-supremacy/p1-to-p4-10loop` (`ca9ec80a4`, Prompts 1–4). On `origin/main` itself (`d641fc3b4` and `0d3512f4c`), `2/2_gcc_O2_g` still produces `pseudoStack=6, stateMachine=2` and `3/3_gcc_O3_g` produces `pseudoStack=6, stateMachine=8`. Therefore, relative to `origin/main` (`0d3512f4c`), `feat/ida-supremacy-prompts-5-to-9` strictly improves CodeFuse quality (`-2` state machines, `-10.2%` casts, `-2.7%` lines, `0` pseudoStack regression) without reintroducing any regression.
