# Round 3 — ELFオブジェクト配列チャンク分割・Swiftフィールド相関・glibc希少エッジ制御

- **SHA**: `aad0d94301bc9054215afd42ccda908884535b30`
- **Run ID**: `46440346028`
- **結論**: 10/12 ジョブ完了（8 測定レーン完了）。`scale-arrow` と `scale-llvmlite` は `BudgetExceededError` を突破したが、`ensureFunctions()` が 40–100MB の `.text` に対して JS ヒューリスティック `guessFunctions()` を走らせたため長時間化しキャンセル。`glibc` の誤名数は 55 → **23**（-58%）に削減。`ui-zstd` の p95 1235ms の真因が `decompiler-provenance.js` の全行同期 DOM 生成であることを特定。

## 条件別 実測 vs 目標値

| 条件 | 項目 | Round 2 (`a75b838f3`) | Round 3 (`aad0d9430`) | 目標値 | 判定 |
|---|---|---|---|---|---|
| 1 | strip iOS ObjC (arm64/arm64e) メソッド名 | **99.5% / 99.5%** | **arm64: 99.5%, arm64e: 99.5% (wrong 0)** | ≥ 99% | **PASS** |
| 2 | ObjC pseudo-C | SKIPPED | SKIPPED（理由: `js/core/hex-engine-bridge.js` / `js/decompiler/**` の出力整形変更が必要であり制約対象外のため） | ≥ 95% | SKIPPED |
| 3 | strip Swift メタデータメソッド名 | `swiftDem=18` | `swiftDem=19` (`nCor=11, nWrg=8`) | ≥ 80% | FAIL |
| 4 | strip static glibc libc 関数名 | 34.1% (wrong 55) | 26.8% (352/1312), wrong 23 (1.75%) | ≥ 70%, wrong ≤ 1% | FAIL |
| 5 | strip static glibc 関数境界 | **0.995 / 1.000** | **rec 0.995, pre 1.000** | ≥ 0.97 / ≥ 0.97 | **PASS** |
| 6 | 呼び出し関係 (callgraph) | **0.997–1.000 / 1.000** | **全 fixture rec 0.997–1.000, pre 1.000** | ≥ 0.99 / ≥ 0.99 | **PASS** |
| 7 | 大規模バイナリ開く (arrow / llvmlite / swift-fe) | swift-fe PASS | **swift-fe: 36.0s, RSS 2.57GB PASS**; arrow/llvmlite: `guessFunctions()` 過負荷でキャンセル | 全開く, ≤ 120s, RSS ≤ 6GB | FAIL |
| 8 | 大規模バイナリ 200 関数デコンパイル | swift-fe PASS | **swift-fe: crash 0, to 0, p50 11ms, p95 100ms PASS** | crash 0, to 0, p95 ≤ 2s | FAIL |
| 9 | 10MB `.so` (zstd) 回帰防止 | 2494ms, p95 199ms | 3290ms, p50 26ms, p95 262ms, RSS 746MiB | ≤ 2600ms, p95 ≤ 413ms | FAIL (setupMs) |
| 10 | 初期セクション選択 (`.so` / 実行ファイル) | PASS | **zstd: `.text`, small: `.text`, objc: `__objc_stubs`** | 最多関数の実行可能セクション | **PASS** |
| 11 | UI ジャンプ / 検索 / リネーム / エラー | objc 81ms, zstd 1269ms | **objc: p95 157ms, search 85ms, err 0**; zstd: p95 1235ms, search 91ms, err 0 | p95 ≤ 500ms, search ≤ 200ms, err 0 | FAIL (zstd p95) |
