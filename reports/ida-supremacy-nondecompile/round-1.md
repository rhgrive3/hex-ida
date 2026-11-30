# Round 1 — 5並列ワーカー初回実装＋UI統合

- **SHA**: `2117014c92127c5681bf4d6c36c7e5c457d13dbd`
- **Run ID**: `46430274129`
- **結論**: 9/10 レーン完了（`names-glibc-static`, `names-codefuse-stripped`, `names-objc`, `names-arm64e-swift`, `scale-zstd`, `scale-arrow`, `scale-swift-frontend`, `ui-zstd`, `ui-objc`）。`scale-llvmlite` は `source-reader.js` の LRU 退避・再起動ループにより長時間化したためキャンセル。
- **主な変更点**:
  1. ELF 大規模バイナリ対策（`findZero`+`decodeString`、prefetch 予算修正、`.eh_frame` セクション直接パース）
  2. Mach-O 170MB アーティファクト予算圧縮（`packed-strings`、`interned-provenance`、chunked manifest、64MiB 予算維持）
  3. ObjC `pointerFormat` 露出と `objc-method-resolver.js` arm64e PAC 対応
  4. Swift 5 ABI（`Parent` チェーン、`SingletonMetadataInitialization`、`HasOverrideTable`、Resilient Witness、1-hop thunk unwrap）
  5. ELF `bti j` 誤爆修正、`.eh_frame` 範囲フィルタ、末尾関数ウィンドウ境界修正、Debian 12 glibc 2.36 ベース HEX-SIG パック生成
  6. `codeRegion()` 最多関数セクション選択、UI 検索デバウンス短縮・decompile LRU キャッシュ・非同期 C++ index 化

## 条件別 実測 vs 目標値

| 条件 | 項目 | Round 0 (`590e26b93`) | Round 1 (`2117014c9`) | 目標値 | 判定 |
|---|---|---|---|---|---|
| 1 | strip iOS ObjC (arm64/arm64e) メソッド名 | 0/240 (旧) | arm64: 0/422, arm64e: 0/422 (`BlobByteSource` で未実行) | ≥ 99% | FAIL |
| 2 | ObjC pseudo-C (クラス名 / `@"..."` / `[recv sel:arg]`) | SKIPPED | SKIPPED（理由: `js/core/hex-engine-bridge.js` / `js/decompiler/**` の出力整形変更が必要であり制約対象外のため） | ≥ 95% | SKIPPED |
| 3 | strip Swift メタデータメソッド名 | 0 (旧) | 0.000 (`worker-legacy.js` classic VM で ESM import 失敗し未実行) | ≥ 80% | FAIL |
| 4 | strip static glibc libc 関数名 | 0.000 (0/1312) | 0.012 (16/1312), wrong 0 (0.00%) | ≥ 70%, wrong ≤ 1% | FAIL |
| 5 | strip static glibc 関数境界 | rec 0.799, pre 0.720 | **rec 0.995, pre 1.000** | ≥ 0.97 / ≥ 0.97 | **PASS** |
| 6 | 呼び出し関係 (callgraph) | glibc 0.949/0.914 | **全 fixture rec 0.997–1.000, pre 1.000** | ≥ 0.99 / ≥ 0.99 | **PASS** |
| 7 | 大規模バイナリ開く (arrow / llvmlite / swift-fe) | 全滅 | **swift-fe: 46.6s, RSS 2.54GB PASS**; arrow: `16MB cache limit`; llvmlite: 退避ループでキャンセル | 全開く, ≤ 120s, RSS ≤ 6GB | FAIL |
| 8 | 大規模バイナリ 200 関数デコンパイル | 全滅 | **swift-fe: crash 0, to 0, p50 15ms, p95 117ms PASS** | crash 0, to 0, p95 ≤ 2s | FAIL |
| 9 | 10MB `.so` (zstd) 回帰防止 | 2127ms, p95 162ms | **2501ms, p50 21ms, p95 202ms, RSS 774MiB** | ≤ 2600ms, p95 ≤ 413ms | **PASS** |
| 10 | 初期セクション選択 (`.so` / 実行ファイル) | `.init` (1/790) | **zstd: `.text` (787/790), small: `.text` (72/75), objc: `__objc_stubs` (422/843)** | 最多関数の実行可能セクション | **PASS** |
| 11 | UI ジャンプ / 検索 / リネーム / エラー | zstd p95 1139ms | **objc: p95 109ms, search 65ms, err 0**; zstd: p95 906ms, search 39ms, err 0 | p95 ≤ 500ms, search ≤ 200ms, err 0 | FAIL (zstd p95) |
