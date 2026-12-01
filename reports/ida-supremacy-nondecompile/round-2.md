# Round 2 — 大規模ELFキャッシュ・ObjC/Swift接続・4シグナルglibcマッチャー

- **SHA**: `a75b838f3faa3ed80ad94f12b09a0f9b4e54d2e6`
- **Run ID**: `46435501765`
- **結論**: 全 12/12 ジョブ完了（10 レーン全完了）。ObjC arm64/arm64e が 0% → **99.5%** 達成、大規模 ELF (`arrow`, `llvmlite`) の `ARM64_SLICE_UNAVAILABLE` を完全解消（残るは `artifact-orchestration.js` の ELF `records` 配列チャンク分割のみ）、glibc 関数名は 1.2% → **34.1%** へ大幅向上、Swift 名前復元も 0 → 18 関数へ起動確認。

## 条件別 実測 vs 目標値

| 条件 | 項目 | Round 1 (`2117014c9`) | Round 2 (`a75b838f3`) | 目標値 | 判定 |
|---|---|---|---|---|---|
| 1 | strip iOS ObjC (arm64/arm64e) メソッド名 | 0/422 | **arm64: 99.5% (420/422, wrong 0), arm64e: 99.5% (420/422, wrong 0)** | ≥ 99% | **PASS** |
| 2 | ObjC pseudo-C | SKIPPED | SKIPPED（理由: `js/core/hex-engine-bridge.js` / `js/decompiler/**` の出力整形変更が必要であり制約対象外のため） | ≥ 95% | SKIPPED |
| 3 | strip Swift メタデータメソッド名 | 0 | `swiftDem=18` (`nCor=11, nWrg=7`, 自作型メソッドの約 40%) | ≥ 80% | FAIL |
| 4 | strip static glibc libc 関数名 | 1.2% (wrong 0) | 34.1% (447/1312), wrong 55 (4.2%) | ≥ 70%, wrong ≤ 1% | FAIL |
| 5 | strip static glibc 関数境界 | rec 0.995, pre 1.000 | **rec 0.995, pre 1.000** | ≥ 0.97 / ≥ 0.97 | **PASS** |
| 6 | 呼び出し関係 (callgraph) | rec 0.997–1.000, pre 1.000 | **全 fixture rec 0.997–1.000, pre 1.000** | ≥ 0.99 / ≥ 0.99 | **PASS** |
| 7 | 大規模バイナリ開く (arrow / llvmlite / swift-fe) | swift-fe PASS, arrow/llvmlite FAIL | **swift-fe: 41.5s, RSS 2.52GB PASS**; arrow/llvmlite: 開く成功→`artifact-orchestration` `98MB/95MB > 64MB` | 全開く, ≤ 120s, RSS ≤ 6GB | FAIL |
| 8 | 大規模バイナリ 200 関数デコンパイル | swift-fe PASS | **swift-fe: crash 0, to 0, p50 13ms, p95 111ms PASS** | crash 0, to 0, p95 ≤ 2s | FAIL |
| 9 | 10MB `.so` (zstd) 回帰防止 | 2501ms, p95 202ms | **2494ms, p50 21ms, p95 199ms, RSS 772MiB** | ≤ 2600ms, p95 ≤ 413ms | **PASS** |
| 10 | 初期セクション選択 (`.so` / 実行ファイル) | PASS | **zstd: `.text` (787/790), small: `.text` (72/75), objc: `__objc_stubs` (422/843)** | 最多関数の実行可能セクション | **PASS** |
| 11 | UI ジャンプ / 検索 / リネーム / エラー | objc 109ms, zstd 906ms | **objc: p95 81ms, search 58ms, err 0**; zstd: p95 1269ms, search 48ms, err 0 | p95 ≤ 500ms, search ≤ 200ms, err 0 | FAIL (zstd p95) |
