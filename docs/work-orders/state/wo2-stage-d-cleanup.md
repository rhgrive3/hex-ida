# WO-2 Stage D Cleanup Audit & Import Graph

- **Date**: 2026-12-03
- **Scope**: `WO2_REPO_INTEGRITY.md` §6 (legacy JS, `worker*.js` chain, `patch-studio-model.js`, OpenJev relay, C++ `static` arrays, generated doc facts).

## 1. Legacy JS Import Graph (Verified Before Any Deletion)

All five legacy JS modules currently have active runtime and/or test importers and therefore MUST remain until their callers migrate (zero-regression policy):

| Legacy File | Active Runtime Importers | Active Test Importers | Disposition |
|---|---|---|---|
| `js/dataflow-legacy.js` | `js/dataflow.js`, `js/verify.js` | `tests/audit-fix-lane03.test.mjs`, `tests/issue-3640-*`, `tests/phase4/issue-3637-*`, `tests/phase4/issue-6116-*`, `tests/pinpoint-architecture-contracts.test.mjs` | Retain facade; migrate callers in follow-up |
| `js/objc-legacy.js` | `js/objc.js`, `js/swift.js`, `js/apple/knowledge.js`, `js/apple/objc-metadata.js` | `tests/audit-fix-lane03.test.mjs`, `tests/audit-track-r2-08-metadata-symbols.test.mjs` | Retain (WO-5 owns `js/apple/*` & `js/swift.js`) |
| `js/report-legacy.js` | `js/report.js` | `tests/audit-track-r2-09-app-report-gemini.test.mjs` | Retain (WO-4 owns `js/report-legacy.js` decompile call sites) |
| `js/types-legacy.js` | `js/types.js` | `tests/audit-fix-lane03.test.mjs`, `tests/audit-track-r2-07-*`, `tests/decompiler/humaneval-legacy-fixes.test.mjs`, `tests/issue-5660-*`, `tests/issue-bainary-test-10lane-audit.test.mjs`, `tests/pass3-track-f-*`, `tests/review-923-shard-02.test.mjs` | Retain facade |
| `js/legacy-stack-compat-repair.js` | `js/ir.js` | `tests/audit-fix-lane03.test.mjs`, `tests/audit-track-r2-07-*`, `tests/issue-430-memory-escape.mjs` | Retain until WO-1 IR v2 cutover removes legacy stack repair |

## 2. Cross-WO Handoffs (Per Roadmap §5 Ownership)

- **OpenJev Relay (`/api/jev/systemone` `x-hex-ai-capability`)**: `js/analysis/query/jev-advisory.js` is owned by **WO-4**. Handed to WO-4 to attach `x-hex-ai-capability` header (server-side fail-closed guard in `worker-entry.js` remains intact).
- **`js/ui/patch-studio-model.js` mnemonic string parsing**: Requires WASM decoder instruction-metadata export from **WO-1** before replacing string parsing.
- **C++ `static` arrays (`deobf_eval_arm64`, `cff_unflatten`, `crypto_entropy_scanner`, `emu`)**: Tracked under `tools/validation/no-mutable-globals.mjs` (baseline ratcheted at 131/29); Arena migration owned by **WO-1** (`cpp/src/decompiler/**`).
- **MASTER Invariant 12**: Already updated in `#9914` (`3b97ecdcb`).

## 3. WO-2 Silent Catch Burn-Down (`G-SILENT`)

- Starting WO-2 count: **594** (repo total: 1,011).
- Target (WO-2 §8): **<= 297** (>= 50% reduction using structured `recordFallback('<module>:catch_L<line>')` telemetry, never `console.warn`).
- Enforced permanently by `tools/validation/silent-catch-baseline.wo2.json` and `tests/validation/gen-facts.test.mjs`.
