# bainary-test 実機評価 是正 — 並列実装プロンプト一式

- 基点 commit: `5bf51fb`（`main` 相当）。行番号はこの commit 時点の目安。関数名・文字列で場所を特定すること。
- 対象: `bainary-test`（44.3 MB / Mach-O arm64）で見つかった 8 件の問題（A-1〜C-8）。
- 構成: L0（計測基盤）→ L1〜L6（並列実装）→ INT（統合）。

## レーン一覧と所有ファイル

| レーン | 担当問題 | 変更許可（所有） | 前提 |
|---|---|---|---|
| L0 計測基盤 | 全問題の定量計測 | `tools/validation/bainary-ux/**`, `tests/bainary-ux/**`, `.github/workflows/bainary-ux-probe.yml`, `reports/bainary-ux/**` | なし（最初に着手） |
| L1 ObjC I/O と命名 | A-1, C-8(後半: スタブ命名) | `js/objc-legacy.js`, `js/apple/objc-metadata.js`, `js/objc.js`, `js/objc-stub-recovery.js`, `tests/lane-l1/**` | L0（計測のみ） |
| L2 文字列走査と概要表示 | A-2, C-7(後半: 概要の矛盾) | `js/string-budget.js`, `js/app.js`, `js/analysis/query/product-surface.js`, `js/analysis/shared-app-artifacts.js`, `js/ui/product-hardened.js`, `js/ui/primitives.js`, `tests/lane-l2/**` | L0（計測のみ） |
| L3 クエリ整合と Xrefs | B-3 | `js/analysis/query/api.js`, `js/analysis/query/snapshot.js`, `js/ui/panels/navigation.js`, `tests/lane-l3/**` | L0（計測のみ） |
| L4 目的検索・呼び出しグラフ・意図分類 | B-4(分類), B-5 | `js/pinpoint-legacy.js`, `js/program.js`, `js/goals.js`, `js/goalc.js`, `js/ai/interaction/omnibox.js`, `tests/lane-l4/**` | L0（計測のみ） |
| L5 UI 表示 | B-4(実行), C-6(表示), C-7(根拠タブ), C-8(前半: 数値) | `js/ui/product-base.js`, `js/ui/product-evidence-hardened.js`, `js/ui/panels/file.js`, `js/ui/v6-workbench-bridge.js`, `js/ui/decompiler-provenance.js`, `js/i18n.js`, `css/**`, `tests/lane-l5/**` | 共通契約 C1/C2（L4 と並列可） |
| L6 逆コンパイラ降格 | C-6(根本原因) | `js/decompile.js`, `js/decompile-base.js`, `js/decompile-legacy.js`, `js/decompiler/**`, `js/ir*.js`, `js/dataflow-semantic.js`, `js/dataflow-ir.js`, `cpp/**`, `tests/lane-l6/**` | L0（計測のみ） |
| INT 統合 | 全レーン統合 | `package.json`, 生成物, 全ファイルの衝突解消 | L0〜L6 完了 |

- `package.json` と生成物（`wasm/hex_engine.wasm`, `js/core/hex-engine-wasm.js`, `userscript/hex.user.template.js`, `userscript/release-version.json`）は INT のみがコミットする（EP-003）。
- 表にないファイルは全レーンで変更禁止。必要なら最終報告の `CONTRACT REQUESTS` に書く。

## 共通契約（並列着手のため先に凍結）

- **C1 Omnibox 意図**（L4 が実装、L5 が利用）: `js/ai/interaction/omnibox.js` の `classifyOmnibox(input, ctx?)` は `{ kind, value, reason }` を返す。`kind` は `'address' | 'command' | 'symbol' | 'goal' | 'search' | 'string' | 'ai'`。`ctx` は省略可能で `{ lookupSymbol(name) => null | { addr, isFunction, isImport, inMainImage, ambiguous } }`。`reason` は短い英語の理由コード（例 `'hex-address'`, `'natural-language'`, `'identifier-exact'`）。既存の `kind` の意味は変えない。`'goal'` を新たに追加する。
- **C2 Pinpoint 根拠**（L4 が付与、L5 が表示）: Pinpoint の各結果候補は `evidence: { source: 'pinpoint', goalId, reasons: [{ code, label, weight, addr?, via? }] }` を持つ。`via` は `'direct' | 'caller-hop-<n>' | 'indirect-ref' | 'objc-msgsend' | 'vtable'`。結果から関数を開くとき、UI はルーター状態 `{ pinpointEvidence }` で渡す。
- **C3 呼び出し元 API**（L4）: 既存 `Program#callersOf` の意味（直接 `bl` のみ）は変えない。新規に `Program#callersOfAny(target, { kinds, limit })` を足す。各行は `{ addr, site, count, edgeKind }`。
- **C4 スナップショット再取得**（L3）: `api.js` に `withFreshSnapshot(api, getSnapshot, fn, { maxAttempts = 3, signal })` を export する。他の UI 画面への展開は INT が判断する。

---

## L0 計測基盤

```text
あなたは rhgrive3/hex-ida の「L0 計測基盤」レーンの実装エージェントです。

## 背景
大規模検証フィクスチャ bainary-test（44.3 MB / Mach-O arm64）を Playwright 上の Chromium で通常操作すると、次の問題が出ます。
A-1 ObjC メタデータ読み出しで addEventListener('abort') が 12 秒で 83,873 回。初回の関数検索が約 180 秒。
A-2 文字列走査が 60,000 件 / 4/15 リージョンで止まる。「続きを調べる」が進まない。
B-3 Strings の Xrefs が AnalysisSnapshotStaleError で空のまま終わる。
B-4 オムニボックスの Enter/Go がクエリで 3 通りに割れる。
B-5 目的検索（Pinpoint）がログ/UI 関数に偏る。callers 展開が 1 ホップ。間接呼び出しで途切れる。重複あり。
C-6 一部関数（ObjC メソッド等）が簡易版逆コンパイラに降格。typedef プリリュードが露出。
C-7 根拠タブが空。概要で「まだ分類できません」と「確認済み」が並ぶ。
C-8 関数数（153,492 / 194,906）とサイズ（44.3 MB / 26.7 MB）がラベルなしで混在。__text 先頭の ret スタブに不自然な ObjC 名。
後続の L1〜L6 はこれらを並列で直します。あなたの仕事は、全レーン共通の「定量計測ハーネス」を先に作ることです（EP-001, EP-006, EP-012）。

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md, docs/ENGINEERING_PROCESS_GUARDRAILS.md, docs/agent-prompts/bainary-test-remediation.md。
- 基点 commit 5bf51fb から作業ブランチ lane/l0-bainary-ux-probe を作る。
- 変更許可リスト外のファイルは編集しない（EP-002）。必要なら CONTRACT REQUESTS に書く。
- package.json と生成物（wasm/hex_engine.wasm, js/core/hex-engine-wasm.js, userscript/hex.user.template.js, userscript/release-version.json）はコミットしない（EP-003）。
- ハードコーディング絶対禁止: bainary-test 固有のアドレス、シンボル名、文字列、クラス名、関数数、リージョン数、ファイルサイズを、コード・閾値・サンプル選択・テスト期待値に入れない。サンプルは実行時にアプリ自身のデータから seed 付き疑似乱数で選ぶ。どの Mach-O でも動くこと。
- テストを弱めない、skip しない、閾値を緩めない。不明は partial / unknown / 理由コードで明示する。
- 広いスイートは静音で実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions の hex-suite-runner.yml / hex-lane-perf.yml を push 済みの exact SHA で dispatch し、run ID と結論を記録する。
- サブエージェントを使う場合は AGENTS.md「Subagent delegation」に従う（builtin サブエージェント禁止）。

## 変更許可リスト
- tools/validation/bainary-ux/**（新規）
- tests/bainary-ux/**（新規）
- .github/workflows/bainary-ux-probe.yml（新規）
- reports/bainary-ux/**（新規）
## 変更禁止
- 上記以外すべて。特に js/**, cpp/**, package.json。

## 実装要件
1. tools/validation/bainary-ux/probe.mjs を作る。
   - 使い方: node tools/validation/bainary-ux/probe.mjs --binary=<path> --seed=<int> --json-out=<path> [--only=<metric,...>] [--timeout-ms=<n>]
   - アプリは tests/ui/browser.mjs と同じ方法で 127.0.0.1 の一時 HTTP サーバから配信し、Playwright の chromium.launch() で開く（playwright install はしない）。
   - ファイルは UI のファイル入力（setInputFiles）で読み込む。内部 API の直接呼び出しで操作を代用しない（「通常操作」の計測であること）。
   - 計測フックは page.addInitScript で入れる。AbortSignal.prototype.addEventListener / EventTarget.prototype.addEventListener をラップし、type==='abort' の登録数・同時滞留数の最大値・呼び出し元スタック上位 5 バケットを数える。Worker 内も計測できるなら同様に数える（できない場合は理由を JSON に書く）。
2. 出力 JSON（スキーマ版 bainary-ux-probe/v1）に次の指標を入れる。各指標に status: 'measured' | 'unavailable' と理由を持たせる。
   - io.abortListenerAdds12s, io.abortListenerAddsTotal, io.abortListenerPeakLive, io.topStacks
   - io.readAtCalls（観測できれば）
   - objc.readyMs: 読み込み開始から Explorer → Functions で「-[」検索が 1 件以上返るまでの時間（上限 --timeout-ms）
   - search.firstFunctionsQueryMs: objc.ready 後の最初の関数検索の応答時間
   - strings.initial: { count, scannedRegions, totalRegions, completeness }
   - strings.continue: 「続きを調べる」を最大 K 回（既定 20）押したときの各回の { count, scannedRegions, totalRegions }、単調増加かどうか、重複アドレス数
   - xrefs: 自動解析が進行中のうちに、Strings 一覧から seed で選んだ N 件（既定 20）の Xrefs を開き、AnalysisSnapshotStaleError の発生数（console/pageerror 監視）、空のまま状態表示もない結果シートの数、件数
   - omnibox: 実行時に作るクエリ集合（16 進アドレス、主イメージ内の関数名、import シンボル名、goals.js のプリセット目的ラベル（日本語・英語）、自由文の日本語/英語）ごとに Enter 後の遷移先ルートと種別
   - pinpoint: goals.js のプリセット目的を seed で M 個（既定 3）実行し、上位 10 件の関数アドレス重複数、カテゴリ一覧の重複数、store/RMW 根拠を持つ候補の数、via 種別の分布
   - evidence: Pinpoint 結果から開いた関数 10 件のうち、根拠タブが空でない数
   - overview: 役割分類が UNKNOWN と「確認済み/Confirmed」が同じ画面で同時に出る件数
   - counts: 全画面で表示される関数数とサイズの {画面, ラベル, 値} 一覧と、同じラベルで値が違う組の数
   - decompiler: seed で選んだ 200 関数（そのうち ObjC メソッドを可能な限り 50 件以上）の降格（簡易版逆コンパイラ）率と降格理由の分布、プリリュードが初期表示で見えている関数数
   - objcSharedImp: 同じ IMP を共有する ObjC メソッド名が 2 個以上ある関数の数と、UI がそれを別名（共有実装）として示しているかどうか
   - env: commit SHA、git tree clean か、Chromium 版、Node 版、バイナリの sha256、seed、計測時間（EP-005 の証拠条件）
3. DOM の取得はスコープを絞った厳密セレクタかアクセシブル名で行う（EP-023）。必要な data-testid が無い場合は UI を直さず、CONTRACT REQUESTS に「ファイル・要素・提案 testid」を書く。
4. tools/validation/bainary-ux/compare.mjs: 2 つの JSON を比べ、各レーンの合否しきい値（下記）で PASS/FAIL を出す。しきい値はこのファイル 1 か所で定義する。
   しきい値（レーン DoD と同じ値）:
   - io.abortListenerAdds12s ≤ 500、io.abortListenerPeakLive ≤ 64
   - objc.readyMs ≤ 30000（CI ランナー基準）、search.firstFunctionsQueryMs ≤ 5000
   - strings.continue: 単調増加、最終 scannedRegions == totalRegions、最終 count > 60000（初回が 60000 で切れていた場合）、重複 0
   - xrefs: stale エラー 0、空シート 0
   - omnibox: 期待ルート表（下の L4/L5 契約）と完全一致
   - pinpoint: 上位 10 件の重複 0、カテゴリ重複 0
   - evidence: 10/10
   - overview: 矛盾 0
   - counts: 同ラベル異値 0、ラベルなし値 0
   - decompiler: ObjC メソッド降格率 ≤ 5%、プリリュード初期表示 0
   - objcSharedImp: 共有実装を単一名で表示する件数 0
5. .github/workflows/bainary-ux-probe.yml: workflow_dispatch（入力: ref=exact SHA, seed, only）。fixtures-bainary-test リリースから取得（gh release download fixtures-bainary-test --repo ${{ github.repository }} -D /tmp/bainary-test --clobber）。チェックアウトした SHA と入力 SHA が一致しなければ失敗。成果物は一時パスに書いてスキーマ検証後に upload（EP-015）。並列ジョブは指標グループ単位で最大 4（EP-014）。
6. tests/bainary-ux/probe-contract.test.mjs: 合成の小さな Mach-O（既存の tests 内のビルダーかフィクスチャを流用）でプローブを短時間モードで走らせ、スキーマ検証、seed 決定性（同 seed で同じサンプル）、compare.mjs のしきい値判定（PASS/FAIL 両方の合成 JSON）を確認する。ハードコードされたサンプル名がないことを grep で確認するテストも入れる。
7. 基準値: 5bf51fb で bainary-test を計測し reports/bainary-ux/baseline-5bf51fb.json に保存する（env を含む）。

## 完了条件（Definition of Done）
- node --test tests/bainary-ux/probe-contract.test.mjs が通る。
- node scripts/run-quiet-command.mjs --label lint -- npm run lint が通る。
- node scripts/run-quiet-command.mjs --label ui -- npm run ui:test が通る。
- 基準値 JSON が存在し、A-1 の 83,873 回級、A-2 の 60,000 件打ち切り、B-3 の stale エラーを再現している（再現しない指標は理由を書く。数値を作らない）。
- bainary-ux-probe.yml を push 済み SHA で 1 回 dispatch し、run ID・結論・成果物名を報告に書く。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS / METRICS（基準値の要約）/ CONTRACT REQUESTS
```

---

## L1 ObjC I/O と命名

```text
あなたは rhgrive3/hex-ida の「L1 ObjC I/O と命名」レーンの実装エージェントです。

## 背景（確定済みの事実）
- bainary-test（44.3 MB / Mach-O arm64）を読み込むと、12 秒で addEventListener('abort') が 83,873 回（同時滞留 20,715）。99.1% が js/app.js の read()（3572-3586 付近、ObjC メタデータ用の backend.readAt ラッパ） ← js/objc-legacy.js の pagedReader 内 direct()（263 付近） ← get()（317 付近）。
- 原因: pagedReader は 64KB 境界に切り下げて read(page, 65536) を読む。セクション/リージョン境界で null や短い配列が返ると、その値が pages キャッシュに残る。以後、そのページ内の読み出しは毎回 buf が足りず direct() に落ち、Worker IPC（backend.readAt）を連打する。結果、ObjC シンボルの反映が遅れ、Explorer → Functions 検索が 0 件、初回クエリは約 180 秒。
- 別件（C-8 後半）: __text 先頭の ret 1 命令スタブに、引数がありそうな型なのに「:」のない ObjC メソッド名が付く。原因は未確定。有力な仮説: (a) リンカの同一コード畳み込みで多数の空メソッドが 1 つの ret スタブに IMP を共有し、1 つの名前が任意に選ばれている。(b) 相対メソッドリストの selector 解決（direct selector フラグ vs selref 間接参照）の誤り。(c) IMP の相対オフセット基点の誤り。

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md, docs/ENGINEERING_PROCESS_GUARDRAILS.md, docs/agent-prompts/bainary-test-remediation.md。
- 基点 commit 5bf51fb から作業ブランチ lane/l1-objc-io を作る。行番号は目安。関数名で探す。
- 変更許可リスト外のファイルは編集しない（EP-002）。必要なら CONTRACT REQUESTS に書く。
- package.json と生成物はコミットしない（EP-003）。テストは tests/lane-l1/ に置き、node --test で直接実行する。
- ハードコーディング絶対禁止: bainary-test 固有のアドレス、シンボル名、クラス名、セレクタ、ページ番号、リージョン境界、件数を、コード・閾値・テスト期待値に入れない。Mach-O / ObjC ランタイム仕様の定数（フラグビット等）は可。
- 原因を合成フィクスチャで再現 → 旧コードで fail を確認 → 修正 → pass、の順（EP-008, EP-031）。
- 不明は partial / unknown / 理由コードで明示。名前の捏造禁止。
- 静音実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions の hex-suite-runner.yml / hex-lane-perf.yml を exact SHA で dispatch し、run ID と結論を記録。
- bainary-test 取得: gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test --clobber
- 実機計測: node tools/validation/bainary-ux/probe.mjs --binary=/tmp/bainary-test/bainary-test --seed=1 --only=io,objc,search,objcSharedImp --json-out=<path>（L0 成果物。L0 未完了なら L0 ブランチを一時的に取り込んで計測だけ行い、L0 のファイルはコミットしない）。

## 変更許可リスト
- js/objc-legacy.js
- js/apple/objc-metadata.js
- js/objc.js
- js/objc-stub-recovery.js
- tests/lane-l1/**（新規）
## 変更禁止
- js/app.js（L2 所有。read() ラッパは変えずに直すこと。どうしても必要なら CONTRACT REQUESTS に差分案を書く）
- それ以外すべて

## 実装要件
1. pagedReader の根本修正（js/objc-legacy.js）。
   - 短い/空のページ読み出しを「そのページの有効長」として記録する。キャッシュには { bytes, validLength, terminal } のような形で、境界で切れた事実を保持する。null を「未読」と区別する（負キャッシュ）。
   - 有効長を超える読み出しは、次のリージョン先頭から始まる別ページとして読む（direct の 1 バイト単位の連打をしない）。短い読み出しの続きは「残り長」ではなく「次の境界からのページ単位」で読む。
   - 同じページへの同時要求は 1 本の in-flight Promise に合流させる（single-flight）。
   - 既存の maxPages / pageBytes / signal / soft の意味と予算（issue-5681 の strict 予算テスト）を壊さない。LRU は単純 FIFO 削除で良いが、負キャッシュも上限に数える。
   - 読み出し不能範囲（どのリージョンにも入らない）は 1 回で判定し、再試行しない。
2. 正しさの証明: tests/lane-l1/paged-reader-equivalence.test.mjs
   - 合成のリージョン地図（乱数でリージョン数・境界・穴・端の位置を生成、seed 固定で 50 通り以上）上で、10,000 回のランダム読み出しについて「pagedReader 経由」と「素朴な完全読み出し」のバイト列が完全一致すること。
   - read 呼び出し回数 ≤（触れた異なるページ数 + リージョン境界数）×1.1 + 16。
   - 旧実装ではこの回数上限で fail することを確認してからコミットする。
3. スタブ命名の検証と修正（js/apple/objc-metadata.js, js/objc-legacy.js）。
   - まず原因を確定する。合成フィクスチャで (a)(b)(c) を個別に再現するテストを書き、bainary-test では該当関数の IMP を共有するメソッド数、相対メソッドリストのフラグ、selector 解決経路を JSON で記録する（記録は報告用。テストの期待値には使わない）。
   - 共有 IMP: 1 つの IMP に 2 個以上の異なる「クラス+セレクタ」が対応するときは、どれか 1 つを関数名にしない。中立名（既存の sub_ 命名規則）＋別名一覧（aliases, sharedImplementation: true）を出す。
   - 整合チェック: セレクタ中の「:」の数と型エンコードの引数数（self, _cmd を除く）が合わない記録は nameConfidence を下げ、理由コード（例 'selector-type-arity-mismatch'）を付け、単独の関数名には使わない。
   - 相対メソッドリスト: selector が direct か selref 経由かのフラグ処理と、name/types/imp 各フィールドの相対オフセット基点がランタイム仕様どおりか確認し、誤りがあれば直す。
4. 下流への影響: 関数名の表示側（UI）は変えない。既存のデータ形を壊さないこと（追加フィールドのみ）。

## 完了条件（Definition of Done）
- 新規テスト: node --test tests/lane-l1/ がすべて通る。
- 既存: node scripts/run-quiet-command.mjs --label metadata -- npm run metadata:test、node tests/issue-5681-objc-pagedreader-budget-strict.mjs、node tests/issue-5649-objc-imp-receiver-canonicalization.mjs が通る。
- node scripts/run-quiet-command.mjs --label lint -- npm run lint、node scripts/run-quiet-command.mjs --label ui -- npm run ui:test が通る。
- 実機（bainary-test, Chromium, Playwright）で:
  - io.abortListenerAdds12s ≤ 500（基準 83,873）、io.abortListenerPeakLive ≤ 64（基準 20,715）
  - objc.readyMs ≤ 30,000（CI ランナー）、search.firstFunctionsQueryMs ≤ 5,000（基準 約 180,000）
  - ObjC メソッド総数が基準以上（取りこぼしなし。減った場合は 1 件ずつ理由を示す）
  - objcSharedImp: 共有 IMP を単一 ObjC 名で表示する件数 0
- rhgrive3/actions で hex-suite-runner.yml を exact SHA で実行し、run ID と結論を記録する。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS（スタブ命名の確定原因を 1 文で）/ METRICS（before→after）/ CONTRACT REQUESTS
```

---

## L2 文字列走査と概要表示

```text
あなたは rhgrive3/hex-ida の「L2 文字列走査と概要表示」レーンの実装エージェントです。

## 背景（確定済みの事実）
- A-2: js/string-budget.js の STRING_SCAN_BUDGET が resultLimit: 60_000、estimatedHeapBytes: 32MB の固定上限。bainary-test では 4/15 リージョン・ちょうど 60,000 件で走査が止まり、後半リージョンの文字列が検索に出ない。
- 「続きを調べる」（js/ui/product-hardened.js 115-140 付近の loadCanonicalStrings と 691-698 付近の部分結果表示、js/ui/primitives.js の続行ボタン）を押しても上限・オフセットが更新されず、同じ結果が出るだけ。
- 予算を使う箇所: js/app.js（1619 付近）、js/analysis/query/product-surface.js（148 付近）、js/analysis/shared-app-artifacts.js（364 付近）。
- C-7 後半: 概要画面（js/ui/product-hardened.js 198, 242 付近）で役割分類「まだ分類できません（UNKNOWN）」と解析状態「確認済み（Confirmed）」が並び、利用者には矛盾に見える。

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md, docs/ENGINEERING_PROCESS_GUARDRAILS.md, docs/agent-prompts/bainary-test-remediation.md。
- 基点 commit 5bf51fb から作業ブランチ lane/l2-strings を作る。行番号は目安。
- 変更許可リスト外のファイルは編集しない（EP-002）。必要なら CONTRACT REQUESTS に書く。
- package.json と生成物はコミットしない（EP-003）。テストは tests/lane-l2/ に置く。
- ハードコーディング絶対禁止: bainary-test 固有のリージョン数、件数、文字列、アドレスを、コード・閾値・テスト期待値に入れない。上限値は「バイナリサイズに依存しない一定の 1 バッチ予算」として設計し、特定ファイルで 60,000 を超えるように調整しない。
- 予算は安全のために残す。上限を消したり単に大きくしたりして解決しない。「1 回分の予算」と「続きから再開できるカーソル」に分ける（EP-028: 進捗を罰する予算にしない）。
- 不明は partial / unknown で明示。未走査リージョンを「無い」と扱わない（既存の表示ルールを維持）。
- 静音実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions の hex-suite-runner.yml を exact SHA で dispatch し、run ID と結論を記録。
- bainary-test 取得: gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test --clobber
- 実機計測: node tools/validation/bainary-ux/probe.mjs --binary=/tmp/bainary-test/bainary-test --seed=1 --only=strings,overview --json-out=<path>

## 変更許可リスト
- js/string-budget.js
- js/app.js（文字列走査に関わる部分のみ。ObjC 読み出し read() ラッパ 3560-3600 付近は変えない）
- js/analysis/query/product-surface.js
- js/analysis/shared-app-artifacts.js
- js/ui/product-hardened.js
- js/ui/primitives.js（続行ボタンの部品のみ）
- tests/lane-l2/**（新規）
## 変更禁止
- js/objc-legacy.js（L1）, js/analysis/query/api.js（L3）, js/ui/product-base.js（L5）, その他すべて

## 実装要件
1. 再開可能な文字列走査。
   - 走査状態を { regionIndex, regionOffset, emitted } の再開カーソルとして持つ。1 バッチの予算（件数・推定ヒープ・入力バイト）を使い切ったら、カーソルと truncationReason を返して止まる。
   - 「続きを調べる」は同じカーソルから次のバッチを走らせ、結果を追記する。scannedRegions または regionOffset が必ず前進する（前進しないなら明示エラー）。
   - 合計の保持件数が増えてもメモリが線形に膨らみすぎないよう、結果はコンパクト形式（アドレス・長さ・エンコード種別・リージョン番号。本文は必要時にバイトソースから取り出す、または短い本文のみ保持）で持つ。推定ヒープの計算をこの形式に合わせる。
   - 同じアドレスの文字列を重複して出さない（バッチ境界・リージョン境界をまたぐ文字列も 1 回だけ）。
   - 検索クエリでの絞り込みは「走査済み範囲」に対して行い、未走査がある間は部分結果と明示する（既存ルール）。
   - キャンセル（AbortSignal）でバッチを途中で止めたとき、カーソルは最後に確定した位置に戻る。
   - 3 か所（app.js / product-surface.js / shared-app-artifacts.js）の予算利用を 1 つの再開可能 API に寄せる。2 つ目の走査エンジンを作らない（原則 1）。
2. UI（js/ui/product-hardened.js, js/ui/primitives.js）。
   - 「続きを調べる」でカーソルを渡し、新しいページを追記し、「x/y 領域を検索済み・n 件」を更新する。全リージョン完了でボタンを消し、complete と表示する。
   - 押下中は二重押下を防ぐ。失敗時は理由を表示し、ボタンを再度有効にする。
3. 概要の矛盾（C-7 後半）。
   - 「解析状態」と「役割分類」を別の名詞で表示する。「確認済み」は単独で出さず、何が確認済みか（例: 「解析: 完了」「役割分類: 未分類」）を必ず付ける。
   - 役割分類が UNKNOWN のときは、分類できない理由（根拠不足など、既存の理由コード）を短く添える。状態の値自体を変えて矛盾を隠さない。

## 完了条件（Definition of Done）
- 新規テスト（tests/lane-l2/）:
  - 合成バイトソースで、1 バッチ上限より多い文字列を持つ入力を、続行を繰り返して全件・重複 0・順序決定的に取り出せる。旧実装で fail する。
  - リージョン境界・バッチ境界をまたぐ文字列が 1 回だけ出る。
  - キャンセル後の再開で欠落・重複が無い。
  - 概要表示: UNKNOWN 分類と完了状態が同時のとき、両方に名詞ラベルが付く。
- 既存: node tests/issue-5381-5376-string-scan-truncation-utf8.mjs、node --test tests/issue-5900-findstrings-cancellation.test.mjs、node --test tests/ui/issue-4885-strings-pagination.test.mjs、node --test tests/ui/issue-5079-product-strings-pagination.test.mjs が通る。
- node scripts/run-quiet-command.mjs --label lint -- npm run lint、node scripts/run-quiet-command.mjs --label ui -- npm run ui:test が通る。
- 実機（bainary-test）で:
  - strings.continue が単調増加。最終的に scannedRegions == totalRegions。最終件数 > 60,000。重複 0。
  - JS ヒープのピークが基準ピークの 1.5 倍以下（L0 の基準 JSON と比較。測れない場合は理由を書く）。
  - overview の矛盾 0。
- rhgrive3/actions で hex-suite-runner.yml を exact SHA で実行し、run ID と結論を記録。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS / METRICS（before→after）/ CONTRACT REQUESTS
```

---

## L3 クエリ整合と Xrefs

```text
あなたは rhgrive3/hex-ida の「L3 クエリ整合と Xrefs」レーンの実装エージェントです。

## 背景（確定済みの事実）
- Explorer → Strings の Xrefs ボタンが、空のシートのまま終わる。
- 実測エラー: AnalysisSnapshotStaleError: Snapshot became stale during query at #wrapResult (js/analysis/query/api.js:346) <- xrefs (api.js:416) <- loadNext (js/ui/panels/navigation.js:671)
- 原因: 数秒かかる Xrefs 検索の間に、裏の自動解析が analysisEpoch を進める。#wrapResult は計算済みの結果を捨てて例外を投げる。navigation.js の showXrefs（665-757 付近）は catch 節（739-747 付近）で再試行せず status.textContent = '' として、空のシートだけ残す。

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md, docs/ENGINEERING_PROCESS_GUARDRAILS.md, docs/agent-prompts/bainary-test-remediation.md。
- 基点 commit 5bf51fb から作業ブランチ lane/l3-xrefs を作る。行番号は目安。
- 変更許可リスト外のファイルは編集しない（EP-002）。
- package.json と生成物はコミットしない（EP-003）。テストは tests/lane-l3/ に置く。
- ハードコーディング絶対禁止: bainary-test 固有のアドレス、文字列、件数、epoch 値をコード・テスト期待値に入れない。
- スナップショットの整合チェックを弱めない。古い epoch の結果を新しい epoch の結果として見せない。異なる epoch の行を 1 つの一覧に混ぜない（原則 1, EP-019）。
- 不明は partial / unknown で明示。空の画面で黙って終わらない。
- 静音実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions の hex-suite-runner.yml を exact SHA で dispatch し、run ID と結論を記録。
- bainary-test 取得: gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test --clobber
- 実機計測: node tools/validation/bainary-ux/probe.mjs --binary=/tmp/bainary-test/bainary-test --seed=1 --only=xrefs --json-out=<path>

## 変更許可リスト
- js/analysis/query/api.js
- js/analysis/query/snapshot.js（AnalysisSnapshotStaleError の定義。型付きエラーの追加のみ）
- js/ui/panels/navigation.js
- tests/lane-l3/**（新規）
## 変更禁止
- js/ui/product-base.js（L5）, js/ui/product-hardened.js（L2）, その他すべて

## 実装要件
1. 共通契約 C4: api.js に withFreshSnapshot(api, getSnapshot, fn, { maxAttempts = 3, signal }) を export する。
   - fn(snapshot) が AnalysisSnapshotStaleError を投げたら、getSnapshot() で最新スナップショットを取り直し、上限回数まで再実行する。再試行の間隔は短い指数バックオフ（例 100ms → 300ms → 900ms）。signal で即中断。
   - 上限に達したら、型付きのエラー（理由コード 'snapshot-churn'、試行回数、最後の epoch）を返す。結果は捏造しない。
2. 根本の負担を下げる（任意だが推奨。分析してから決める）: Xrefs の答えが依存するデータ（参照インデックス）の世代が変わっていない epoch 更新では、結果が同一であることを証明できる場合のみ有効とする仕組みを検討する。adapter が「クエリ種別ごとの依存世代」を返せるなら、#wrapResult の比較を「スナップショット全体」から「依存世代」へ細かくできる。証明できない場合は今の厳密比較を残す。採用・不採用と理由を報告に書く。
3. navigation.js の showXrefs:
   - loadNext を withFreshSnapshot で包む。スナップショットを取り直したときは、既に表示した行をクリアして offset 0 から読み直す（epoch 混在の禁止）。
   - 最終的に失敗したら、空のまま終わらず「解析が進行中のため、参照の一覧を確定できませんでした」と再試行ボタンを出す（日本語/英語。既存の text(ja, en) を使う）。
   - 0 件で完全な結果なら「参照は見つかりませんでした（完全）」を出す。部分結果なら partial と明示。
4. 同じ問題を持つ他の UI 呼び出し（callers/callees/functions 等）は変更許可外なら直さず、ファイルと関数名の一覧を CONTRACT REQUESTS に書く（INT が展開する）。

## 完了条件（Definition of Done）
- 新規テスト（tests/lane-l3/）:
  - 偽 adapter で「クエリ中に epoch が 1〜2 回進む」場合に、withFreshSnapshot が最新 epoch の結果を返す。旧コードでは例外で空になることを確認。
  - epoch が上限回数を超えて進み続ける場合、'snapshot-churn' の型付きエラーになり、UI が再試行ボタン付きの状態表示を出す（空シート 0）。
  - 取り直し時に異なる epoch の行が混在しない。
  - signal 中断で即終了し、余分なクエリを出さない。
- 既存: node --test tests/ui/issue-4887-xrefs-pagination.test.mjs、node tests/ui/explorer-query-regressions.mjs、node tests/query-causal-program-unavailable-3678.test.mjs が通る。
- node scripts/run-quiet-command.mjs --label lint -- npm run lint、node scripts/run-quiet-command.mjs --label ui -- npm run ui:test が通る。
- 実機（bainary-test, 自動解析の進行中）で: Xrefs 20 回中 AnalysisSnapshotStaleError の表面化 0、空シート 0。
- rhgrive3/actions で hex-suite-runner.yml を exact SHA で実行し、run ID と結論を記録。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS（依存世代方式の採否）/ METRICS（before→after）/ CONTRACT REQUESTS
```

---

## L4 目的検索・呼び出しグラフ・意図分類

```text
あなたは rhgrive3/hex-ida の「L4 目的検索・呼び出しグラフ・意図分類」レーンの実装エージェントです。

## 背景（確定済みの事実）
- B-5 目的検索（Pinpoint, js/pinpoint-legacy.js 1295-1360 付近）:
  - 文字列を直接参照するログ関数・UI 描画関数が上位を占める。実際にメモリへ書く（store / 読み-変更-書き込み = RMW）数ホップ先の関数に届かない。callersOf の展開が 1 ホップ・seed あたり 2 件・合計 6 件の制限。
  - js/program.js の callersOf（452-468 付近）は直接呼び出し（bl）だけを見る。間接呼び出し（blr / vtable / 関数ポインタ / objc_msgSend）を挟むと「呼び出し元なし」で追跡が切れる。
  - カテゴリ一覧と結果に重複がある。同じ関数に結果が集中する。
- B-4 オムニボックス: js/ai/interaction/omnibox.js の classifyOmnibox と matchGoalForQuery、js/goals.js の parseGoal、js/goalc.js の compileGoal の組み合わせで、クエリにより挙動が 3 通りに割れる（目的検索 / 標準ライブラリや無関係シンボルへの即ジャンプ / 日本語が関数名リテラル検索に落ちて 0 件）。実行（遷移）は L5 が js/ui/product-base.js で行う。あなたは「分類」を直す。

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md, docs/ENGINEERING_PROCESS_GUARDRAILS.md, docs/agent-prompts/bainary-test-remediation.md（特に共通契約 C1, C2, C3）。
- 基点 commit 5bf51fb から作業ブランチ lane/l4-pinpoint を作る。行番号は目安。
- 変更許可リスト外のファイルは編集しない（EP-002）。
- package.json と生成物はコミットしない（EP-003）。テストは tests/lane-l4/ に置く。
- ハードコーディング絶対禁止: bainary-test 固有の関数名、文字列、クラス名、アドレス、目的語を、スコア・除外リスト・テスト期待値に入れない。ログ/UI 関数の判定は「プラットフォーム公開 API（libSystem / Foundation / UIKit / os_log / objc ランタイムの import 名）への呼び出し形」と「構造（store の有無、引数の流れ）」で行う。対象バイナリ内の名前リストは作らない。
- Pinpoint スコアを確率として扱わない（HEX_COMPLETION_GOAL 5）。根拠のない候補を作らない。間接エッジは根拠の種類を明示し、直接エッジより弱く扱う。
- 予算（ノード数・ホップ数・時間）は必ず残し、超えたら partial と理由を返す。
- 静音実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions の hex-suite-runner.yml / hex-lane-quality.yml を exact SHA で dispatch し、run ID と結論を記録。
- bainary-test 取得: gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test --clobber
- 実機計測: node tools/validation/bainary-ux/probe.mjs --binary=/tmp/bainary-test/bainary-test --seed=1 --only=pinpoint,omnibox --json-out=<path>

## 変更許可リスト
- js/pinpoint-legacy.js
- js/program.js
- js/goals.js
- js/goalc.js
- js/ai/interaction/omnibox.js
- tests/lane-l4/**（新規）
## 変更禁止
- js/ui/**（L5 ほか）, js/objc-legacy.js と js/apple/**（L1。ObjC モデルは読むだけ）, その他すべて

## 実装要件
1. 共通契約 C3: Program#callersOfAny(target, { kinds = ['direct'], limit }) を追加する。既存 callersOf の意味は変えない。
   - 'direct': 既存の bl エッジ。
   - 'indirect-ref': 関数開始アドレスを値として作る参照（adrp+add / ldr リテラル / データ中のポインタ）を持つ関数を「呼び出し元候補」とする。既存の参照インデックス（refs）を使う。無ければ partial。
   - 'objc-msgsend': ObjC モデルの セレクタ → IMP 対応を使い、同じセレクタ参照（selref）を読んで objc_msgSend 系を呼ぶ関数を候補にする。セレクタが複数 IMP に対応するときは全てに分配し、重みを下げる。
   - 'vtable': 既存の C++ RTTI / vtable 復元結果がある場合のみ。スロットを読む間接呼び出し元を候補にする。
   - 各行に edgeKind を付ける。重複は関数単位でまとめる。
2. Pinpoint の呼び出し元展開:
   - 1 ホップ固定をやめ、幅優先で最大 3 ホップ（設定可能）。予算は seed ごとのノード数と全体ノード数で決める（例: seed あたり 64、全体 512。定数は 1 か所で定義）。
   - 直接エッジを優先し、間接エッジは重みを下げて使う。via（共通契約 C2）を候補に記録する。
   - store / RMW の根拠を持つ関数を、文字列を参照するだけの関数より上に置ける採点にする。ログ/UI 出力だけを行う関数（外部の出力系 API を呼ぶだけで、対象データへの store が無い）は「汎用シンク」として減点する。判定は構造と公開 API 名で行う。
   - 共通契約 C2: すべての結果候補に evidence: { source: 'pinpoint', goalId, reasons: [...] } を付ける。reasons は採点に実際に使った項目だけ。
3. 重複と集中:
   - 結果を関数アドレスで一意化する（同じ関数の複数理由は reasons にまとめる）。
   - カテゴリ一覧（goals.js のプリセット/カテゴリ）を id で一意化する。表示ラベルが同じ別 id がある場合も一意化方針を決めて実装する。
   - 1 つの関数が複数目的・複数 seed から集中するときは、多様性の上限（同じ呼び出し元連鎖からの候補数上限）を設ける。
4. 共通契約 C1: classifyOmnibox(input, ctx?) を次の決定的な優先順位にする。
   1) '>' で始まる → 'command'
   2) 16 進アドレス・既知のアドレス書式 → 'address'
   3) 引用符付きの文字列 → 'string'
   4) 識別子らしい語（isIdentifierLikeQuery）で、ctx.lookupSymbol が「主イメージ内で定義された一意の関数」を返す → 'symbol'
   5) 識別子らしい語だが、import のみ・曖昧・主イメージ外 → 'search'（即ジャンプしない）
   6) 日本語を含む、または空白を含む自然文で、matchGoalForQuery / compileGoal が目的を返す → 'goal'
   7) 自然文だが目的にならない → 'goal'（自由目的。関数名リテラル検索へ落とさない）
   8) それ以外 → 'search'
   - reason を必ず返す。ctx が無い場合は 4/5 を 'search' として扱う。
   - goals.js の日本語語彙（expandTerms / parseGoal）で、ひらがな・カタカナ・漢字の表記ゆれと全角/半角を正規化する。新しい語を足すときは一般語のみ。
5. 期待ルート表（L5 が実行で使う。テストで固定する）:
   | 入力の種類 | kind |
   | 0x から始まる 16 進 | address |
   | 主イメージ内の一意な関数名 | symbol |
   | import のみのシンボル名 | search |
   | 曖昧な名前 | search |
   | 目的プリセットの日本語ラベル | goal |
   | 目的プリセットの英語ラベル | goal |
   | 日本語の自由文 | goal |
   | 英語の自由文（空白あり） | goal |
   | '>' コマンド | command |

## 完了条件（Definition of Done）
- 新規テスト（tests/lane-l4/）: 合成 Program（直接・関数ポインタ・msgSend・vtable の各エッジを持つ小さな呼び出しグラフ）で、
  - store を持つ関数が 3 ホップ先・間接エッジ越しでも上位 5 件に入る。旧コードでは入らない。
  - 結果の関数アドレス重複 0、カテゴリ重複 0、各候補に evidence.reasons がある。
  - 予算超過で partial と理由が返る。
  - classifyOmnibox が上の期待ルート表と完全一致（日本語・英語・全角/半角の揺れを含む 30 例以上）。
- 既存: node --test tests/pinpoint-partial-query-recall.test.mjs tests/pinpoint-generic-ranking-hygiene.test.mjs、node tests/pinpoint-false-likely-confidence.mjs、node tests/issue-4637-parse-goal-avoid-preset.mjs、node tests/ui/issue-2601-pinpoint-architecture-query.mjs、node tests/issue-4439-findpaths-frontier.mjs が通る。
- node scripts/run-quiet-command.mjs --label lint -- npm run lint、node scripts/run-quiet-command.mjs --label ui -- npm run ui:test が通る。
- 実機（bainary-test）で: pinpoint の上位 10 件の重複 0、カテゴリ重複 0、via 分布に caller-hop-2 以上または間接エッジが現れる（グラフに存在する場合）。結果は報告に記録（特定関数名を期待値にしない）。
- rhgrive3/actions で hex-lane-quality.yml を exact SHA で実行し、run ID と結論を記録。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS / METRICS（before→after）/ CONTRACT REQUESTS
```

---

## L5 UI 表示

```text
あなたは rhgrive3/hex-ida の「L5 UI 表示」レーンの実装エージェントです。

## 背景（確定済みの事実）
- B-4: js/ui/product-base.js のオムニボックス（5486-5534 の候補表示、5570-5640 付近の Enter 処理）が、クエリにより 3 通りに割れる。resolveUniqueExactSymbol（5145 付近）で標準ライブラリや無関係シンボルへ即ジャンプする。日本語は関数名リテラル検索に落ちて 0 件。分類は L4 が js/ai/interaction/omnibox.js の classifyOmnibox で直す（共通契約 C1）。あなたは実行側を直す。
- C-6 表示: 疑似 C の先頭に再コンパイル用の長い typedef プリリュードがそのまま見える（product-base.js 3227, 3318, 3359 付近に既存の fold 機構と preludeLength がある）。降格時のラベル（product-base.js 4808-4843 付近）が分かりにくい。降格そのものの原因は L6 が直す。
- C-7 前半: 目的検索から開いた関数でも、根拠タブ（js/ui/product-evidence-hardened.js 145-185 付近）が「表示できる根拠がありません」になる。Pinpoint の採点理由を引き継がない。
- C-8 前半: 関数数が画面により 153,492 と 194,906、サイズが 44.3 MB（ファイル全体）と 26.7 MB（実行領域）で、ラベルの説明なしに混在する。関連: js/ui/panels/file.js（71 付近）、js/ui/v6-workbench-bridge.js（2146, 3307 付近）、product-base.js の functionCount 参照（580, 854 付近）。

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md, docs/ENGINEERING_PROCESS_GUARDRAILS.md, docs/agent-prompts/bainary-test-remediation.md（特に共通契約 C1, C2）。
- 基点 commit 5bf51fb から作業ブランチ lane/l5-ui を作る。行番号は目安。
- 変更許可リスト外のファイルは編集しない（EP-002）。
- package.json と生成物はコミットしない（EP-003）。テストは tests/lane-l5/ に置く。
- ハードコーディング絶対禁止: bainary-test 固有の件数（153,492 / 194,906 など）、サイズ、シンボル名、アドレスを、コード・テスト期待値に入れない。
- L4 の実装を待たずに進める。共通契約 C1/C2 の形をテスト用の偽実装で再現して作る。L4 の実物との結合は INT が確認する。
- iPad Safari を壊さない（タッチ操作、IME 変換中の Enter を無視する既存処理を維持、EP-022）。
- 静音実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions の hex-suite-runner.yml を exact SHA で dispatch し、run ID と結論を記録。
- bainary-test 取得: gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test --clobber
- 実機計測: node tools/validation/bainary-ux/probe.mjs --binary=/tmp/bainary-test/bainary-test --seed=1 --only=omnibox,evidence,counts,decompiler --json-out=<path>

## 変更許可リスト
- js/ui/product-base.js
- js/ui/product-evidence-hardened.js
- js/ui/panels/file.js
- js/ui/v6-workbench-bridge.js
- js/ui/decompiler-provenance.js
- js/i18n.js
- css/**
- tests/lane-l5/**（新規）
## 変更禁止
- js/ui/product-hardened.js と js/ui/primitives.js（L2）, js/ui/panels/navigation.js（L3）, js/ai/interaction/omnibox.js と js/goals.js（L4）, js/decompiler/**（L6）, その他すべて

## 実装要件
1. オムニボックス実行（C1 の利用）:
   - classifyOmnibox(input, ctx) に ctx.lookupSymbol を渡す。lookupSymbol は既存の resolveUniqueExactSymbol と関数開始判定を使い、{ addr, isFunction, isImport, inMainImage, ambiguous } を返す。
   - kind ごとに 1 つの動作だけにする: address → コード表示、symbol → 疑似 C、goal → 目的検索（runInvestigation）、search → 関数一覧の検索、string → 文字列一覧、command → コマンド。'search' で即ジャンプしない。
   - Enter とボタン（Go）は同じ処理を呼ぶ。候補リストの先頭項目も同じ kind 判定を使う。
   - 'goal' の結果が 0 件のときは、関数名検索に切り替えた案内を出す（黙って切り替えない）。
2. 根拠タブ（C2 の利用）:
   - Pinpoint の結果から関数を開くとき、ルーター状態で evidence を渡す。根拠タブは既存の AnalysisQuery の根拠と、受け取った Pinpoint 根拠を別の見出しで並べる（「目的検索の採点理由」）。Pinpoint の理由は確率として表示しない。
   - どちらも無いときだけ「表示できる根拠がありません」を出す。
3. 数値の整合:
   - 関数数・サイズを出すすべての箇所で、値の出どころ（例: シンボル表由来 / 解析で見つけた関数開始 / ファイル全体 / 実行可能領域）を調べ、1 つの共通ヘルパ（product-base.js 内に新設）から取得する。
   - 同じラベルには同じ値を出す。違う量には違うラベルを付ける（例「関数（解析で発見）」「関数（シンボル表）」「ファイルサイズ」「実行可能領域のサイズ」）。日本語・英語の両方。
   - 解析中で値が変わるものは「解析中」を明示する。
4. 疑似 C のプリリュード:
   - 既定で畳む（1 行の「型定義 n 行を表示」バー）。1 回のタップで開く。開閉は関数をまたいで保持してよい。
   - 「コピー」系の操作は、再コンパイル用途のためにプリリュードを含める（既存の動作を確認し、壊さない）。
5. 降格の表示:
   - 「簡易版の逆コンパイラ」表示に、理由（既存の理由メッセージ）を 1 行で添え、詳細は provenance に置く。降格を隠さない。

## 完了条件（Definition of Done）
- 新規テスト（tests/lane-l5/）:
  - 偽の classifyOmnibox で、各 kind の遷移先が 1 つに決まる（Enter・Go・候補先頭で同じ）。import のみのシンボルで即ジャンプしない。旧コードで fail する。
  - Pinpoint 根拠付きで開いた関数の根拠タブが空にならない。
  - 関数数/サイズ: 同じ量は全画面で同じ共通ヘルパを使う（静的チェック: product-base.js / file.js / v6-workbench-bridge.js で functionCount を直接読む箇所が共通ヘルパ以外に残らない）。
  - プリリュード既定で畳まれる。コピー結果にはプリリュードが含まれる。
- 既存: node --test tests/ui/prelude-fold.test.mjs、node --test tests/ui/issue-2519-product-evidence-consumer.test.mjs、node --test tests/ui/decompiler-provenance-initial-jump.test.mjs、node tests/ui/routes.mjs が通る。
- node scripts/run-quiet-command.mjs --label lint -- npm run lint、node scripts/run-quiet-command.mjs --label ui -- npm run ui:test、node scripts/run-quiet-command.mjs --label ui-browser -- npm run ui:browser が通る。
- 実機（bainary-test）で: omnibox が期待ルート表（L4 プロンプトの表）と一致（L4 未統合の間は L4 ブランチを一時的に取り込んで計測だけ行う。L4 のファイルはコミットしない）。evidence 10/10。counts の同ラベル異値 0・ラベルなし 0。プリリュード初期表示 0。
- rhgrive3/actions で hex-suite-runner.yml を exact SHA で実行し、run ID と結論を記録。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS（153,492 と 194,906 の正体を 1 文ずつ）/ METRICS（before→after）/ CONTRACT REQUESTS
```

---

## L6 逆コンパイラ降格

```text
あなたは rhgrive3/hex-ida の「L6 逆コンパイラ降格」レーンの実装エージェントです。

## 背景（確定済みの事実）
- 一部の関数（ObjC クラスメソッド等）で、メインの逆コンパイラ（C++20/WASM エンジン・Semantic IR 経路）から「簡易版（Fallback decompiler）」へ落ち、レジスタ直出しの読みにくい出力になる。
- 降格理由のメッセージは js/ui/product-base.js 4808-4810 付近にある: 「Semantic IR covers x/y Basic Blocks」「Semantic IR decompiler fallback（エラー）」「Semantic IR is unavailable」。降格の判定は js/decompile-base.js / js/decompile.js と cpp/src/** にある。
- 表示（プリリュード、降格ラベル）は L5 が直す。あなたは降格の根本原因を直す。

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md（特に 2 と 4）, docs/ENGINEERING_PROCESS_GUARDRAILS.md, docs/DECOMPILER_BUDGETS.md, docs/FUNCTION_TIMEOUT_SEMANTICS.md, docs/agent-prompts/bainary-test-remediation.md。
- 基点 commit 5bf51fb から作業ブランチ lane/l6-decompiler を作る。
- 変更許可リスト外のファイルは編集しない（EP-002）。
- 生成物（wasm/hex_engine.wasm, js/core/hex-engine-wasm.js）はローカルで再ビルドしてテストに使うが、コミットしない（EP-003）。INT が正規ビルドとゼロ差分確認を行う。
- 重い処理は C++20/WASM エンジンに実装する。JS 側に 2 つ目のエンジンを作らない（HEX_COMPLETION_GOAL 4、原則 1）。
- ハードコーディング絶対禁止: bainary-test 固有の関数アドレス、クラス名、セレクタ、命令列パターンを、コード・テスト期待値に入れない。特定関数を名指しで降格回避する分岐を作らない。
- 未対応命令や境界外は partial / unknown / 理由コードで fail-closed。ネイティブは ASan/UBSan 0 を維持。
- 降格率を下げるために正しさのチェック（完全性、未知命令の明示）を緩めない。
- 静音実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions の hex-suite-runner.yml / hex-lane-quality.yml / hex-lane-perf.yml を exact SHA で dispatch し、run ID と結論を記録。
- bainary-test 取得: gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test --clobber
- 実機計測: node tools/validation/bainary-ux/probe.mjs --binary=/tmp/bainary-test/bainary-test --seed=1 --only=decompiler --json-out=<path>

## 変更許可リスト
- js/decompile.js, js/decompile-base.js, js/decompile-legacy.js
- js/decompiler/**
- js/ir.js, js/ir-base.js, js/ir-core.js, js/ir-public-base.js
- js/dataflow-semantic.js, js/dataflow-ir.js
- cpp/**
- tests/lane-l6/**（新規）
## 変更禁止
- js/ui/**（L5 ほか）, js/objc-legacy.js と js/apple/**（L1）, 生成物のコミット, その他すべて

## 実装要件
1. まず計測する。L0 プローブ（--only=decompiler）と scripts/bainary-test-audit.mjs で、seed 付きの 200 関数（ObjC メソッドを 50 件以上）について降格率と理由の分布を取り、基準とする。
2. 理由ごとに最初の決定的な分岐点（first deterministic divergence）を特定する。例: Semantic IR が扱えない基本ブロックの命令種別、ObjC メソッドの引数規約（self, _cmd, objc_msgSend 系の可変長呼び出し）、PAC 付き分岐、末尾呼び出し、例外/unwind 経路など。上位 3 理由（件数順）を直す。
3. 各理由について、最小の合成 ARM64 命令列フィクスチャを tests/lane-l6/ に作り、旧コードで降格すること、修正後に Semantic IR 経路で出力されることを確認する。出力の正しさは既存の compiler-truth / 再実行系の検証で確認する。
4. C++ を変えた場合: node scripts/build-wasm.mjs でローカル再ビルド、npm run test:cpp-native（ASan/UBSan）を通す。生成物はコミットしない。
5. 降格が残る関数は、理由コードを正確に返す（UI が表示する）。

## 完了条件（Definition of Done）
- 新規テスト（tests/lane-l6/）が通る。各テストは旧コードで fail する。
- node scripts/run-quiet-command.mjs --label decompiler -- npm run decompiler:test、node scripts/run-quiet-command.mjs --label compiler-truth -- npm run compiler-truth、node scripts/run-quiet-command.mjs --label cpp -- npm run test:cpp-native が通る。
- node scripts/run-quiet-command.mjs --label lint -- npm run lint、node scripts/run-quiet-command.mjs --label ui -- npm run ui:test が通る。
- 実機（bainary-test, seed 付き 200 関数）で: ObjC メソッドの降格率 ≤ 5%。全体の降格率が基準より下がる。新たに降格した関数 0（基準と同じ seed で比較）。
- 性能: 1 関数あたりの逆コンパイル時間の p95 が基準の 1.2 倍以下（hex-lane-perf.yml）。
- rhgrive3/actions で hex-lane-quality.yml と hex-lane-perf.yml を exact SHA で実行し、run ID と結論を記録。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS（降格理由の上位 3 と原因）/ METRICS（before→after）/ CONTRACT REQUESTS
```

---

## INT 統合

```text
あなたは rhgrive3/hex-ida の「INT 統合」レーンのエージェントです。L0〜L6 の成果を 1 つに統合し、最終の実機検証まで完了させます。

## 前提
- L0〜L6 の作業ブランチ: lane/l0-bainary-ux-probe, lane/l1-objc-io, lane/l2-strings, lane/l3-xrefs, lane/l4-pinpoint, lane/l5-ui, lane/l6-decompiler（基点 5bf51fb）。
- 各レーンの最終報告（TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS / METRICS / CONTRACT REQUESTS）。
- 所有表と共通契約 C1〜C4: docs/agent-prompts/bainary-test-remediation.md

## 共通ルール（必須）
- 先に読む: CLAUDE.md, AGENTS.md, docs/HEX_COMPLETION_GOAL.md, docs/ENGINEERING_PROCESS_GUARDRAILS.md（特に 3.2, 3.3, 6, 7, 10）。
- 統合ブランチ: integration/bainary-remediation（現在の origin/main から作成）。あなたが moving main の唯一の調整役（EP-010）。
- ハードコーディング絶対禁止: 統合中の修正でも bainary-test 固有の値を入れない。全ブランチの差分を grep し、基準 JSON に出てくる具体的なシンボル名・アドレスがコード/テストに入っていないことを確認する。
- テストを弱めない、skip しない、しきい値を緩めない。レーンの主張だけで完了扱いにしない（自分で diff・テスト・CI を確認）。
- 静音実行: node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>
- 重い検証は rhgrive3/actions で exact SHA に対して並列 dispatch（hex-suite-runner.yml, hex-lane-quality.yml, hex-lane-realgames.yml, hex-lane-perf.yml, bainary-ux-probe.yml）。同時実行数は EP-014 に従う。run ID・結論・成果物を記録。queued / failed / cancelled / 古い SHA は合格の証拠にしない。

## 手順
1. 所有の検証（EP-002）: 各レーンの実際の変更ファイル一覧（git diff --name-only 5bf51fb..<branch>）を所有表と照合する。表外の変更があれば、そのレーンに差し戻すか、意味上の所有者として自分で取り込むかを決め、理由を記録する。
2. 統合順序: L0 → L1 → L3 → L2 → L4 → L6 → L5（L5 は L4 の契約 C1/C2 を使うため最後）。各マージ後に、そのレーンの新規テストと lint を走らせてから次へ進む（EP-009 の考え方）。
3. 契約の結合確認:
   - C1: L5 の Enter/Go/候補が、L4 の実物 classifyOmnibox で期待ルート表と一致すること。
   - C2: L4 の Pinpoint 結果の evidence が L5 の根拠タブに表示されること。
   - C3: callersOfAny が L1 の ObjC モデル（共有 IMP の別名を含む）を正しく使うこと。共有 IMP の場合 objc-msgsend エッジが全 IMP に分配されること。
   - C4: L3 の CONTRACT REQUESTS にある他画面（callers/callees/functions 等）に withFreshSnapshot を展開する。
4. 各レーンの CONTRACT REQUESTS を処理する（data-testid 追加、package.json へのテスト登録など）。新規テストディレクトリ tests/bainary-ux, tests/lane-l1〜l6 を正規ランナー（npm test / ui:test / 該当 *:test）に登録し、正規ランナーがすべて発見することを確認するテストを足す（EP-005）。必要なら lane 名ではなく機能名のディレクトリへ移す。
5. 生成物: node scripts/build-wasm.mjs と node scripts/build-userscript.mjs で正規ビルドし、生成物をコミットする。再ビルドで差分 0 を確認する（EP-009, 6 章）。
6. main の取り込み: origin/main が進んでいたら統合ブランチに取り込み、意味上の所有者に従って衝突を解消する。生成物は手で混ぜず、再生成する（7 章）。取り込み後はすべての検証をやり直す。
7. フルゲート（変更しない 1 コマンド）: node scripts/run-quiet-command.mjs --label check -- npm run check
   追加: npm run ui:browser、npm run test:cpp-native、および HEX_COMPLETION_GOAL 2 章の capability-truth / preflight テスト。
8. 最終の実機検証（Playwright + Chromium, bainary-test, exact SHA）:
   - bainary-ux-probe.yml を統合ブランチの exact SHA で dispatch（seed を 3 種類: 1, 2, 固定の乱数 1 つ）。
   - node tools/validation/bainary-ux/compare.mjs reports/bainary-ux/baseline-5bf51fb.json <最終 JSON> がすべて PASS:
     io.abortListenerAdds12s ≤ 500 / io.abortListenerPeakLive ≤ 64 / objc.readyMs ≤ 30,000 / search.firstFunctionsQueryMs ≤ 5,000 / strings: 単調増加・全リージョン完了・> 60,000 件・重複 0 / xrefs: stale 0・空シート 0 / omnibox: 期待ルート表と一致 / pinpoint: 重複 0 / evidence: 10/10 / overview: 矛盾 0 / counts: 同ラベル異値 0 / decompiler: ObjC 降格率 ≤ 5%・プリリュード初期表示 0 / objcSharedImp: 単一名表示 0
   - 結果 JSON を reports/bainary-ux/final-<sha>.json に保存する。
   - Chromium の合格は iOS/WebKit 固有の問題を閉じない（8 章）。iPad Safari に関わる変更（オムニボックス IME、プリリュードのタップ開閉）は WebKit で確認できた範囲を記録し、未確認は「未確認」と明記する。
9. 能力表示の整合: 変更で能力の主張が変わる場合は js/platform/capability-maturity.js と docs/SUPPORT_MATRIX.md を実測と合わせる。
10. PR はユーザーの明示指示があるときだけ作る。作る場合は PR テンプレートに従い、exact SHA・run ID・計測 JSON・before/after 表を載せる。

## 完了条件（Definition of Done）
- docs/ENGINEERING_PROCESS_GUARDRAILS.md 10 章のチェックリストで、該当する項目がすべて真。
- 上記 7・8 の全項目が統合ブランチの exact SHA で PASS（run ID 付き）。
- 生成物の再ビルド差分 0。
- 統合ブランチの git status がクリーン。

## 最終報告
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS（コマンドごと、run ID 付き）/ IMPORTANT FINDINGS / METRICS（基準 → 最終の表）/ 残ったブロッカー（あれば 1 件 1 文）
```
