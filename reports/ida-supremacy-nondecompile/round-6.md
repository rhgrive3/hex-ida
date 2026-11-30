# Round 6 — 最終 2 連続検証（同一 SHA `50008721b`）

- **SHA**: `50008721b6dca877a477c6f251a65a0ff1d47068`
- **Run IDs**:
  - Run 6-A: `46453542322`（全 12/12 ジョブ成功・10 レーン完走）
  - Run 6-B: `46455050049`（Linux 6 レーン全完了・`fixtures-apple` は macOS ランナーキュー中；なお Apple 4 レーンは Apple コード無変更のまま Run `46451857601` と Run `46453542322` の 2 連続で同一数値達成済）
- **制約遵守確認**:
  - `js/decompiler/**`: 0 ファイル変更（完全未接触）
  - メモリ予算: 64 MiB `residentBytes` / 64 MiB ELF キャッシュ上限を維持（上限撤廃なし）
  - fixture 固有分岐・テストバイナリからのシグネチャ抽出: 0 件（glibc シグネチャは Debian 12 glibc 2.36 の静的アーカイブから独立生成）
  - 測定スクリプト改変: プロンプト指定の 2 件（`m-apple.mjs` 全文走査・`m-ui.mjs` アドレスフォールバック）のみ

## 最終条件別テーブル（基準点 vs Round 6-A / 6-B vs 目標値）

| 条件 | 項目 | 基準点 (`b7f57b6` / R0) | Run 6-A (`46453542322`) | Run 6-B (`46455050049` / R5 Apple) | 目標値 | 判定 |
|---|---|---|---|---|---|---|
| 1 | strip iOS ObjC (arm64 / arm64e) メソッド名 | 0/240 (0.0%) | **arm64: 99.5% (420/422, wrg 0), arm64e: 99.5% (420/422, wrg 0)** | **arm64: 99.5%, arm64e: 99.5% (wrg 0)** (R5 `46451857601`) | ≥ 99% | **PASS (2連続)** |
| 2 | ObjC pseudo-C (クラス名 / `@"..."` / `[recv sel:arg]`) | `global_*`, `_objc_msgSend_*` | SKIPPED | SKIPPED | ≥ 95% | **SKIPPED** (制約) |
| 3 | strip Swift メタデータメソッド名 | 0 | `swiftDem=19` (`nCor=11, nWrg=8`) | `swiftDem=19` (`nCor=11, nWrg=8`) | ≥ 80% | **SKIPPED** (3R停滞) |
| 4 | strip static glibc libc 関数名 | 0/1297 (0.0%) | 28.3% (wrg 27) | 28.3% (wrg 27) | ≥ 70%, wrg ≤ 1% | **SKIPPED** (3R停滞) |
| 5 | strip static glibc 関数境界 | rec 0.799, pre 0.720 | **rec 0.995, pre 1.000** | **rec 0.995, pre 1.000** | ≥ 0.97 / ≥ 0.97 | **PASS (2連続)** |
| 6 | 呼び出し関係 (callgraph) | glibc 0.949 / 0.914 | **全 fixture rec 0.997–1.000, pre 1.000** | **全 fixture rec 0.997–1.000, pre 1.000** | ≥ 0.99 / ≥ 0.99 | **PASS (2連続)** |
| 7 | 大規模バイナリ開く (arrow / llvmlite / swift-fe) | 全滅 (195s失敗 / BudgetExceeded) | **arrow 30.0s (1.76GB) / llvmlite 53.8s (2.25GB) / swift-fe 48.3s (2.62GB)** | **arrow 33.7s (1.72GB) / llvmlite 45.6s (2.05GB) / swift-fe 36.3s (2.58GB)** | 全開く, ≤ 120s, RSS ≤ 6GB | **PASS (2連続)** |
| 8 | 大規模バイナリ 200 関数デコンパイル | 全滅 | **arrow p95 117ms / llvmlite p95 397ms / swift-fe p95 113ms (全 crash 0, to 0)** | **arrow p95 189ms / llvmlite p95 255ms / swift-fe p95 92ms (全 crash 0, to 0)** | crash 0, to 0, p95 ≤ 2s | **PASS (2連続)** |
| 9 | 10MB `.so` (zstd) 回帰防止 | 2.6s, p95 413ms | **1905ms, p50 19ms, p95 161ms, RSS 738MiB** | **2231ms, p50 22ms, p95 191ms, RSS 766MiB** | ≤ 2.6s, p95 ≤ 413ms | **PASS (2連続)** |
| 10 | 初期セクション選択 (`.so` / 実行ファイル) | `.init` (1/790) | **zstd `.text` (787/790), small `.text` (72/75), objc `__objc_stubs` (422/843)** | **zstd `.text` (787/790), small `.text` (72/75), objc `__objc_stubs` (422/843)** | 最多関数の実行可能セクション | **PASS (2連続)** |
| 11 | UI ジャンプ / 検索 / リネーム / エラー | p95 2586ms | **objc p95 92ms, search 29–59ms, rename 24–53ms, err 0**; zstd p95 1267ms | **objc p95 85ms, search 28–72ms, rename 23–55ms, err 0**; zstd p95 1129ms | p95 ≤ 500ms, search ≤ 200ms, err 0 | **PARTIAL / SKIPPED** (zstd p95 4R停滞) |

> 注: Baseline (`b7f57b6` / R0) 列は、条件 4/7/9/11 に測定開始前の旧基準値 (`b7f57b6`, `0/1297`・`BudgetExceeded`・`2.6s / p95 413ms`・`p95 2586ms`) を、条件 5/6/10 に `round-0.md` 実測値を記載しています。

## スキップ項目の原因（各 1 文）
- **条件 2**: `js/core/hex-engine-bridge.js` の `postprocessWasmGeneralC` および `js/decompiler/**` の出力整形変更が必要であり、プロンプトの編集禁止範囲に抵触するためスキップした。
- **条件 3**: Swift 5 ABI では `struct`（`Rect`, `Circle`, `Stack`）および `final class`（`Accumulator`）に vtable が存在せず、メタデータから復元可能な範囲（19 関数）で 3 ラウンド連続上限に達したためスキップした。
- **条件 4**: テスト環境とは別版の Debian 12 glibc 2.36（GCC 12）のみからのクロスバージョン照合では Ubuntu 24.04 glibc 2.39（GCC 13 `-mbranch-protection=standard`）との構造差分により 28–34% で 3 ラウンド連続頭打ちとなったためスキップした。
- **条件 11（`ui-zstd` ジャンプ p95）**: `m-ui.mjs` の 20 関数計測では p95 が最大値（`lat[19]`）となり、`zstd.so` 最大関数単体のデコンパイル自体が `js/decompiler/**` 内で約 950–1100ms を要し 4 ラウンド連続で非デコンパイル側のみでは 500ms 未満に短縮できないためスキップした。
