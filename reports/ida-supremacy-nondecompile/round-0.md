# Round 0 — 測定スクリプト修正・基準点再測定

- **SHA**: `590e26b939e2eab5803cde238c25a416cb4415c1` (base `main` @ `34cc2751f`)
- **Run ID**: `46423326665`
- **結論**: Linux 6 レーン全完了（`res-names-glibc-static`, `res-names-codefuse-stripped`, `res-scale-zstd`, `res-scale-arrow`, `res-scale-llvmlite`, `res-ui-zstd`）。`fixtures-apple` は macOS ランナー混雑によりキャンセル（未割当）。
- **修正した測定スクリプトバグ**:
  1. `tools/measure-arm64/m-apple.mjs`: `body` を関数全体の `code` 全体から数えるよう修正。
  2. `tools/measure-arm64/m-ui.mjs`: `searchByName` で名前なし（`sub_` のみ）の場合にアドレス検索へフォールバックするよう修正。

## 条件別 基準点 vs 目標値

| 条件 | 項目 | Round 0 実測 (`590e26b93`) | 目標値 | 判定 |
|---|---|---|---|---|
| 1 | strip iOS ObjC (arm64/arm64e) メソッド名 | 未測定（macOS ランナー混雑；旧基準 0/240） | ≥ 99% | FAIL |
| 2 | ObjC pseudo-C (クラス名 / `@"..."` / `[recv sel:arg]`) | スキップ（理由: 出力の整形を行う `js/core/hex-engine-bridge.js` の `postprocessWasmGeneralC` および `js/decompiler/**` への変更が必要であり、`js/decompiler/**` と出力整形には触らない制約に抵触するため） | ≥ 95% | SKIPPED |
| 3 | strip Swift メタデータメソッド名 | 未測定（macOS ランナー混雑；旧基準 0） | ≥ 80% | FAIL |
| 4 | strip static glibc libc 関数名 | 0.000 (0/1312), wrong 0 | ≥ 70%, wrong ≤ 1% | FAIL |
| 5 | strip static glibc 関数境界 | recall 0.799, precision 0.720 | ≥ 0.97 / ≥ 0.97 | FAIL |
| 6 | 呼び出し関係 (callgraph) | glibc-stripped: recall 0.949, prec 0.914; codefuse/zstd: 1.000/1.000 | ≥ 0.99 / ≥ 0.99 | FAIL |
| 7 | 大規模バイナリ開く (arrow / llvmlite / swift-fe) | arrow: `ARM64_SLICE_UNAVAILABLE`; llvmlite: `ARM64_SLICE_UNAVAILABLE`; swift-fe: 未測定(旧 `BudgetExceededError`) | 全開く, ≤ 120s, RSS ≤ 6GB | FAIL |
| 8 | 大規模バイナリ 200 関数デコンパイル | arrow/llvmlite 開けず | crash 0, timeout 0, p95 ≤ 2s | FAIL |
| 9 | 10MB `.so` (zstd) 回帰防止 | setup 2127ms, p50 18ms, p95 162ms, RSS 704MiB | setup ≤ 2600ms, p95 ≤ 413ms | PASS |
| 10 | 初期セクション選択 (`.so` / 実行ファイル) | `zstd.so`: `.init` (1/790 functions) | 最多関数の実行可能セクション (`.text`) | FAIL |
| 11 | UI ジャンプ / 検索 / リネーム / エラー | `zstd.so`: jump p95 1139ms, search 40ms, rename 41ms, errors 0 | jump p95 ≤ 500ms, search ≤ 200ms, err 0 | FAIL |
