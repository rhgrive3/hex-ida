# Hex の思想とコードのずれ（監査、2026-12-03）

Base: branch `ccr-e941caf3-t2yv1z`（main `6ab8cfd` を含む）
基準: `docs/HEX_MASTER_ARCHITECTURE.md` §2 の不変条件 1〜12、`docs/HEX_COMPLETION_GOAL.md` §1。
`docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md` で扱い済みの項目（IR の分裂、未配線の部品、shadow の定義、呼び出しの clobber、本番フラグ）は、ここでは繰り返さない。

## 1. ずれの一覧（重い順）

### A. デコンパイラが 2 つあり、思想の文書どうしも食い違っている
- 文書: `HEX_MASTER_ARCHITECTURE.md:34`（不変条件 12）は「WASM が主、JS フォールバックは記録つきで可」。`HEX_COMPLETION_GOAL.md:16`（§1.4）は「WASM が唯一の正規エンジン、JS フォールバック前提を持たない」。正しいのはどちらか、決まっていない。
- コード: `js/decompile.js:675-700` は、WASM が `null` を返すと（未対応、8192 語超、trap など）JS の完全なデコンパイラ `baseDecompile` に切り替える。記録は `recordFallback('decompile_result:js')` のカウンタだけ。WASM の結果には `wasmAccelerated: true` が付くが、JS の結果には「どのエンジンが出したか」を示すフィールドが無い。
- 影響: 同じ関数でも、大きさや対応状況によって別のエンジンが出力する。不変条件 1（One semantic truth）に反する。
- **決定（2026-12-03）: A。** ARM64 は WASM だけ。詳細は設計 v2 の P6-6。
- 直し方: 文書の方針を 1 つに決める（推奨: COMPLETION_GOAL 側。ARM64 は WASM だけ、失敗は理由コードつきの `partial` / `unsupported`）。結果に `engine` フィールドを必ず付ける。設計 v2 の P6-6 をこの決定に合わせる。

### B. WASM の後で、JS がテキストから型を推測している
- コード: `js/decompile.js:463-505`。WASM の出力テキストに正規表現を当て、`liftReexecutableLines`（`js/decompiler/ida-style.js:7845`）で書き換える。さらに `extractInferredParamStructs`（`js/decompiler/ida-pointers.js:2785`）で、テキストから引数の構造体レイアウトを推測する。その結果をバイナリ単位のレジストリに入れ、ほかの関数にも広げる（`mergeIntoStructRegistry`）。
- 規模: `js/decompiler/` は 64,194 行。最大は `ida-style.js` 7,861 行、`ida-structure.js` 6,592 行、`ida-pointers.js` 5,671 行。
- 影響: 型の事実が IR の外、テキストの上で決まる。不変条件 1・4 と、COMPLETION_GOAL §1.4（JS で重複実装しない）に反する。W2 の SSA 型推論ができても、この JS の推測が後から上書きする可能性がある。
- 直し方: 構造体の推測を W2 / W3（SSA 型推論と C AST）へ移す。IR v2 経路の出力（`emitter_id = 1`）には、JS のテキスト書き換えを当てない（設計 v2 の P6-2 を、`liftReexecutableLines` と `extractInferredParamStructs` にも広げる）。

### C. 失敗の理由を残さない `catch` が多い
- `js/` 全体で、空の `catch {}`（コメントだけのものを含む）が 1,014 個。解析に近い所だけでも、`js/decompiler` 96、`js/analysis` 90、`js/core` 51、`js/binary` 19。
- 例: `js/decompile.js:487,503` はコメントで「Fail-closed」と書くが、理由を何も記録しない。これは fail-closed ではなく、黙って捨てているだけ。
- 影響: COMPLETION_GOAL §1.1「無言のスキップ 0」、不変条件 2（unknown を明示）に反する。
- 直し方: 解析系ディレクトリから、`recordFallback(domain:reason)` などで理由を残す形に置き換える。`no-mutable-globals` と同じ方式で、空 `catch` の数が増えない仕組み（ラチェット）を入れる。

### D. 大きいファイルで、機能が黙って止まる
- `js/app.js:1412`: stripped ObjC メソッドの復元は、ファイルが 64 MiB 以下のときだけ動く。それより大きいと、理由を残さずに飛ばす（else 節が無い）。PROGRESS に載っている `swift-frontend`（170 MB）のような大きいバイナリでは、この機能が動かない。
- 影響: COMPLETION_GOAL §1.1「無言のスキップ 0」に反する。不変条件 5（ファイル全体を持つ前提にしない）にも反する。
- 直し方: 範囲読み出し（`js/bytesource/`）に切り替える。すぐ直せない場合は、飛ばしたことを理由コードつきで UI と記録に出す。

### E. デコンパイルを途中で止められない
- 呼び出し元は `js/ui/product-base.js`、`js/analysis/query/app-adapter.js` などの画面側のモジュール（`js/decompile.js` を import）。WASM の `hex_engine_decompile_arm64` は同期で呼ばれ、呼び出し中は止められない。中断の確認は、呼び出しが終わった後だけ（`js/decompile.js:447`）。
- `cpp/src/decompiler/passes/arm64_general_emit.cpp`（16,968 行、最大 8192 語）には作業予算が無い。
- 影響: 不変条件 10（キャンセルでき、予算で止まる）に反する。iPad Safari では、画面が固まる時間がそのまま出る。
- 直し方: デコンパイルを専用 Worker に移す（WASM のインスタンスは Worker ごとに持つ）。C++ 側には、W4 の `WorkBudget` を general にも渡す。

### F. JS デコンパイラの結果が、端末の速さで変わりうる
- `js/decompiler/passes/stack-return-recovery.js:898`、`stack-phi-recovery.js:762`、`passes/manager.js:3` が、`performance.now()` / `Date.now()` で残り時間を測り、変換を続けるかどうかを決めている。
- 影響: 遅い端末（iPad）と速い端末（CI）で出力が変わりうる。設計の G5（決定性）と、`docs/DECOMPILER_BUDGETS.md` の「決定的な作業予算」に反する。A の JS フォールバックが残る限り、本番にも影響する。
- 直し方: 時間ではなく、決定的な作業量（ステップ数）で止める。時間は、上限を超えたことを報告するための安全柵だけに使う。

### G. 上書きパッチの積み重ね
- `js/worker.js:5-6` は `worker-legacy.js`（3,536 行）を読み込み、その後 `worker-fixes.js`（1,194 行）で入口の関数を差し替える。ほかにも `worker-data-in-code-fix.js`、`worker-function-provenance-fix.js`、`legacy-stack-compat-repair.js` がある（未使用だった `worker-fixes-base.js` は削除済み）。`decompile-legacy.js`（4,556 行）と `pinpoint-legacy.js`（2,224 行）も本番から import される。
- 影響: どの関数が本当に動いているかを、コードを読んでも決めにくい。不変条件 1 の「出どころを調べられる」に反する。
- 直し方: 差し替えを本体に戻し、legacy を消す計画を作る。範囲が大きいので、別のフェーズにする。

## 2. 問題が見つからなかった所

- 不変条件 7（AI は事実を作れない）: `js/ai/` から名前・コメント・パッチを直接書き換える呼び出しは見つからなかった。変更は `CapabilityExecutor`（`js/ai/capabilities/executor.js`）を通る。
- 不変条件 4（UI が命令テキストを解析しない）: `js/ui/` で見つかったのは、`function-analysis-presentation.js:42-43` の `op === 'str' / 'ret'` の 2 か所だけ（表示のための分類）。
- 解析系のコードで `Math.random()` は 0 件。

## 3. 優先順位の提案

1. **A の方針決定** — 済み（A を採用）。
2. **B と E** を設計 v2 に組み込む。B は W3 / P6-2 で、E は W4 と並べて新しいステップにする。
3. **C と D** は、ラチェットを入れてから少しずつ直す。
4. **F** は A の結論しだい（JS フォールバックを消すなら、F は自然になくなる）。
5. **G** は別フェーズ。
