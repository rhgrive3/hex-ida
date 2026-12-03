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

### P6 / P7 完了記録 (2026-12-02)
- **P6 (`tools/pinpoint/fit-evidence.mjs` + `js/pinpoint/evidence-table.v2.json`)**:
  - `corpusSha256`: `70432bf4851617d3fe9b1fd0281f642d5bd7ae0c8b1dce66687ad97460c2cecf` (115 real-binary queries across BattleCats / TsumTsum / YWP)
  - `tableSha256`: `81dfa183fcd4c3de6ba0e81638f998a13c6451c258083df6357ccff0dbc7001c`
  - `contentSha256`: `d44134484d8beedde702e89ea38d82d24d76ec5007be39e9cf9775cb8c455484`
  - `fit-evidence.mjs --check`: PASS; `calibrated: true` active in production via `js/pinpoint/rank-core.js`
- **P7 (旧実装削除・境界契約・§3.6 7 feature 追記)**:
  - `js/pinpoint-legacy.js` 削除（0 references）
  - `js/narrate.js` に v2 証拠コード（`field-name-exact-spelling`, `field-name-exact-normalized`, `storage-consistent`, `access-proven`）および `unverified-rival` / `verification-budget` を追加
  - `js/pinpoint/rank-core.js` に `kind: 'field'`, `role`, Phase A `budget` 制御を追加
  - `tests/accuracy-base.mjs` / `tests/accuracy-gate.mjs` / `tests/accuracy-partitions.json` / `tests/accuracy.mjs` に §3.6 の 7 feature を追記（既存 feature / floor / 分母は変更なし）
- **ローカル検証**:
  - `npm run lint`: PASS (`6318 files ok`)
  - `npm run test:cpp-native`: PASS (`38/38`)
  - `npm run semantic:test`: PASS (`12/12`)
  - `tests/run.js`: PASS (`197/197`)
  - `tests/pinpoint-*.test.mjs`: PASS (`78/78`)
  - `tests/pinpoint-p4-field-2group-likely.mjs`: PASS (`19/19`)
  - `npm run module-boundaries:test`, `evidence-writers:test`, `migration:test`: ALL PASS

## 4. 最終検証記録（`c9ef1b173eeb25bdd7e8b231c074da67105484a4` / 2026-12-03）

### 4.1 コーパス・LR テーブル・WASM・単体テスト

- **検証対象コード SHA**: `c9ef1b173eeb25bdd7e8b231c074da67105484a4`（`origin/main` `6c62486f9` マージ済み）
- **Corpus SHA (`corpusSha256`)**: `8e57ad13520082a3d0f4bb2a184816a9497a5eb36d9098023ef39942ac76bb62`（115 queries、`build-labeled-corpus.mjs --check` PASS）
- **LR Table SHA (`tableSha256`)**: `34fdadf4ffe5feb750e8c64191f0318fca59507e69cc113bd44fb2e90e8f4b4b`（`contentSha256: e0003a6d3a735fe6f84ae161f98671286d0d9a728c83a0cbeea14eafbc8b68eb`、`fit-evidence.mjs --check` PASS、`calibrated: true`）
- **WASM (`wasm/hex_engine.wasm`)**: raw `2,982,716 B` (`2.84 MiB` ≤ 4 MiB) / gzip `1,017,526 B` (`0.97 MiB` ≤ 1.5 MiB)、0-import、301 exports（`hex_verify_field_access_batch` 公開）、78 C++20 units
- **C++ ネイティブテスト (`scripts/run-cpp-native-tests.mjs`)**: **50/50 PASS**
- **Pinpoint 単体テスト (`tests/pinpoint-*.test.mjs`)**: **81/81 PASS** / Pinpoint TypeScript エラー **0**
- **境界要件**: 検証器は WASM のみ (`cpp/src/analysis/field_access_verifier.*`)、ランタイムヘルパ ABI 表は `js/analysis/objc-runtime-helpers.js` のみ、ランキング核は `js/pinpoint/rank-core.js` のみ、`js/pinpoint-legacy.js` 削除済み（参照 0）
- **L10 反証再監査**: **承認（0 counterexamples）**

### 4.2 実バイナリ 3 種 × 9 指標（Run 1 / Run 2 全 27 指標 100% 一致・全フロア PASS）

- **PR fast gate**: `#47001695821` (**SUCCESS**) — `https://github.com/rhgrive3/hex-ida/actions/runs/47001695821`
- **Cross-binary accuracy Run 1**: `#47001684131`（計測 27 ジョブ全 SUCCESS・Pinpoint 全フロア PASS）— `https://github.com/rhgrive3/hex-ida/actions/runs/47001684131`
- **Cross-binary accuracy Run 2**: `#47017425580`（計測 27 ジョブ全 SUCCESS・Run 1 と **27/27 指標 0 差分完全一致**）— `https://github.com/rhgrive3/hex-ida/actions/runs/47017425580`

| 指標 | BattleCats | TsumTsum | YWP |
|---|---|---|---|
| `pinpoint` | 1.0000 (40/40) | 1.0000 (40/40) | null (0/0) |
| `pinpoint-partial` | 1.0000 (40/40) | 1.0000 (40/40) | null (0/0) |
| `pinpoint-exact-identity` | 1.0000 (21/21) | 1.0000 (31/31) | 1.0000 (89/89) |
| `pinpoint-typeclass` | 0.9833 (層間差 1.7%) | 1.0000 (層間差 0.0%) | 1.0000 (層間差 0.0%) |
| `pinpoint-verdict` | 1.0000 (confirmed 85/85, FC=0) | 1.0000 (confirmed 97/97, FC=0) | 1.0000 (confirmed 106/106, FC=0) |
| `pinpoint-cxx` | 0.9286 (26/28) | 1.0000 (2/2) | 1.0000 (3/3) |
| `pinpoint-swift` | 1.0000 (628/628) | 0.9986 (733/734) | 1.0000 (370/370) |
| `pinpoint-full` | 0.9998 (4461/4462) | 0.9996 (4570/4572) | 0.9992 (6241/6246) |
| `pinpoint-partial-full` | 0.9861 (3977/4033) | 0.9836 (4029/4096) | 0.9805 (5790/5905) |

### 4.3 `origin/main` (`6c62486f9`) 起因の非 Pinpoint 既知 CI 失敗（未緩和）

1. `Cross-binary accuracy` `Current-main baseline regression gate`: `refs` (`0.999447` / `0.999656` / `0.999751`)・`expr` (`0.5556` / `0.5`) — `origin/main` (`#46998634994`) と同値。
2. `Invariant Gates` (`#47001708153`) `check-analysis-proof`: `userscript-generated-template-out-of-sync` — `origin/main` (`#46998635028`) でも同一失敗。
3. `Invariant Gates` (`#47001708153`) `check-repo-regression`: `tests/decompiler/ida-style.test.mjs` 4 件失敗 — `origin/main` (`6c62486f9`) worktree でも同一失敗。
