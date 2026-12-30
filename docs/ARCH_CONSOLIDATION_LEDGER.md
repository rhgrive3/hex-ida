# Hex Architecture Consolidation Ledger

> Single source of truth for progress, fact verification, size budgets, telemetry, conformance vectors, exact-SHA CI evidence, final regression results, and checkpoints (EP-030).
> Design specification: `docs/HEX_ARCH_CONSOLIDATION_IMPLEMENTATION_PROMPT.md` (branch `claude/hex-ida-architecture-design-ev9u1w` @ `b6ebc12cfa1f792b1bf211cf366614ff1abd98b9`).
> Base `main` SHA: `6ec81099643677c43ae72ad165f31fc5a8a2095e` → Consolidated `main` SHA (through Phase 6b): `6cc54d85957f8ee9cd7aaf7ba51b272984a007ef`.

## 1. §1 Fact Re-verification & Post-Consolidation State

| §1 Item | Baseline (`main @ 6ec8109`) | Post-Phase 6b (`main @ 6cc54d859`) | Status / Note |
|---|---|---|---|
| ARM64 decompile paths | T0 (`kMaxParityWords=16`) + `kPasses[0..13]` + `ida_style_pipeline` + text-level `user_context` | **Single unified ARM64 IR pipeline** (`arm64_ir_pipeline.cpp`, Tier 13) with native `UserDecompileContext` inside `ir_naming` / `ir_objc_swift`; `kPasses[0..11]`, T0 emitter, and `arm64_general_emit.cpp` retired | Consolidated (P6a/P6b) |
| `arm64_general_emit.cpp` / `arm64_ir_pipeline.cpp` | 16,886 / 4,390 lines | `arm64_general_emit.cpp` **removed**; `arm64_ir_pipeline.cpp` delegates directly to unified IR (`arm64_decode` → `ir_ssa` → `ir_c_backend`) | Retired in P6b |
| `mini_arm64_emu.cpp` / `mini-arm64-emu.js` | 1,262 / 1,505 lines (37 vectors; 19 P7 fail-closed) | 0-import softfloat FP/SIMD + `HexArm64EmuStateV2`, **91/91 vectors** (18 P0 + 73 P7) WASM/JS bit-exact parity | Completed (P7) |
| 450-line gate | 0 line gates in repo (all 23 hits of `450` were non-gate constants) | 0 line gates | Closed in P0 |
| 600 / 1500 / 2000 line gates | 10 locations across C++/JS (`ida_style_pipeline.cpp` / `ida-style.js` etc.) | ARM64 no longer routes through `ida_style_pipeline` text post-processing; `ida_*.cpp` retained strictly for `x86_64` | ARM64 closed; `x86_64` tracked in §9 |
| `cpp/tests/*_native.cpp` count | 37 (+ fuzz 1), 0 sanitizer jobs | **51/51** native tests PASS + **51/51** ASan+UBSan (`--sanitize`) PASS in CI | Expanded & gated (P0–P6b) |
| Mutable `g_*` definitions in `cpp/src` | 142 across 29 files (baseline ratchet 136 in P8b) | **131** mutable `g_*` across **29** files (`tools/validation/mutable-globals-baseline.json` ratcheted 136 → **131**, delta `-5` from retiring `arm64_general_emit.cpp`) | Ratcheted (P8b → P6b) |
| Direct `memory.grow(` callers in `js/` | 7 files | **0** unauthorized callers across 1,185 JS files (`node tools/validation/wasm-memory-access.mjs` PASS; centralized via `WasmPageBroker`) | Closed (P8a/P8b) |
| `wasm/hex_engine.wasm` size & exports | raw 2,787,853 B / gzip 956,072 B / 0 imports / 292 exports / 189 initial pages | **raw 2,441,033 B** (`-346,820 B` / `-338.7 KiB`) / **gzip 876,687 B** (`-79,385 B` / `-77.5 KiB`) / **0 imports** / **299 exports** (1 mem + 298 fn) / **188 initial pages** (11.75 MiB) / **65 compiled C++20 units** | `net <= 0` PASS; `docs/HEX_MASTER_ARCHITECTURE.md` synced |

## 2. Engine Limits Inventory (Post-Phase 6b `main @ 6cc54d859`)

| Category | Constant / Flag | Location | Value | Reason |
|---|---|---|---|---|
| Decompiler max words | `HEX_ENGINE_MAX_DECOMP_WORDS` | `cpp/src/engine_runtime.hpp` | `32768u` | `hex_engine_decompile_arm64` cap (`HEX_ERR_RESOURCE_LIMIT`); unified IR SSA handles irreducible CFGs. It was `8192u`: functions above 32 KB had no pseudo-C (`REG-LARGE-FUNCTION-LINEAR`). Up to 8192 words the memory tiers are unchanged. Above that one function may take the rest of the 80 MiB WASM memory, so the app runs it in a worker with its own engine (`REG-LARGE-FUNCTION-WORKER`) and falls back to a marked prefix (`truncated-input:N/M`) |
| Legacy ARM64 caps | `kMaxGeneralWords` / `kMaxParityWords` | *(retired in P6b)* | N/A | `arm64_general_emit.cpp` and T0 Resident IR emitter retired |
| IR pipeline output caps | `kMaxTextBytes` / `kMaxLineMap` | `cpp/src/decompiler/passes/arm64_ir_pipeline.cpp` | `256 KiB` / `2048u` | Arena-backed output bounds |
| ABI scanner v2 | `kMaxFuncInsns` / 56 B record | `cpp/src/analysis/abi_param_scanner.cpp` | `4096u` | Explicit `truncated` completeness flag (no silent clamp; P3) |
| Runtime profile | `HEX_MOBILE_MAX_SIG_NODES` / `HEX_DESKTOP_MAX_SIG_NODES` | `cpp/include/hex_runtime_profile.hpp` | `8192u` / `65536u` | Mobile (8 MiB) vs Desktop (48 MiB) type arena |
| HEX-SIG caps | `kMaxPackBytes` / `kMaxIndexEntries` / `kMaxBatchReqs` / `kMaxStructInsns` | `cpp/src/analysis/hexsig_engine.cpp` | `224 KiB` / `4096u` / `256u` / `4096u` | Slot 4 / static BSS caps |
| User context caps | `NAMES`/`VAR_RENAMES`/`VAR_TYPES`/`STRUCT_FIELDS`/`VAR_STRUCTS`/`COMMENTS` | `cpp/src/decompiler/user_context.hpp` | `64/64/64/128/32/64` | Zero-heap fixed storage, applied natively in IR naming/ObjC-Swift |
| WASM link | `stack-size` / `max-memory` | `scripts/build-wasm.mjs` | `1 MiB` / `80 MiB` | Linear memory budgets; no file-size limit, see §3 (`--max-memory` raised from 64 MiB on 2026-12-29 by the repository owner; iPadOS Safari on a real device is still unmeasured, see §9) |

## 3. Size Ledger

> The G2 file-size limits (raw <= 4 MiB, gzip <= 1.5 MiB) were removed by the repository owner on 2026-12-23: a correct
> decompiler fix must not be blocked by them (the engine was 469 bytes below the gzip limit). The build prints both
> sizes and warns when the engine grows by 50 KiB or more. The memory limit was 64 MiB at that time and is 80 MiB (1,280 pages) since 2026-12-29.

> Note (WO-2 §4.5): Node gzip-9 byte counts vary by `±0.5%` across zlib versions.

| Phase / Milestone | PR | Exact `main` SHA | Raw Bytes | Raw Delta vs Base | Gzip-9 Bytes (Node) | Gzip Delta vs Base | Exports | Imports | Status |
|---|---|---|---:|---:|---:|---:|---:|---:|---|
| Baseline (`main`) | — | `6ec81099643677c43ae72ad165f31fc5a8a2095e` | 2,787,853 | 0 | 956,072 | 0 | 292 (1 mem + 291 fn) | 0 | BASELINE |
| Phase 0 | #9873 | `12b7d73519c7bad18498692b8d798022a278a234` | 2,810,148 | +22,295 | 964,470 | +8,398 | 293 (1 mem + 292 fn) | 0 | PASS |
| Phase 1 | #9875 | `9ebd92cf25063fcb4edb1d8ab100a0c3c9d68cef` | 2,810,681 | +22,828 | 964,637 | +8,565 | 293 (1 mem + 292 fn) | 0 | PASS |
| Phase 9a | #9876 | `35affbc3172cbf39ddf870ef0d47388a09dd7b72` | 2,794,436 | +6,583 | 962,929 | +6,857 | 293 (1 mem + 292 fn) | 0 | PASS |
| Phase 8a | #9877 | `becb14f69f5798884614cd643103be8138a4539d` | 2,810,681 | +22,828 | 964,637 | +8,565 | 293 (1 mem + 292 fn) | 0 | PASS |
| Phase 2a | #9881 | `4c50d85f0aeb27e6519e42ada4777e03ef1bfb9d` | 2,819,116 | +31,263 | 968,567 | +12,495 | 293 (1 mem + 292 fn) | 0 | PASS |
| Phase 7 | #9880 | `74c205b046ad245e8b7e9cc5f15caed837d598b2` | 2,877,964 | +90,111 | 984,722 | +28,650 | 296 (1 mem + 295 fn) | 0 | PASS |
| Phase 2b | #9892 | `f6bbb5d4852f6b7f4e0d8e031b1d0b540e12603e` | 2,949,386 | +161,533 | 1,006,839 | +50,767 | 298 (1 mem + 297 fn) | 0 | PASS |
| Phase 3 | #9893 | `e9364b24b9a13a3c86d67a36105c3c1b97e9fbe6` | 2,951,403 | +163,550 | 1,007,766 | +51,694 | 299 (1 mem + 298 fn) | 0 | PASS |
| Phase 5 | #9894 | `2231e9df5463e2f8e24703b0e2bd66642ff3f351` | 2,951,403 | +163,550 | 1,007,768 | +51,696 | 299 (1 mem + 298 fn) | 0 | PASS |
| Phase 4 | #9896 | `6c62486f9b176d9bcb0139eaf441724b77f799da` | 2,951,806 | +163,953 | 1,007,845 | +51,773 | 299 (1 mem + 298 fn) | 0 | PASS |
| Phase 8b/9bc | #9897 | `6ab8cfd13755b3b786493d0c6fbf2d4a7c77a3af` | 2,951,806 | +163,953 | 1,007,845 | +51,773 | 299 (1 mem + 298 fn) | 0 | PASS |
| Phase 6a | #9900 | `358d96b4137140e95e4bc6be2c8e4d3b338e2617` | 2,996,263 | +208,410 | 1,026,078 | +70,006 | 299 (1 mem + 298 fn) | 0 | PASS (pre-retirement) |
| **Phase 6b (Final)** | **#9903** | **`6cc54d85957f8ee9cd7aaf7ba51b272984a007ef`** | **2,441,033** | **-346,820 (-338.7 KiB)** | **876,687** | **-79,385 (-77.5 KiB)** | **299 (1 mem + 298 fn)** | **0** | **PASS (`net <= 0`)** |

## 4. Golden Corpus Tier Distribution (Final — 45 Functions, 100% Unified IR)

| Tier ID | Path | Phase 0 Baseline | Post-Phase 6b Final |
|---:|---|---:|---:|
| 0 | `T0` (Resident IR → `c_emitter`, retired in P6b) | 4 | 0 |
| 1–12 | `kPasses[0..11]` (specialized passes, retired in P6b) | 31 | 0 |
| **13** | **`ir_pipeline` (Unified ARM64 IR Pipeline)** | **4** | **45** |
| 14 | `kPasses[13]` (`arm64_general_emit`, retired in P6b) | 6 | 0 |
| **Total** | **All 15 original target categories preserved** | **45** | **45 (100% Tier 13)** |

- Determinism (2× run byte match): **45/45 (100.0%)**
- Shadow parity (`HEX_EMIT_FLAG_IR_SHADOW = 256`): **45/45 (100.0%)**, `g8_byte_identical=true`, `g8_mismatch_count=0`
- Quality totals: `goto=0`, `cast=0`, `lines=415`, `unknown_insn=0`

## 5. Conformance Vector Counts & Shadow Metrics

| Suite | File(s) | Vector Count | Status (`main @ 6cc54d859`) |
|---|---|---:|---|
| Golden Decompiler Snapshot | `tests/fixtures/decomp-golden/manifest.json` | 45 functions (15 original categories → 100% Tier 13) | PASS (45/45, 2× byte-exact) |
| IR Shadow Parity Gate | `tools/decompiler/golden-snapshot.mjs --verify --shadow-report` | 45/45 (100%) | PASS (`g8_byte_identical=true`, 0 mismatches) |
| ARM64 ABI Vectors (AAPCS64 + Darwin) | `tests/fixtures/abi-vectors/arm64-{aapcs64,darwin}.json` | 166 (83 + 83) | PASS (`--check` + WASM === JS 166/166) |
| ARM64 Emulator Vectors | `tests/fixtures/emu-vectors/arm64-fp-simd.jsonl` | 91 (18 P0 + 73 P7) | PASS (91/91 WASM v2 === JS bit-exact, 2× deterministic) |

## 6. `ida_style_pipeline` Stages → Phase 5 IR Module Mapping

| Stage (`ida_style_pipeline.cpp`) | Legacy Gate | Phase 5 IR Owner | ARM64 Status |
|---|---|---|---|
| Input mask / signature parse / prelude | `<= 1 MiB` | `c_printer` + `ir_types` | Migrated (P5/P6b) |
| One-liner expand / decl split / NEON rewrite | `!reexecutable` | `c_printer` + `ir_expr_simplify` | Migrated (P5/P6b) |
| Stage 1a/1b: state-machine & loop structuring | `<= 2000` lines + budget | `ir_structurer` | Migrated (P5/P6b) |
| Frame canary drop & stack slot promotion | `opt_promote_frame` | `ir_ssa` + `ir_types` | Migrated (P5/P6b) |
| NZCV flag folding | none | `ir_expr_simplify` + `ir_ssa` | Migrated (P5/P6b) |
| Pre-tidy opt (webs, prop, DCE, 64→32 narrow, `v1..vN`, retype) | budget | `ir_ssa` + `ir_expr_simplify` + `ir_types` + `ir_naming` | Migrated (P5/P6b) |
| Stage: `tidyExpressions` | budget | `ir_expr_simplify` + `ir_types` | Migrated (P5/P6b) |
| Stage 2: `rewritePointers` | `<= 1500` lines + budget | `ir_types` + `ir_expr_simplify` + `c_printer` | Migrated (P5/P6b) |
| Post-tidy polish, const store coalesce, paren strip | budget | `ir_ssa` + `ir_expr_simplify` + `c_printer` | Migrated (P5/P6b) |
| Stage 4: `annotateNames` + `stringAt` | `<= 600` lines + budget | `ir_naming` + `ir_objc_swift` | Migrated (P5/P6b) |
| `PHASE_POST_NAMES` ctrl + Stage 5: `polishLayout` | `<= 600` lines + budget | `ir_structurer` + `c_printer` | Migrated (P5/P6b) |

> Note: `cpp/src/decompiler/ida_style_*.cpp` remains compiled solely for `x86_64` decompilation until `x86_64` is migrated onto the unified IR pipeline (see §9).

## 7. Phase Status & Exact-SHA Evidence

| Phase | Track | PR | Status | Exact `main` SHA | CI Result | Summary / Residual Scope |
|---|---|---|---|---|---|---|
| P0 | All | [#9873](https://github.com/rhgrive3/hex-ida/pull/9873) | COMPLETED | `12b7d73519c7bad18498692b8d798022a278a234` | PASS | Fact audit, golden corpus (45), ABI vectors (166), emu vectors, ASan+UBSan CI, `last_tier` export |
| P1 | A | [#9875](https://github.com/rhgrive3/hex-ida/pull/9875) | COMPLETED | `9ebd92cf25063fcb4edb1d8ab100a0c3c9d68cef` | PASS | `DecompSession` encapsulation & deterministic per-call session isolation |
| P9a | C | [#9876](https://github.com/rhgrive3/hex-ida/pull/9876) | COMPLETED | `35affbc3172cbf39ddf870ef0d47388a09dd7b72` | PASS | TypeScript check ratchet & JS module boundary hardening |
| P8a | C | [#9877](https://github.com/rhgrive3/hex-ida/pull/9877) | COMPLETED | `becb14f69f5798884614cd643103be8138a4539d` | PASS | JS `WasmPageBroker` & `wasm-memory-access.mjs` lint (0 unauthorized `memory.grow`) |
| P2a | A | [#9881](https://github.com/rhgrive3/hex-ida/pull/9881) | COMPLETED | `4c50d85f0aeb27e6519e42ada4777e03ef1bfb9d` | PASS | ARM64 IR decode & `ir_core.hpp` expansion |
| P7 | B | [#9880](https://github.com/rhgrive3/hex-ida/pull/9880) | COMPLETED | `74c205b046ad245e8b7e9cc5f15caed837d598b2` | PASS | ARM64 FP/SIMD 0-import softfloat, `HexArm64EmuStateV2`, 91/91 WASM/JS parity |
| P2b | A | [#9892](https://github.com/rhgrive3/hex-ida/pull/9892) | COMPLETED | `f6bbb5d4852f6b7f4e0d8e031b1d0b540e12603e` | PASS | IR SSA builder/optimizer, shadow probe, 8192-word irreducible CFG support |
| P3 | A | [#9893](https://github.com/rhgrive3/hex-ida/pull/9893) | COMPLETED | `e9364b24b9a13a3c86d67a36105c3c1b97e9fbe6` | PASS | ARM64 ABI classifier (166/166), scanner v2 (56 B, explicit `truncated`), IR call ABI |
| P5 | A | [#9894](https://github.com/rhgrive3/hex-ida/pull/9894) | COMPLETED | `2231e9df5463e2f8e24703b0e2bd66642ff3f351` | PASS | AST structurer, C printer, expression naming / ObjC-Swift, IR C backend |
| P4 | A | [#9896](https://github.com/rhgrive3/hex-ida/pull/9896) | COMPLETED | `6c62486f9b176d9bcb0139eaf441724b77f799da` | PASS | TIL internal C++ API, IR `TypeEnv` / `TypePropagation`, deterministic budget gates |
| P8b/9bc | A/C | [#9897](https://github.com/rhgrive3/hex-ida/pull/9897) | COMPLETED | `6ab8cfd13755b3b786493d0c6fbf2d4a7c77a3af` | PASS | C++ `PageBroker`, `HexEngineCtx`, mutable-globals ratchet (136), ESM web bundle & WASM loader tests |
| P6a | A | [#9900](https://github.com/rhgrive3/hex-ida/pull/9900) | COMPLETED | `358d96b4137140e95e4bc6be2c8e4d3b338e2617` | UNVERIFIED-HISTORICAL (see `docs/work-orders/state/main-red-3b97ecdcb.md` & `docs/ledger/phases.json`) | ARM64 IR primary cutover, 45/45 Tier 13 & 45/45 shadow parity (`g8_byte_identical=true`) |
| P6b | A | [#9903](https://github.com/rhgrive3/hex-ida/pull/9903) | COMPLETED | `6cc54d85957f8ee9cd7aaf7ba51b272984a007ef` | UNVERIFIED-HISTORICAL (see `docs/work-orders/state/main-red-3b97ecdcb.md` & `docs/ledger/phases.json`) | Retired `kPasses[0..11]`, ARM64 T0, `arm64_general_emit.cpp`; WASM `-346,820 B` raw / `-79,385 B` gzip (`net <= 0`), mutable globals 136 → 131 |

## 8. Final Full Regression Evidence (`main @ 6cc54d85957f8ee9cd7aaf7ba51b272984a007ef`)

| # | Command | Result | Exact Measured Output |
|---:|---|---|---|
| 1 | `npm run test:cpp-native` | **PASS** | `51/51 passed, 0 failed` (62 library units) |
| 2 | `node scripts/run-cpp-native-tests.mjs --sanitize` | **PASS** | `51/51 passed, 0 failed` (clang++ ASan+UBSan) |
| 3 | `node tools/decompiler/golden-snapshot.mjs --verify --shadow-report /tmp/final-shadow.json` | **PASS** | `45/45` PASS, determinism `45/45 (100.0%)`, tier `13: 45`, `g8_byte_identical=true (mismatches=0)`, `goto=0, cast=0, lines=415, unknown_insn=0` |
| 4 | `node tools/abi/gen-abi-vectors.mjs --check` | **PASS** | `arm64-aapcs64.json` (83 vectors) + `arm64-darwin.json` (83 vectors) = `166/166` |
| 5 | `node --test tests/abi/arm64-abi-wasm-js-conformance.test.mjs tests/wasm-abi-scanner.test.mjs` | **PASS** | `13/13 passed, 0 failed` (166/166 WASM === JS ABI conformance + scanner v2) |
| 6 | `node --test tests/arm64-emu-wasm-js-conformance.test.mjs` | **PASS** | `4/4 passed, 0 failed` (91/91 P0+P7 vectors WASM v2 === JS bit-exact) |
| 7 | `node --test tests/decompiler/tier-telemetry.test.mjs tests/decompiler/ir-shadow-gate.test.mjs tests/decompiler/x86_64-wasm-coverage.test.mjs tests/performance/wave7-expanded-parity.test.mjs` | **PASS** | `17/17 passed, 0 failed` |
| 8 | `node tests/decompiler/run.mjs` | **PASS** | `19/19 files passed` |
| 9 | `node tools/validation/no-mutable-globals.mjs` | **PASS** | `131 mutable g_* across 29 files (baseline: 131, delta: 0)` |
| 10 | `node tools/validation/wasm-memory-access.mjs && node --test tests/wasm-page-broker.test.mjs` | **PASS** | `1185 js files checked, 0 unauthorized memory.grow calls` + `3/3 passed` |
| 11 | `NODE_OPTIONS=--experimental-global-webcrypto node --test tests/phase6/foundation/capability-truth.test.mjs tests/phase9/foundation/preflight.test.mjs` | **PASS** | `13/13 passed, 0 failed` |

## 9. Out-of-Scope Items, Residual Blockers & Checkpoints (EP-030)

### Out-of-Scope / Residual Blockers (Fact-Based)
1. **`x86_64` IR Migration (sole blocker for removing `HEX_EMIT_FLAG_JS_PARITY` & `ida_style_*.cpp`)**: On ARM64, `HEX_EMIT_FLAG_JS_PARITY` is a no-op and all 45 golden functions run on the unified IR pipeline (Tier 13). Complete deletion of the `HEX_EMIT_FLAG_JS_PARITY` flag bit and `cpp/src/decompiler/ida_style_*.cpp` remains blocked solely on migrating the `x86_64` decompiler to the unified IR pipeline.
2. **WASM `--max-memory` Ceiling (`80 MiB` / 1280 pages)**: Raised from `64 MiB` on 2026-12-29 by explicit instruction of the repository owner. It superseded the former gate on real-device iPadOS Safari `WebAssembly.Memory.prototype.grow()` evidence; that measurement is still outstanding. The memory is a maximum, not an initial size: an engine that never needs the extra pages never commits them, and a refused `grow()` ends in a structured out-of-memory status (`WasmPageBroker`, `HEX_ERR_OOM`).
3. **Remaining `cpp/src` Mutable Globals (131 across 29 files)**: Ratcheted down from 136 → 131 in Phase 6b (`arm64_general_emit.cpp` retirement) and enforced by `tools/validation/no-mutable-globals.mjs`; further reduction to zero requires migrating remaining engine-lifetime caches and BSS buffers into `HexEngineCtx` in follow-up work.

### Checkpoints (EP-030)
- **2026-12-02 (P0 Local Integration)**: Verified all §1 facts on `main @ 6ec81099643677c43ae72ad165f31fc5a8a2095e`; confirmed 0 occurrences of 450-line gate; merged S3 (166 ABI vectors), S7 (37 emu vectors + conformance test), S10 (45-function golden snapshot); added `--sanitize` ASan+UBSan mode and `hex_engine_decompile_last_tier()`.
- **2026-12-03 (P0–P9c Consolidation Complete)**: Sequentially merged P0 (#9873), P1 (#9875), P9a (#9876), P8a (#9877), P2a (#9881), P7 (#9880), P2b (#9892), P3 (#9893), P5 (#9894), P4 (#9896), P8b/9bc (#9897), P6a (#9900 @ `358d96b41`), and P6b (#9903 @ `6cc54d859`) to `main` with green CI on every PR. Final `wasm/hex_engine.wasm`: raw `2,441,033 B` (`-346,820 B` vs baseline), gzip `876,687 B` (`-79,385 B` vs baseline), `0` imports, `299` exports, `65` C++20 units. All 11 final regression suites passed on `main @ 6cc54d859`.
- **2026-12-03 (P5W W3a–d, W4a–c, W5b, D8, AUD-C/D, P66-prep, W3-INT + W7 via PR #9902)**: Landed Wave 1 (W3a call-arg DCE roots, W3b `ir_ctype_bridge` + `ir_c_backend` types/ABI, W4a real `TilView` + `AbiProfile`, D8 `HexArm64EmuStateV2` header `static_assert` + v1 comment, AUD-C `no-silent-catch` ratchet 998/265, AUD-D 64 MiB ObjC fallback telemetry, P66-prep `engine`/`fallbackReason` DTO), Wave 2 (W3c `decompile_arm64_ir_v2`, W4c session-arena `UserDecompileContext`, W5b `ir-quality-compare.mjs`), Wave 3 (W3d golden 45-function e2e vectors + native test, W4b `WorkBudget` across all IR v2 stages), and Wave 4 (W3-INT + W7: wired 4 IR v2 TUs into `build-wasm.mjs` + `hex_engine_decompile_get_emitter_id` / `hex_engine_decompile_arm64_ir_v2_probe` in `engine_runtime.cpp`). Post-Phase-6b WASM W7 measurement (69 C++20 units): raw `2,537,120 B` (`2477.7 KiB`), gzip `910,283 B` (`888.9 KiB` < `1.40 MiB` cap). Verified: C++ Native Tests CI (normal + ASan/UBSan, run `47033574259`) PASS, `no-mutable-globals` PASS (131/29, delta 0), `no-silent-catch` PASS (998/265, delta 0), `wasm-memory:test` PASS, `lint` PASS, `ui:test` PASS.
