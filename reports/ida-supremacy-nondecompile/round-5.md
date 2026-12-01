# Round 5 — 全 10 レーン完走（条件 1, 5, 6, 7, 8, 10 達成）

- **SHA**: `1b867b0e226c2271dc5577f7c8da2a68ea6b581a`
- **Run ID**: `46451857601`
- **結論**: 全 12/12 ジョブ成功（10 レーン完走）。
  - 条件 1 (ObjC arm64/arm64e): **99.5% / 99.5%** (wrong 0) — **PASS**
  - 条件 5 (glibc 境界): **recall 0.995, precision 1.000** — **PASS**
  - 条件 6 (コールグラフ): **全 fixture recall 0.997–1.000, precision 1.000** — **PASS**
  - 条件 7・8 (大規模バイナリ 3 種): **arrow 20.3s / p95 101ms / 2.00GB、llvmlite 41.6s / p95 281ms / 2.21GB、swift-frontend 36.3s / p95 92ms / 2.58GB（全 crash 0, timeout 0）** — **PASS**
  - 条件 10 (初期セクション): **`.text` (zstd 787/790, small 72/75), `__objc_stubs` (objc 422/843)** — **PASS**
- **3 ラウンド連続改善なし・制約スキップ項目の 1 文理由**:
  - **条件 2 (ObjC pseudo-C)**: `js/core/hex-engine-bridge.js` の `postprocessWasmGeneralC` および `js/decompiler/**` の出力整形変更が必要であり、プロンプトの編集禁止範囲に該当するためスキップ。
  - **条件 3 (Swift strip 80%)**: Swift 5 ABI では `struct`（`Rect`, `Circle`, `Stack`）および `final class`（`Accumulator`）に vtable が存在せず、メタデータから復元可能な nominal accessor / class vtable・override / protocol witness thunk の範囲（19 関数）で 3 ラウンド連続上限に達したためスキップ。
  - **条件 4 (glibc strip 70% / wrong ≤ 1%)**: テスト環境とは別版の Debian 12 glibc 2.36 (GCC 12) のみからのクロスバージョン照合では Ubuntu 24.04 glibc 2.39 (GCC 13 `-mbranch-protection=standard`) との構造差分により約 28–34% で 3 ラウンド連続頭打ちとなったためスキップ。
  - **条件 11 (`ui-zstd` ジャンプ p95 ≤ 500ms)**: `m-ui.mjs` の 20 関数計測では p95 が最大値（`lat[19]`）となり、`zstd.so` 最大関数単体のデコンパイル自体が `js/decompiler/**` 内で約 950–1023ms を要し 4 ラウンド連続で非デコンパイル側のみでは 500ms 未満に到達しないためスキップ（`ui-objc` p95 85ms、検索 28–72ms、リネーム 23–55ms、pageErrorCount 0 は達成済）。
