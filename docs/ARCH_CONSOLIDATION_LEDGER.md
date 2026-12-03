# Hex Architecture Consolidation Ledger

> Single source of truth for progress, fact verification, size budgets, telemetry, conformance vectors, exact-SHA CI evidence, and checkpoints (EP-030).
> Design specification: `docs/HEX_ARCH_CONSOLIDATION_IMPLEMENTATION_PROMPT.md` (branch `claude/hex-ida-architecture-design-ev9u1w` @ `b6ebc12cfa1f792b1bf211cf366614ff1abd98b9`).
> Base `main` SHA: `6ec81099643677c43ae72ad165f31fc5a8a2095e`.

## 1. §1 Fact Re-verification (`main @ 6ec81099643677c43ae72ad165f31fc5a8a2095e`)

| §1 Item | Design Doc Statement | Re-verified on `main @ 6ec8109` | Delta / Note |
|---|---|---|---|
| ARM64 decompile paths | T0 (`kMaxParityWords=16`) + `kPasses[0..13]` + `ida_style_pipeline` + text-level `user_context` | Confirmed (`cpp/src/engine_runtime.cpp:45,76-90,113-128,856-`) | Exact match |
| `arm64_general_emit.cpp` / `arm64_ir_pipeline.cpp` lines | 16,886 / 4,390 | 16,886 / 4,390 | Exact match |
| `mini_arm64_emu.cpp` / `mini-arm64-emu.js` lines | 1,262 / 1,505 | 1,262 / 1,505 | Exact match |
| 450-line gate | Not found in `cpp/src` or `js/decompiler` | **Confirmed: 0 line gates exist in the entire repo** (all 23 hits of `\b450\b`/`450u` across `cpp/`, `js/`, `userscript/`, `tools/`, `tests/`, `docs/` are UI click suppression ms, behavior/RMW weights, HexSig thresholds, or test literals) | Closed in Phase 0 |
| 600 / 1500 / 2000 line gates | 600 (`ida_style_pipeline.cpp:1804,1808,1884`, JS `ida-style.js:5734,5834`, `ida-style-wasm-bridge.js:882`, `ida-names.js:1713`), 1500 (`:1767`), 2000 (`:1706`) | Confirmed (10 locations across C++/JS incl. `js/decompiler/ida-style.js:2973,4324` and `cpp/include/hex_ida_style.hpp:43`) | Exact match |
| `cpp/tests/*_native.cpp` count | 37 (+ fuzz 1) | 37 on `main` → **38** after P0 (`test_mini_arm64_emu_native.cpp` added); 0 sanitizer jobs on `main` | +1 native test & `--sanitize` added in P0 |
| Mutable `g_*` definitions in `cpp/src` | ~315 | **142** global-scope mutable `g_*` across 29 files (**135** WASM-active, 7 native-only `#if !defined(__wasm__)`, +1 fn-local `static` `g_rust_legacy_tmp` in `llvm_demangle_wasm.cpp:1054`). Top: `engine_runtime.cpp` (19), `image_store.cpp` (11), `llvm_demangle_wasm.cpp` (10), `x86_64_decomp.cpp` (10). 4-way split: (a) constexpr 0, (b) per-call session 37, (c) engine-lifetime cache 60, (d) BSS buffer 45. | Refined by AST/token audit (S2) |
| `js/` file count & `getHexEngineExports` callers | 1,171 `.js` files; 33 importers | 1,171 `.js` files; 34 files reference `getHexEngineExports` | +1 reference |
| Direct `memory.grow(` callers in `js/` | 7+ files | Exactly 7 files (`wasm-abi-scanner.js:125`, `wasm-behavior-classifier.js:127`, `wasm-callgraph-metrics.js:421`, `wasm-const-table-scanner.js:221`, `wasm-func-fingerprint.js:66`, `wasm-jumptable-scanner.js:122`, `wasm-x86-64-rmw-scanner.js:67`) | Exact match |
| `wasm/hex_engine.wasm` size & exports | raw 2,787,853 B / gzip 956,072 B / 0 imports | Confirmed raw 2,787,853 B / Node gzip-9 956,072 B / 0 imports / **292 exports** (1 memory + 291 funcs), **189 initial pages** (11.81 MiB). `docs/HEX_MASTER_ARCHITECTURE.md:46` lagged at 288 exports & 168 initial pages → updated in P0 to **293 exports** (1 memory + 292 funcs) & 189 initial pages. | Doc synced in P0 |
| `js/core/hex-engine-wasm.js` size | 3.73 MB | 3,726,130 B raw / 1,305,410 B gzip-9 | Exact match |

## 2. Engine Limits Inventory (Baseline `main @ 6ec8109`)

| Category | Constant / Flag | Location (`file:line`) | Value | Reason |
|---|---|---|---|---|
| Decompiler max words | `HEX_ENGINE_MAX_DECOMP_WORDS` | `cpp/src/engine_runtime.hpp:28` | `8192u` | `hex_engine_decompile_arm64` cap (`HEX_ERR_RESOURCE_LIMIT`) |
| General emitter cap | `kMaxGeneralWords` | `cpp/src/decompiler/passes/arm64_general_emit.cpp:49` | `8192u` | `try_emit_arm64_general` input cap |
| IR pipeline caps | `kMaxWords` / `kMaxBlocks` / `kMaxStackSlots` | `cpp/src/decompiler/passes/arm64_ir_pipeline.cpp:16-18` | `512u` / `512u` / `64u` | Fixed IR arrays (to be arena-sized in P2) |
| IR pipeline caps | `kMaxInsts` / `kMaxPhiArgs` / `kMaxTextBytes` / `kMaxLineMap` | `cpp/src/decompiler/passes/arm64_ir_pipeline.cpp:23-26` | `4096u` / `4096u` / `256 KiB` / `2048u` | Scratch/output fixed caps |
| T0 parity cap | `kMaxParityWords` | `cpp/src/engine_runtime.cpp:45` | `16u` | Straight-line strict T0 cap |
| ABI scanner cap | `kMaxFuncInsns` | `cpp/src/analysis/abi_param_scanner.cpp:36` | `4096u` | Currently silent clamp → explicit `truncated` in P3 |
| Runtime profile | `HEX_MOBILE_MAX_SIG_NODES` / `HEX_DESKTOP_MAX_SIG_NODES` | `cpp/include/hex_runtime_profile.hpp:31,40` | `8192u` / `65536u` | Mobile (8 MiB) vs Desktop (48 MiB) type arena |
| HEX-SIG caps | `kMaxPackBytes` / `kMaxIndexEntries` / `kMaxBatchReqs` / `kMaxStructInsns` | `cpp/src/analysis/hexsig_engine.cpp:8-11` | `224 KiB` / `4096u` / `256u` / `4096u` | Slot 4 / static BSS caps |
| User context caps | `NAMES`/`VAR_RENAMES`/`VAR_TYPES`/`STRUCT_FIELDS`/`VAR_STRUCTS`/`COMMENTS` | `cpp/src/decompiler/user_context.hpp:19-24` | `64/64/64/128/32/64` | Zero-heap fixed storage |
| User context string caps | `IDENT`/`SYMBOL`/`TYPE`/`COMMENT` | `cpp/src/decompiler/user_context.hpp:27-30` | `64/128/96/192` | Security boundary NUL-terminated lengths |
| User context out buf | `kUserContextOutBufCap` | `cpp/src/decompiler/user_context_apply.hpp:14` | `256 KiB` | Shared BSS buffer |
| WASM link / budgets | `stack-size` / `max-memory` / `RAW` / `GZIP` | `scripts/build-wasm.mjs:518-519,541-542` | `1 MiB` / `64 MiB` / `4 MiB` / `1.5 MiB` | Linear memory & delivery budgets |

## 3. Size Budget Ledger (G2: raw <= 4 MiB, gzip <= 1.5 MiB, Phase 6 net <= 0 vs P0)

| Phase / Milestone | Exact SHA | Raw Bytes | Raw Delta vs Base | Gzip-9 Bytes (Node) | Gzip Delta vs Base | Exports | Imports | Status |
|---|---|---:|---:|---:|---:|---:|---:|---|
| Baseline (`main`) | `6ec81099643677c43ae72ad165f31fc5a8a2095e` | 2,787,853 | 0 | 956,072 | 0 | 292 (1 mem + 291 fn) | 0 | BASELINE |
| Phase 0 (candidate) | *pending commit* | 2,787,988 | +135 | 956,147 | +75 | 293 (1 mem + 292 fn) | 0 | OK |

## 4. Golden Corpus Tier Distribution (Phase 0 Baseline — 45 Functions, 100% Deterministic)

| Tier ID | Path | Functions |
|---:|---|---:|
| 0 | `T0` (Resident IR → `c_emitter`) | 4 |
| 1 | `kPasses[0]` (`simple`) | 4 |
| 2 | `kPasses[1]` (`memory`) | 5 |
| 3 | `kPasses[2]` (`branch_loop`) | 2 |
| 4 | `kPasses[3]` (`fp_atomic`) | 4 |
| 5 | `kPasses[4]` (`calls`) | 2 |
| 6 | `kPasses[5]` (`frame_bl`) | 3 |
| 7 | `kPasses[6]` (`frame_vcall`) | 2 |
| 8 | `kPasses[7]` (`frame_branch_bl`) | 1 |
| 9 | `kPasses[8]` (`frame_multicall`) | 1 |
| 10 | `kPasses[9]` (`objc`) | 3 |
| 11 | `kPasses[10]` (`udf_tail`) | 2 |
| 12 | `kPasses[11]` (`global_thunk`) | 2 |
| 13 | `kPasses[12]` (`ir_pipeline`) | 4 |
| 14 | `kPasses[13]` (`general`) | 6 |
| **Total** | **All 15 tiers covered** | **45** |

## 5. Conformance Vector Counts & Shadow Metrics

| Suite | File(s) | Vector Count | Status |
|---|---|---:|---|
| Golden Decompiler Snapshot | `tests/fixtures/decomp-golden/manifest.json` | 45 functions (15 tiers) | PASS (2× byte-exact) |
| ARM64 ABI Vectors (AAPCS64 + Darwin) | `tests/fixtures/abi-vectors/arm64-{aapcs64,darwin}.json` | 166 (83 + 83) | PASS (`--check` 2×) |
| ARM64 Emulator Vectors | `tests/fixtures/emu-vectors/arm64-fp-simd.jsonl` | 37 (18 P0 + 19 P7 scaffold) | PASS (P0 bit-exact, P7 fail-closed) |
| IR Shadow Mode (Phase 2+) | — | N/A (starts Phase 2) | PENDING |

## 6. `ida_style_pipeline` Stages → Phase 5 IR Module Mapping

| Stage (`ida_style_pipeline.cpp`) | Current Gate | Phase 5 IR Owner |
|---|---|---|
| Input mask / signature parse / prelude | `<= 1 MiB` | `c_printer` + `ir_types` |
| One-liner expand / decl split / NEON rewrite | `!reexecutable` | `c_printer` + `ir_expr_simplify` |
| Stage 1a/1b: state-machine & loop structuring | `<= 2000` lines + budget | `ir_structurer` |
| Frame canary drop & stack slot promotion | `opt_promote_frame` | `ir_ssa` + `ir_types` |
| NZCV flag folding | none | `ir_expr_simplify` + `ir_ssa` |
| Pre-tidy opt (webs, prop, DCE, 64→32 narrow, `v1..vN`, retype) | budget | `ir_ssa` + `ir_expr_simplify` + `ir_types` + `ir_naming` |
| Stage: `tidyExpressions` | budget | `ir_expr_simplify` + `ir_types` |
| Stage 2: `rewritePointers` | `<= 1500` lines + budget | `ir_types` + `ir_expr_simplify` + `c_printer` |
| Post-tidy polish, const store coalesce, paren strip | budget | `ir_ssa` + `ir_expr_simplify` + `c_printer` |
| Stage 4: `annotateNames` + `stringAt` | `<= 600` lines + budget | `ir_naming` + `ir_objc_swift` |
| `PHASE_POST_NAMES` ctrl + Stage 5: `polishLayout` | `<= 600` lines + budget | `ir_structurer` + `c_printer` |

## 7. Phase Status & Exact-SHA Evidence

> Re-verified against code on `main @ 6c62486` (2026-12-03). Detail and evidence (`file:line`): `docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md` §1–§2. "Landed" means merged to `main`; it does not mean the v1 completion criteria are met.

| Phase | Track | Status | Exact SHA | CI Run ID(s) | Conclusion | Blocker (1 sentence) |
|---|---|---|---|---|---|---|
| P0 | All | LANDED | `6c62486` (main) | 46998635028 | cpp-native-tests success; check-analysis-proof / check-repo-regression / invariant-gates failure on main | main is red (userscript template out of sync, semantic-v2 lane, 3 `liftReexecutable*` tests) — fix in W0. |
| P1 | A | LANDED (partial) | `6c62486` | — | `DecompSession` exists; `uctx`/`til`/`abi`/`budget` are never read | Completed by W4. |
| P2 | A | LANDED (partial) | `6c62486` | — | New decode/SSA exist; production IR pipeline still uses its private decoder; shadow measures decode+CFG only | Completed by W1/W5. |
| P3 | A | LANDED (partial) | `6c62486` | — | C++ classifier 166/166 native; `ir_call_abi` targets Resident IR and is unreachable; no WASM classifier export | Completed by W2 and P6-8. |
| P4 | A | LANDED (partial) | `6c62486` | — | Line gates removed; `propagate_ir_types` targets Resident IR and is unreachable | Completed by W2/W4. |
| P5 | A | LANDED (unwired) | `6c62486` | — | C backend has native unit tests only; no production caller | Completed by W3. |
| P5W | A | IN PROGRESS | W1 `0312a591`, W2a `ae387eb5`, W2b `017b3b29` | invariant-gates 47020062418 (W0 @ `9dbd982d`): success — check-plan, check-repo-regression, check-phase45, check-analysis-proof, check-phase8, invariant-gates | native 53/53 PASS; W1 call clobbers (`OP_CALL_CLOBBER`); W2a SSA call ABI binding (`ir_ssa_call_abi`); W2b SSA type solver (`propagate_ssa_types`); all unreachable from exports until W3 | W0 DONE (`2b664f6c`, `e775832e`, `9dbd982d`; CI green). Next: W3 (wire SSA→types→C backend, add new TUs to `build-wasm.mjs`, keep call-snapshot args live through DCE). |
| P6 | A | PENDING | — | — | — | Starts after P5W; x86_64 の IR 化が無い限り、JS_PARITY ビットと ida_*.cpp を完全削除できない。 |
| P7 | B | LANDED | `6c62486` | — | v2 state 0x1350, 91 vectors | D8: header `static_assert` for v2 and JS WASM path still on v1. |
| P8a | C | LANDED | `6c62486` | — | 0 direct `memory.grow(` outside broker | None. |
| P8b | A/C | LANDED (unwired) | `6ab8cfd` | — | `page_broker` / `engine_ctx` not included by production code; `no-mutable-globals` PASS (136/30) but not in `npm run check` or CI | Limit raising waits on P6 and iPadOS Safari real-device memory-grow proof. |
| P9a | C | LANDED | `6c62486` | 46998635028 | typecheck ratchet PASS (5987/6138) | None. |
| P9b | C | LANDED (tests only) | `6ab8cfd` | — | `hex-engine-wasm.js` still embeds base64; `wasm-loader-init-order.test.mjs` not in any npm script | Loader generation in `build-wasm.mjs` not changed yet. |
| P9c | C | LANDED (unwired) | `6ab8cfd` | — | `scripts/build-web.mjs` + test exist, not in any npm script | `index.html` still loads unbundled ESM. |

## 8. Checkpoints (EP-030)

- **2026-12-02 (P0 Local Integration)**: Verified all §1 facts on `main @ 6ec81099643677c43ae72ad165f31fc5a8a2095e`; confirmed 0 occurrences of 450-line gate; merged S3 (166 ABI vectors), S7 (37 emu vectors + conformance test), S10 (45-function golden snapshot); implemented `--sanitize` ASan+UBSan mode (38/38 PASS, 0 UB), `.github/workflows/cpp-native-tests.yml` sanitize job, `hex_engine_decompile_last_tier()` export (293 exports, 0 imports, +135 B raw / +75 B gzip), `test_mini_arm64_emu_native.cpp`, and `tier-telemetry.test.mjs`. Next: run full `npm run check`, capability-truth/preflight, userscript rebuild zero-diff check, push branch, and trigger exact-SHA CI.
- **2026-12-03 (Design v2)**: Re-verified all phases against `main @ 6c62486`. Found: two decompiler IRs in use (Resident IR for types/call-ABI, SSA IR for structurer/C backend), P3–P5 components unreachable from any export, shadow success = decode+CFG only (golden 44/45 "success" vs 4 IR-adopted), and an SSA call-clobber bug (`mov x1,#5; bl; add x0,x0,x1` folds x1=5). Added P5W (W0–W7) before P6 in `docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md`. Local: 49/49 native PASS, golden 45/45 byte-exact.
- **2026-12-03 (P5W W3-INT + W7 on `p5w/integrate` over `main @ f722757`)**: Landed Wave 1 (W3a call-arg DCE roots, W3b `ir_ctype_bridge` + `ir_c_backend` types/ABI, W4a real `TilView` + `AbiProfile`, D8 `HexArm64EmuStateV2` header `static_assert` + v1 comment, AUD-C `no-silent-catch` ratchet 998/265, AUD-D 64 MiB ObjC fallback telemetry, P66-prep `engine`/`fallbackReason` DTO), Wave 2 (W3c `decompile_arm64_ir_v2`, W4c session-arena `UserDecompileContext`, W5b `ir-quality-compare.mjs`), Wave 3 (W3d golden 45-function e2e vectors + native test, W4b `WorkBudget` across all IR v2 stages), and Wave 4 (W3-INT + W7: wired `ir_ssa_call_abi.cpp`, `ir_ssa_types.cpp`, `ir_ctype_bridge.cpp`, `ir_decompile.cpp` into `build-wasm.mjs` + `hex_engine_decompile_get_emitter_id` / `hex_engine_decompile_arm64_ir_v2_probe` in `engine_runtime.cpp`). WASM W7 measurement (82 C++20 units, 2x rebuild zero-diff SHA `f68e733d`): raw `3,186,234 B` (`3111.6 KiB`), gzip `1,086,767 B` (`1061.3 KiB` / `1.036 MiB` < `1.40 MiB` cap). Verified: golden 45/45 byte-exact, `no-mutable-globals` PASS (136/30, delta 0), `no-silent-catch` PASS (998/265, delta 0), full `test:cpp-native` PASS, `wasm-memory:test` PASS, `lint` PASS, `ui:test` PASS.
