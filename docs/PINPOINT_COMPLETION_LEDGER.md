# Pinpoint Completion Ledger (`rhgrive3/hex-ida`)

- **Base `main` SHA**: `6ec81099643677c43ae72ad165f31fc5a8a2095e`
- **Integration Branch**: `feat/pinpoint-completion`
- **Design Reference**: `claude/hex-ida-architecture-design-ev9u1w:docs/HEX_PINPOINT_COMPLETION_PROMPT.md`

## 1. Real-Binary Baseline (`main` @ `6ec81099643677c43ae72ad165f31fc5a8a2095e`)

Fixtures verified via `npm run fixtures:large` (exact SHA-256 match):
- `BattleCats` (`tests/.real-fixtures/battlecats`, 28,153,072 B, SHA-256 `567234909b2a33d62548257c4148290d9215d7edf414fa17c6b06fcf8c7cdf13`)
- `TsumTsum` (`tests/.real-fixtures/bainary-test`, 46,402,912 B, SHA-256 `b722a2a9c5162eb1a9972e8636ea94f00ba7cb5674c3352ab3247a2ec79431b8`)
- `YWP` (`tests/.real-fixtures/YWP`, 63,455,952 B, SHA-256 `cd1c72a30ba29f423a670f9e534c8865689ca09890769a95822869c162d240a6`)

### 1.1 Existing Accuracy Gate (`--only=pinpoint,pinpoint-partial`)

| Target | `pinpoint` | `pinpoint-partial` | Gate Status | Notes |
|---|---|---|---|---|
| BattleCats | `1.000` (40/40) | `1.000` (40/40) | PASS | — |
| TsumTsum | `1.000` (40/40) | `0.975` (39/40) | **FAIL** (floor 1.0) | `text label → GADWebAdView._testAdLabelText` |
| YWP | `N/A` (0/0) | `N/A` (0/0) | **UN-GATED (0 queries)** | 0 ObjC classes; C++/Swift target |

### 1.2 Native C++ & WASM Baseline

- `npm run test:cpp-native`: **37/37 passed, 0 failed**
- `node scripts/build-wasm.mjs`: **0-import**, `raw = 2,787,853 B` (2722.5 KiB ≤ 4 MiB), `gzip = 956,072 B` (933.7 KiB ≤ 1.5 MiB), 63 C++20 units, zero diff on `main`.
- Unwired pinpoint tests (§1.7, 5 files): all 5 pass locally (44/44 + issue #5109 PASS), pending `npm run pinpoint:test` wiring in P0.

## 2. Stratified Accuracy, `via` Verification Counts, Corpus & LR Table Identity

*(To be populated upon P0 completion from L8/L10 outputs.)*

- **Labeled Corpus SHA**: *(pending P0)*
- **LR Table (`js/pinpoint/evidence-table.v2.json`) SHA**: *(pending P6)*

## 3. Phase Progress Log

| Phase | Status | Exact SHA | CI Run ID | Conclusion | Blockers (1 sentence) |
|---|---|---|---|---|---|
| P0 | IN PROGRESS | `6ec81099643677c43ae72ad165f31fc5a8a2095e` | — | Baseline reproduced; 10 lanes dispatched | None |
| P1 | PENDING | — | — | — | — |
| P2 | PENDING | — | — | — | — |
| P3 | PENDING | — | — | — | — |
| P4 | PENDING | — | — | — | — |
| P5 | PENDING | — | — | — | — |
| P6 | PENDING | — | — | — | — |
| P7 | PENDING | — | — | — | — |
