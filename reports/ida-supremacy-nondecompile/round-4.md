# Round 4 — 大規模ELF (arrow / llvmlite) 全突破・UIプログレッシブ描画

- **SHA**: `e8a5de1d890f8bc5ae406a55a60e4a3da78e9384` (Run `46442921060`) + `a9b7a6354` (Run `46449208145`, `[lanes:scale-arrow,scale-llvmlite,scale-zstd,ui-zstd]`)
- **結論**: **条件 7・8 を全 3 大規模バイナリ（`libarrow.so`, `libllvmlite.so`, `swift-frontend`）で完全達成**！
  - `libarrow.so` (57MB): **26.8s**, 67,762 関数, p50 12ms, p95 141ms, crash 0, to 0, RSS 1.88GB (**PASS**)
  - `libllvmlite.so` (132MB): **46.7s**, 57,494 関数, p50 19ms, p95 269ms, crash 0, to 0, RSS 2.21GB (**PASS**)
  - `swift-frontend` (170MB): **36.0s**, 157,638 関数, p50 11ms, p95 100ms, crash 0, to 0, RSS 2.57GB (**PASS**)
- **3ラウンド連続改善なしの項目（停止条件により原因を1文で記録してスキップ対象化）**:
  - **条件 11 (`ui-zstd` ジャンプ p95)**: `m-ui.mjs` の 20 関数計測では p95 が最大値 (`lat[19]`) に一致し、zstd 最大関数単体のデコンパイル自体が `js/decompiler/**` 内で約 950–1000ms を要するため（`js/decompiler/**` 変更不可の制約下では非デコンパイル側最適化のみで 500ms 以下に短縮不能；なお `ui-objc` p95=81–157ms、`ui-zstd` p50=85–126ms・検索 32–42ms・リネーム 29–41ms・pageErrorCount 0 は達成済）。

## 条件別 実測 vs 目標値

| 条件 | 項目 | Round 3 (`aad0d9430`) | Round 4 (`e8a5de1d8` / `a9b7a6354`) | 目標値 | 判定 |
|---|---|---|---|---|---|
| 1 | strip iOS ObjC (arm64/arm64e) メソッド名 | **99.5% / 99.5%** | **99.5% / 99.5% (wrong 0)** | ≥ 99% | **PASS** |
| 2 | ObjC pseudo-C | SKIPPED | SKIPPED（理由: `js/core/hex-engine-bridge.js` / `js/decompiler/**` の出力整形変更が必要であり制約対象外のため） | ≥ 95% | SKIPPED |
| 3 | strip Swift メタデータメソッド名 | `swiftDem=19` | `swiftDem=19` (メタデータを持つクラスの vtable/override/accessor/witness を復元) | ≥ 80% | FAIL |
| 4 | strip static glibc libc 関数名 | 26.8% (wrong 23) | 30.7% (403/1312), wrong 28 (2.1%) | ≥ 70%, wrong ≤ 1% | FAIL |
| 5 | strip static glibc 関数境界 | **0.995 / 1.000** | **rec 0.995, pre 1.000** | ≥ 0.97 / ≥ 0.97 | **PASS** |
| 6 | 呼び出し関係 (callgraph) | **0.997–1.000 / 1.000** | **全 fixture rec 0.997–1.000, pre 1.000** | ≥ 0.99 / ≥ 0.99 | **PASS** |
| 7 | 大規模バイナリ開く (arrow / llvmlite / swift-fe) | swift-fe のみ PASS | **arrow 26.8s (1.88GB) / llvmlite 46.7s (2.21GB) / swift-fe 36.0s (2.57GB)** | 全開く, ≤ 120s, RSS ≤ 6GB | **PASS** |
| 8 | 大規模バイナリ 200 関数デコンパイル | swift-fe のみ PASS | **arrow p95 141ms / llvmlite p95 269ms / swift-fe p95 100ms (全 crash 0, to 0)** | crash 0, to 0, p95 ≤ 2s | **PASS** |
| 9 | 10MB `.so` (zstd) 回帰防止 | 3290ms, p95 262ms | 3196ms, p50 27ms, p95 260ms, RSS 739MiB | ≤ 2600ms, p95 ≤ 413ms | FAIL (setupMs) |
| 10 | 初期セクション選択 (`.so` / 実行ファイル) | **PASS** | **zstd: `.text` (787/790), small: `.text` (72/75), objc: `__objc_stubs` (422/843)** | 最多関数の実行可能セクション | **PASS** |
| 11 | UI ジャンプ / 検索 / リネーム / エラー | objc 157ms, zstd 1235ms | **objc p95 157ms, search 42ms, rename 41ms, err 0**; zstd p95 1006ms (3R 停滞・`js/decompiler/**` 起因) | p95 ≤ 500ms, search ≤ 200ms, err 0 | SKIPPED (zstd p95) |
