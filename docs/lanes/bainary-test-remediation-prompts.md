# bainary-test 起点の修正：並列レーン実行プロンプト集

作成日: 2026-12-02 / 対象: `rhgrive3/hex-ida` `main`（`4c50d85` 時点で調査）

この文書は、大規模検証フィクスチャ `bainary-test`（44.3 MB / Mach-O arm64）で見つかった問題を、
複数の実装エージェントに **並列で** 直させるためのプロンプト集です。
各レーンのコードブロックは単体で完結しています。そのままコピーして、別エージェントに渡してください。

---

## 0. 全体設計

### 0.1 レーン一覧と依存

| レーン | 内容 | 対象の問題 | 依存 |
|---|---|---|---|
| **L0** | 計測ハーネス（Playwright プローブ）の新設 | 全問題の定量計測 | なし（最初にマージ） |
| **L1** | ObjC メタデータ読み込みの I/O 修正 ＋ 先頭スタブへの誤命名修正 | 1, 8(後半) | なし（最終計測のみ L0） |
| **L2** | 文字列スキャンの上限と「続きを調べる」の継続走査 | 2 | なし（最終計測のみ L0） |
| **L3** | Xrefs の stale リトライ ＋ オムニボックスの Enter/Go 統一 | 3, 4 | なし（最終計測のみ L0） |
| **L4** | 目的検索（Pinpoint）のランキング・多段 callers・間接呼び出し | 5 | なし（最終計測のみ L0） |
| **L5** | 根拠タブ・概要ステータス・画面間の数値の一致 | 7, 8(前半) | L4 の証拠ストア契約（§0.3）。実装は並列可 |
| **L6** | デコンパイラのフォールバック降格の削減 ＋ プリリュード表示 | 6 | なし（最終計測のみ L0） |
| **INT** | 統合・コンフリクト解消・全体ゲート・最終実機計測 | 全部 | L0〜L6 全部 |

実装レーンは L1〜L6 の 6 本です。L0 は小さいので、最初に終わらせてマージします。
L1〜L6 は L0 の完了を待たずに始めます。L0 が必要なのは、各レーン最後の実機計測だけです。

### 0.2 共有ファイルの「領域所有」

いくつかの大きなファイルは、複数レーンが触ります。ファイル単位では分けられないので、**関数単位で所有者を決めます**。
所有していない関数は編集禁止です。新しいロジックは、可能なかぎり新規モジュールに置きます。

| ファイル | 領域（関数名で特定。行番号は 4c50d85 時点の目安） | 所有 |
|---|---|---|
| `js/app.js` | ObjC プロデューサ（`read` クロージャを含む、`buildObjcRuntimeModel` 呼び出し周辺 〜3540-3620） | L1 |
| `js/app.js` | 文字列スキャン（`StringCollectionBudget` 使用箇所 〜1600-1700 と、その続き取得 API） | L2 |
| `js/ui/product-hardened.js` | `loadCanonicalStrings` と直前のページング補助、`renderCanonicalStrings` | L2 |
| `js/ui/product-hardened.js` | 先頭のラベル表（`CLASSIFICATION_LABELS` など）〜`formatAnalysisStatus`、`baseClassificationBadge`、`renderCanonicalFunctionOverview`、`renderCanonicalClaims` | L5 |
| `js/ui/product-base.js` | `resolveUniqueExactSymbol`、`installCommandCenter` | L3 |
| `js/ui/product-base.js` | `isTruncatedWithoutFunctions`、`buildInitialLandingCard`、`installAddressBar` 内の関数数表示、`renderExplorer` 内の件数表示 | L5 |
| `js/ui/product-base.js` | `renderFunctionWorkspace` 内の疑似C表示（プリリュード折りたたみ）、`DECOMPILE_WARNING_TEXT` | L6 |
| `js/analysis/query/*` | `api.js`（`#wrapResult` / `#query` / `xrefs`） | L3 |
| `js/analysis/query/*` | `product-adapter.js` / `product-surface.js` の strings 系の関数 | L2 |
| `js/i18n.js` | **追記のみ**。キー名はレーン接頭辞を付ける（例 `l5.counts.fileSize`） | 全レーン |
| `package.json` / `package-lock.json` | 編集禁止。新テストの登録は INT が行う | INT |

### 0.3 L4 → L5 の証拠ストア契約（import 依存なし）

L4 が書き、L5 が読みます。L5 は **import せず、ダックタイピングで読む** ので、どちらが先に終わっても壊れません。

```js
// L4 が用意し、app 初期化時に app.pinpointEvidence に入れる（新規ファイル js/analysis/pinpoint-evidence-store.js）
app.pinpointEvidence = {
  // addrKey は BigInt アドレスの 10 進文字列（address.toString()）
  get(addrKey) /* => null | Entry */,
  list()       /* => Entry[] （最新の目的検索 1 回分） */,
  clear()      /* => void */,
};
// Entry
{
  address: bigint,          // 関数の先頭アドレス
  goalId: string|null,      // goals.js の GOALS[].id。自由文なら null
  query: string,            // 利用者が入力した文字列
  rank: number,             // 1 始まり
  score: number,            // 順位付けの点数（確率ではない）
  epoch: number,            // 記録時の解析世代（backend.gen など）。古いものは L5 が「古い」と表示
  reasons: Array<{
    kind: 'string-ref'|'store'|'rmw'|'caller-hop'|'indirect-caller'|'field-name'|'type-fit'|string,
    text: string,           // 表示用の短い文（日本語/英語は text() で作る）
    sourceAddress: bigint|null,
    hop: number,            // 0 = 直接、1 以上 = 呼び出し元を何段たどったか
    weight: number,
  }>,
}
```

L5 はこの理由を、エンジンの判定（verdict）とは **別の見出し** で、**「未確認（推定）」扱い** で出します。判定を強めてはいけません。

### 0.4 全レーン共通の計測コマンド（L0 が作る）

```sh
gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test   # 初回のみ
node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test \
  --scenario=<名前,名前,...> --out=<出力ディレクトリ>
```

シナリオ名と出力 JSON のキーは L0 のプロンプトで決めています。各レーンの完了条件はこのキーを使います。

---

## L0 — 計測ハーネス（Playwright プローブ）

```text
あなたは rhgrive3/hex-ida の実装エージェント（レーン L0：計測ハーネス）です。

## 背景
hex-ida はブラウザで動く Mach-O / ARM64 解析・デコンパイラです。大きな検証用バイナリ bainary-test
（44.3 MB / Mach-O arm64）を Playwright 上の Chromium で開くと、次の問題が出ます。
- ObjC メタデータの読み込みで、12 秒間に AbortSignal の 'abort' リスナー登録が 83,873 回（瞬間滞留 20,715）。
- 文字列スキャンが 60,000 件・4/15 領域で止まる。「続きを調べる」が効かない。
- Explorer → Strings → Xrefs が AnalysisSnapshotStaleError で空になる。
- オムニボックスの Enter / Go の動きがクエリで 3 通りに割れる。
- 目的検索の上位がログ・UI 関数に偏る。callers が 1 段・直接呼び出しのみ。
- 根拠タブが空。概要で「まだ分類できません」と「確認済み」が並ぶ。
- 関数数・サイズが画面ごとに違う（153,492 / 194,906、44.3 MB / 26.7 MB）。
- 一部の関数で簡易版デコンパイラに落ちる。
他のレーン（L1〜L6）がこれらを直します。あなたの仕事は、直ったかを数字で判定する計測器を作ることです。

## 作業ブランチ
origin/main の最新から `fix/bainary-L0-probe` を作る。push してドラフト PR を main に出す。
PR タイトル: "test(perf): bainary UX probe harness (L0)"

## 変更してよいファイル（これ以外は編集禁止）
- 新規: tests/perf/bainary-ux-probe.mjs
- 新規: tests/perf/bainary-ux-probe/*.mjs（分割したい場合の補助モジュール）
- 新規: tests/perf/bainary-ux-probe.selftest.mjs（ハーネス自体の単体テスト。小さな合成 Mach-O か既存の fixtures/ を使う）
- 新規: docs/perf/bainary-ux-probe.md（使い方と出力キーの説明）
製品コード（js/**, cpp/**, wasm/**, index.html, worker*.js）は一切触らない。package.json も触らない。

## 実装要件
1. 起動: `node tests/perf/bainary-ux-probe.mjs --binary=<path> --scenario=a,b,... --out=<dir> [--seed=<int>] [--duration-ms=12000] [--timeout-ms=600000]`
   - アプリは tests/ui/browser.mjs / tests/browser.mjs と同じ方式（node:http の静的サーバ＋ require('playwright') の chromium）で起動する。既存の serve 実装をコピーしてよい（import で共有してもよいが、それらのファイルは編集しない）。
   - ファイル投入は `page.setInputFiles('#file-input', binary)`。
   - 出力は <dir>/probe.json（全シナリオの結果）と <dir>/probe-summary.md（人が読む表）。
2. 計装は page.addInitScript で行い、製品コードに手を入れない。
   - EventTarget.prototype.addEventListener / removeEventListener を包み、type==='abort' の登録数・解除数・瞬間最大滞留数を数える。登録時の Error().stack を最大 200 件サンプリングし、呼び出し元の上位 10 フレームを集計する。
   - Worker.prototype.postMessage を包み、メッセージの操作名（backend.call が送る op/type フィールド。js/backend.js の call 実装を読んで特定する）ごとの件数を数える。特に 'readAt'。
   - console の error / pageerror を収集し、メッセージに 'AnalysisSnapshotStaleError' を含む件数を数える。
   - CDP（page.context().newCDPSession(page)）の Runtime.getHeapUsage で JS ヒープの最大値を 1 秒ごとに記録する。
3. シナリオと出力キー（他レーンの完了条件がこのキーを使う。名前を変えない）
   - load-io: ファイル投入から --duration-ms の間を計測。
     keys: abortListenerAdds, abortListenerPeak, abortListenerTopStacks[], workerOps{op:count}, readAtCalls, heapPeakBytes, objcReadyMs（ObjC 由来の関数名が Explorer→Functions に出始めるまでの ms。出なければ null）
   - functions-search: 解析開始直後と、ObjC 反映完了後の 2 回、Explorer→Functions で検索する。検索語は実行時に動的に選ぶ（例: 完了後に表示された ObjC メソッド名から seed で 1 つ選び、その一部を語にする）。
     keys: earlySearch{query, hits, ms, uiState}（uiState は 0 件表示か「解析中」表示か）, lateSearch{query, hits, ms}
   - strings-scan: Explorer→Strings を開き、部分結果なら「続きを調べる」を押す操作を、完了か 20 回まで繰り返す。
     keys: rounds[{scannedRegions, totalRegions, count}], finalCount, finalScanned, finalTotal, continueButtonEffective（押す前後で scannedRegions か count が増えたか）, heapPeakBytes
   - xrefs-stress: 自動解析が動いている間に、文字列一覧から seed で選んだ 20 件に対し Xrefs を開く。
     keys: trials, staleErrors, emptyResults, nonEmptyResults, medianMs
   - omnibox-matrix: クエリを実行時に組み立てる（バイナリ固有の語を埋め込まない）。
     (a) 関数一覧から選んだアドレス (b) 関数一覧から選んだ一意な関数名 (c) js/goals.js の GOALS から取った目的の日本語ラベル (d) 同じく英語ラベル (e) どのシンボルにも当たらない日本語の自由文 (f) インポート一覧から選んだ外部シンボル名。
     各クエリで「ドロップダウン先頭に表示された項目」「Enter の結果」「Go ボタンの結果」（遷移先ルートと画面種別）を記録。
     keys: cases[{kind, query, topItem, enter, go, consistent}], inconsistentCount, zeroHitJapaneseCount
   - pinpoint: GOALS の各プリセットで目的検索を実行し、上位 10 件を記録。
     keys: goals[{goalId, top10[{address, name, reasons[]}], duplicateAddresses, distinctFunctions, writeEvidenceCount（store/RMW 根拠を持つ件数）, maxHop}], duplicateCategoryLabels
   - evidence: pinpoint の先頭候補を開き、根拠タブの行数と、概要の分類ラベル・解析状態ラベルを記録。
     keys: opened{address}, evidenceRows, pinpointReasonRows, overview{classification, status}, contradictory（分類が未分類なのに状態が無条件の「確認済み/Confirmed」なら true）
   - counts: 全ルート（ファイル情報・ランディング・Explorer・概要・ワークベンチ要約など、ルーティング表から列挙）を巡回し、関数数・サイズの表示を「ラベル文字列＋数値」の組で集める。
     keys: observations[{route, label, value}], conflicts[{label, values[]}]（同じラベルで違う数値）, unlabeledAmbiguous（"関数"/"サイズ" だけで種類が書いていない表示の数）
   - decompile-sample: seed で関数を 200 件選ぶ（ObjC クラスメソッド '+[' を含む名前から最大 50 件を含める）。各関数を開いて疑似Cの警告文と先頭表示を記録。
     keys: sampled, fallbackCount, fallbackByReason{}, objcClassMethodFallbackCount, preludeVisibleByDefault（初期表示でプリリュード行が見えている件数）
4. 対象の選び方は必ず実行時・seed 付き。アドレスや名前を定数で書かない。
5. 失敗時も probe.json を書き、失敗したシナリオに error を入れる（他シナリオは続ける）。

## 禁止事項
- bainary-test 固有のアドレス・シンボル名・文字列・件数をコードや期待値に書くこと。
- 製品コードの編集。テストの弱体化。

## 検証
- node tests/perf/bainary-ux-probe.selftest.mjs
- node scripts/run-quiet-command.mjs --label lint -- npm run lint
- 実機ベースライン: 上の全シナリオを origin/main（未修正）で実行し、probe.json と probe-summary.md を
  docs/perf/bainary-ux-baseline-<main の短い SHA>.json / .md として PR に含める（これが全レーンの比較元になる）。

## 完了条件
- 全 9 シナリオが main で最後まで走り、ベースラインが PR に入っている。
- ベースラインで既知の症状が再現している（abortListenerAdds が数万規模、strings-scan の finalScanned < finalTotal、xrefs-stress の staleErrors > 0 など）。再現しないものは、その事実と理由を報告に書く。
- lint とセルフテストが通る。

## 完了報告（この形で返す）
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / BASELINE NUMBERS（主要キーの値）/ IMPORTANT FINDINGS / 越境要求（触れなかったが変更が要るファイル）
```

---

## L1 — ObjC メタデータ読み込みの I/O 修正 ＋ 先頭スタブ誤命名

```text
あなたは rhgrive3/hex-ida の実装エージェント（レーン L1：ObjC メタデータ I/O と命名の正しさ）です。

## 共通ルール（省略禁止）
- ベース: origin/main の最新。作業ブランチ: fix/bainary-L1-objc-io。push してドラフト PR を main に出す。
- 行番号はヒント。関数名と grep で現在位置を確かめる。
- ハードコーディング禁止: bainary-test 固有のアドレス・シンボル名・文字列・セクション数・件数を、製品コード・しきい値・テストの期待値に書かない。判断は Mach-O の構造（ロードコマンド、セクション属性、ObjC メタデータ形式、chained fixups）とデータ量から一般的に導く。
- 変更許可リスト外のファイルは編集しない。必要なら報告の「越境要求」に書く。package.json は触らない（新テストは `node <path>` で単体実行できる形にし、登録コマンドを報告に書く）。
- 既存テストの削除・skip・期待値の緩和・上限の単純引き上げで通すことは禁止。
- 重いコマンドは `node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>` で静かに実行。失敗時は末尾だけ読む。

## 背景（確定済みの事実）
- bainary-test を開いた後 12 秒で addEventListener('abort') が 83,873 回、瞬間滞留 20,715 個。
  その 99.1% が js/app.js の ObjC プロデューサ内 read() ← js/objc-legacy.js pagedReader の direct() ← get()。
- その結果、ObjC 名の反映が大きく遅れる。反映前の Explorer → Functions 検索が 0 件になり、初回クエリに約 180 秒かかる。
- 調査で分かっている仕組み（コードで必ず確かめること）:
  1. get() は 64 KiB に切り下げた page から read(page, 65536) する。worker 側 readAtAddress（js/worker-legacy.js）は
     vmToFile(page) が null なら found:false、当たっても「その領域の終わり」までしか返さない。
     ページ先頭が領域の外（区画の手前の隙間）だと null がキャッシュされ、そのページ内の読み出しが毎回 direct() になる。
     ページが領域の終わりをまたぐと短い配列がキャッシュされ、続く読み出しが direct() になる。
  2. pages.get() が undefined の間に同じページへの get() が並行で来ると、同じ read が重複して飛ぶ（in-flight の共有がない）。
  3. read() 1 回ごとに AbortSignal に listener を足して外している。並行数がそのまま滞留数になる。
  4. maxPages=96 の FIFO 追い出しで、散らばったクラス表を読むとページが何度も読み直される。
- 別問題（同じレーンで直す）: __text 先頭（ret 1 命令だけのスタブ）に ObjC メソッド名が付く。名前は引数ありに見えるのに ':' がない。
  IMP / selector のデコード誤り（relative method list の相対オフセット、selector の selref 間接参照、chained fixups の
  ポインタ復号、IMP=0 や未解決値が image base / セクション先頭に化ける等）が疑わしい。

## 変更してよいファイル
- js/objc-legacy.js（全体）
- js/apple/objc-metadata.js（全体）
- js/app.js の ObjC プロデューサ領域のみ（read クロージャ、buildObjcRuntimeModel 呼び出し周辺）
- js/worker-legacy.js の readAtAddress 関数のみ（必要な場合）
- js/backend.js の readAt メソッドのみ（必要な場合。範囲読みの新 API を足すならここ）
- 新規テスト: tests/issue-bainary-L1-*.test.mjs
## 変更禁止
- js/string-budget.js、文字列スキャン領域（L2）、js/analysis/query/**（L3）、js/pinpoint-legacy.js / js/program.js / js/goals.js（L4）、
  js/ui/**（L3/L5/L6）、cpp/** / wasm/**（L6）、package.json

## 実装要件
1. pagedReader を「ページ単位で一度だけ読む」設計に直す。
   - in-flight の Promise をページキーで共有する（同じページへの並行 get は 1 回の read にまとめる）。
   - 短い／null の結果を「そのページは読めない」と誤って覚えない。返ってきたバイト列を、実際の開始アドレスと長さ付きで覚える
     （例: {start, bytes}）。ページ先頭が領域外なら、要求アドレス側から読み直して、その結果を同じキャッシュ構造に入れる。
   - 本当に読めない範囲は「負のキャッシュ」として、範囲付きで覚える（同じ範囲の再読をしない）。
   - 追い出しは LRU にし、上限はページ数でなくバイト数で決める（既定値は既存の上限 96×64KiB 程度を出発点に、根拠を報告に書く）。
   - direct() の多段読み（MAX_DIRECT_CHUNKS）は残してよいが、そこで読んだバイトもキャッシュに入れる。
2. app.js の read() のキャンセル処理を、1 リクエストごとの listener 登録から「プロデューサ単位で 1 個の listener ＋ 実行中リクエストの Set」に変える。
   abort 時は Set の全リクエストを cancel() する。
3. 可能なら worker への往復自体を減らす: 連続ページの先読み（read-ahead）か、範囲まとめ読み。やる場合は js/backend.js の readAt 周りだけで行う。
4. ObjC 反映前の検索が「0 件」と誤表示されないことは L3/L5 の UI 側の話なので、ここでは ObjC 反映自体を速くすることに集中する。
5. 先頭スタブ誤命名:
   - objc-metadata.js と objc-legacy.js の method list 解析で、small/relative method list（flags の 0x80000000）、
     selector の参照方式（relative の場合は selref への相対オフセット）、IMP の相対オフセット、chained fixup の復号が正しいか確かめ、誤りを直す。
   - IMP が実行可能セクション内の「関数先頭」と確かめられないときは、名前を付けない（既存の implementationProven / validateImplementation を使う）。
     IMP が 0、image base、セクション先頭そのものに落ちる値は、証明がない限り不採用にする。
   - selector の引数数（':' の数）と、型エンコード types の引数数が食い違う場合は、名前を付けず、構造化理由コード（例 'method-selector-arity-mismatch'）で partial にする。
   - 可能なら、llvm-objdump --macho --objc-meta-data（または otool -ov）が環境にあれば、bainary-test のメソッド一覧と IMP を突き合わせ、
     不一致件数を報告する（このツールがなければ、その旨を書く。ツールの有無で製品コードを変えない）。

## 必須の単体テスト（新規）
- pagedReader: (a) ページ先頭が領域外 (b) ページが領域終端をまたぐ (c) 同一ページへの並行 100 get、の 3 条件で、
  read の呼び出し回数がページ数の定数倍以内であること、返すバイトが正しいこと。
- abort: 並行 1,000 read でも signal に付く listener が 1 個であること、abort で全部 cancel されること。
- 合成の ObjC method list（absolute / relative の両方）で、IMP と selector が正しく出ること。IMP が不正なら名前が付かないこと。

## 検証コマンド
- node tests/issue-bainary-L1-*.test.mjs（全部）
- node scripts/run-quiet-command.mjs --label lint -- npm run lint
- node scripts/run-quiet-command.mjs --label ui -- npm run ui:test
- node scripts/run-quiet-command.mjs --label test -- npm test
- 実機（L0 が main に入った後。git fetch origin main && git merge origin/main）:
  node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test --scenario=load-io,functions-search,decompile-sample --out=<scratch>/L1

## 完了条件（全部満たす）
- load-io: abortListenerAdds ≤ 500、abortListenerPeak ≤ 64（ベースライン 83,873 / 20,715）。
- load-io: readAtCalls がベースラインの 1/20 以下。
- load-io: objcReadyMs がベースラインの 1/5 以下。
- functions-search: lateSearch.hits > 0、lateSearch.ms ≤ 2,000。
- 先頭スタブ: 「':' を持たない selector なのに types が引数ありを示す」名前、および「1 命令スタブに付いた ObjC 名で IMP 未証明のもの」が 0 件
  （計測スクリプトは自分で書いてよい。置き場所は tests/issue-bainary-L1-*.test.mjs かスクラッチ）。
- lint / ui:test / npm test が通る。
- ハードコーディングがない（git diff に bainary-test 固有の値がない）。

## 完了報告（この形で返す）
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / 計測値（ベースライン → 修正後）/ IMPORTANT FINDINGS / 越境要求 / 登録してほしいテストコマンド
```

---

## L2 — 文字列スキャンの上限と継続走査

```text
あなたは rhgrive3/hex-ida の実装エージェント（レーン L2：文字列スキャンの継続走査）です。

## 共通ルール（省略禁止）
- ベース: origin/main の最新。作業ブランチ: fix/bainary-L2-strings。push してドラフト PR を main に出す。
- 行番号はヒント。関数名と grep で現在位置を確かめる。
- ハードコーディング禁止: bainary-test 固有のアドレス・シンボル名・文字列・セクション数・件数を、製品コード・しきい値・テストの期待値に書かない。上限は「入力サイズとメモリ量」から一般的に決める。
- 変更許可リスト外のファイルは編集しない。必要なら報告の「越境要求」に書く。package.json は触らない。
- 既存テストの削除・skip・期待値の緩和は禁止。上限の数値を大きくするだけで済ませるのも禁止（下の要件どおり継続走査で解く）。
- 重いコマンドは `node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>` で実行。

## 背景（確定済みの事実）
- js/string-budget.js の STRING_SCAN_BUDGET は resultLimit 60,000 / estimatedHeapBytes 32 MB / inputBytes 64 MB。
- 大きなバイナリで 4/15 領域・ちょうど 60,000 件で走査が止まり、後半の領域の文字列が検索に出ない。
- Strings 画面の部分結果表示（js/ui/product-hardened.js の renderCanonicalStrings、loadCanonicalStrings）で
  「続きを調べる」を押しても、上限もオフセットも変わらず同じ結果が出るだけ。
- StringCollectionBudget の利用箇所: js/app.js（スキャン本体）、js/analysis/investigation-service.js、js/analysis/shared-app-artifacts.js。

## 変更してよいファイル
- js/string-budget.js（全体）
- js/app.js の文字列スキャン領域のみ（StringCollectionBudget を使う関数と、その続きを取る API）
- js/analysis/investigation-service.js の strings 部分のみ
- js/analysis/shared-app-artifacts.js の strings 部分のみ
- js/analysis/query/product-adapter.js / product-surface.js の strings 系関数のみ
- js/ui/product-hardened.js の loadCanonicalStrings（と直前のページング補助）と renderCanonicalStrings のみ
- js/ui/panels/investigation.js の「続きを調べる」(strings 関連) 部分のみ
- 新規テスト: tests/issue-bainary-L2-*.test.mjs
## 変更禁止
- js/objc-legacy.js / app.js の ObjC 領域（L1）、js/analysis/query/api.js（L3）、product-hardened.js のラベル表・概要（L5）、
  js/ui/product-base.js（L3/L5/L6）、cpp/** / wasm/**、package.json

## 実装要件
1. 走査を「再開できるカーソル付き」にする。
   - カーソル = {regionIndex, byteOffset}（必要ならスライス番号と解析世代も）。1 回の走査はバジェット内で止まり、カーソルを返す。
   - 「続きを調べる」はカーソルから再開し、新しい結果を既存結果の後ろに足す。押すたびに scannedRegions か件数が必ず進む。
   - 解析世代（epoch）が変わったらカーソルを捨てて、その旨を表示する（黙って混ぜない）。
2. メモリの上限は守る。件数の上限を単純に上げるのではなく、結果の持ち方を軽くする。
   - 例: 文字列本体を JS 文字列で全部持たず、{fileOffset, length, encoding} の型付き配列で持ち、表示・検索時に遅延デコードする。
   - ヒープ見積もり（estimatedHeapBytes）は持ち方に合わせて計算し直す。上限値は入力サイズに比例する式で決め、式を docs/コメントに書く。
3. UI: renderCanonicalStrings の部分結果表示に、実際に動く「続きを調べる」ボタンを付ける（statusNotice の actionLabel/onAction を使う）。
   「すべての領域を調べ終えた」ら完了表示にする。途中なら「n/m 領域」を正しく出す。未走査領域を「無い」と言わない既存の方針は守る。
4. 検索（フィルタ）は、走査済みの全結果に対して効く。未走査領域があるときは、その旨を検索結果にも出す。
5. investigation-service / shared-app-artifacts 側で同じ予算クラスを使う箇所が、新しい継続 API と矛盾しないようにする（同じ型・同じ意味）。

## 必須の単体テスト（新規）
- 合成データ（多数の領域・多数の文字列）で、1 回目が部分結果、続きで件数と領域が増え、最後に完了になること。
- 続きの前後で重複・欠落がないこと（全文字列の集合が一括走査と一致）。
- 世代が変わったらカーソルが無効になること。
- 推定ヒープが上限を超えないこと。

## 検証コマンド
- node tests/issue-bainary-L2-*.test.mjs、既存の node tests/ui/issue-4885-strings-pagination.test.mjs と node tests/ui/issue-5079-product-strings-pagination.test.mjs
- node scripts/run-quiet-command.mjs --label lint -- npm run lint
- node scripts/run-quiet-command.mjs --label ui -- npm run ui:test
- node scripts/run-quiet-command.mjs --label test -- npm test
- 実機（L0 が main に入った後）: node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test --scenario=strings-scan --out=<scratch>/L2

## 完了条件（全部満たす）
- strings-scan: continueButtonEffective = true。各 round で scannedRegions か count が増える。
- strings-scan: finalScanned = finalTotal（全領域走査）、かつ finalCount > 60,000（このバイナリには 60,000 を超える文字列がある前提。超えない場合は件数と根拠を報告）。
- strings-scan: heapPeakBytes がベースラインの 1.5 倍以下。
- lint / ui:test / npm test が通る。ハードコーディングがない。

## 完了報告（この形で返す）
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / 計測値（ベースライン → 修正後）/ IMPORTANT FINDINGS / 越境要求 / 登録してほしいテストコマンド
```

---

## L3 — Xrefs の stale リトライ ＋ オムニボックス統一

```text
あなたは rhgrive3/hex-ida の実装エージェント（レーン L3：Xrefs の stale 対策とオムニボックスの Enter/Go 統一）です。

## 共通ルール（省略禁止）
- ベース: origin/main の最新。作業ブランチ: fix/bainary-L3-xrefs-omnibox。push してドラフト PR を main に出す。
- 行番号はヒント。関数名と grep で現在位置を確かめる。
- ハードコーディング禁止: bainary-test 固有のアドレス・シンボル名・文字列・件数を、製品コード・しきい値・テストの期待値に書かない。特定の語を特別扱いするリストを作らない（目的語は js/goals.js / js/ai/interaction/omnibox.js の既存定義から引く）。
- 変更許可リスト外のファイルは編集しない。必要なら報告の「越境要求」に書く。package.json は触らない。
- 既存テストの削除・skip・期待値の緩和は禁止。
- 重いコマンドは `node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>` で実行。

## 背景（確定済みの事実）
- Explorer → Strings → Xrefs で次のエラーが出て、空のシートだけが残る:
  AnalysisSnapshotStaleError: Snapshot became stale during query at #wrapResult (js/analysis/query/api.js) <- xrefs (api.js) <- loadNext (js/ui/panels/navigation.js showXrefs)
  数秒かかる Xrefs の間に裏の自動解析が analysisEpoch を進めると、計算済みの結果を捨てて例外を投げる。
  navigation.js の showXrefs にリトライがなく、status.textContent = '' で終わる。
  参考: js/ui/product-evidence-hardened.js は stale のとき最大 3 回やり直す実装をすでに持っている。
- オムニボックス（js/ui/product-base.js の installCommandCenter、resolveUniqueExactSymbol、js/ai/interaction/omnibox.js の
  classifyOmnibox / matchGoalForQuery、js/goalc.js の compileGoal）で、Enter / Go の動きがクエリにより 3 通りに割れる:
  (1) 目的検索になる語 (2) resolveUniqueExactSymbol で標準ライブラリや無関係なシンボルへ即ジャンプする語
  (3) 日本語の自由文が関数名のリテラル検索に落ちて 0 件になる語。

## 変更してよいファイル
- js/analysis/query/api.js（#wrapResult / #query / xrefs と stale 関連）
- js/ui/panels/navigation.js（showXrefs とその周辺）
- js/ui/product-base.js の resolveUniqueExactSymbol と installCommandCenter のみ
- js/ai/interaction/omnibox.js（全体）
- 新規: js/ui/omnibox-dispatch.js（Enter/Go/項目クリックの共通処理を置く場合）
- 新規テスト: tests/issue-bainary-L3-*.test.mjs、tests/ui/issue-bainary-L3-*.test.mjs
## 変更禁止
- js/goals.js / js/goalc.js / js/pinpoint-legacy.js / js/program.js（L4。読むだけ）、product-base.js の他の関数（L5/L6）、
  js/analysis/query/product-adapter.js・product-surface.js の strings 系（L2）、cpp/** / wasm/**、package.json

## 実装要件（Xrefs）
1. stale の扱いをクエリ層で正しくする。どちらかを選び、理由を報告に書く。
   (A) 不変データ扱い: Xrefs が読む参照インデックスが、世代をまたいでも変わらない部分（既に確定した参照）だけなら、
       結果に「どの世代で計算したか」を付けて返し、例外にしない。
   (B) 自動リトライ: stale なら新しいスナップショットで最大 N 回やり直す（N は 3 以上）。それでもだめなら、
       「解析が進んだため更新が必要」と表示し、「もう一度」ボタンを出す。空のまま黙って終わらない。
2. showXrefs の loadNext に、product-evidence-hardened.js と同じ型のリトライを入れる。ページ途中で stale になったら、
   読み込み済みの行を捨てて最初からやり直す（新旧の世代を混ぜない）。
3. 失敗時は status に理由を必ず出す。'' で終わらせない。
4. 他のクエリ（callers / callees / strings など）でも同じ #wrapResult を使っているので、既存の stale テストを壊さない。

## 実装要件（オムニボックス）
1. 「見えている先頭項目が Enter の動き」という一本の規則にする。Enter、Go ボタン、ドロップダウン項目のクリックは、同じ dispatch 関数を通す。
   ドロップダウンがまだ出ていないうちに Enter が押されたら、ドロップダウンと同じ計算を同期的に（またはそれを待って）行い、その先頭を実行する。
2. 優先順位を決めて、コードとテストで固定する:
   アドレス → 現在のバイナリで「定義済み（内部）の関数」に一意に一致するシンボル → 目的（matchGoalForQuery） → 目的のコンパイル（compileGoal）が成功する自由文 → 全体検索（関数・文字列・シンボルを横断）。
3. 外部シンボル（インポート・標準ライブラリ）への一致は、即ジャンプせず候補の 1 つとして出す。ただし利用者が明示的に記号意図（例: 先頭に既存の記号プレフィックス）を示したときは即ジャンプしてよい。
4. 日本語（非 ASCII）の自由文を関数名のリテラル検索だけに落とさない。目的・文字列検索へ回す。それでも 0 件なら「見つからなかった。代わりに…」の次の行動を出す。
5. 判定表（入力の種類 × 期待される動き）を docs ではなくテストに持たせる。

## 必須の単体テスト（新規）
- api.js: 実行中に世代が進むモックで、(A) なら例外にならず世代付き結果、(B) ならリトライ後に成功／N 回失敗で明示エラー。
- showXrefs: 1 回目 stale、2 回目成功のモックで、行が重複せず出ること。status が空にならないこと。
- オムニボックス: アドレス／内部関数名／外部シンボル名／日本語目的語／英語目的語／日本語自由文 の 6 種で、
  先頭項目・Enter・Go が一致すること。

## 検証コマンド
- node tests/issue-bainary-L3-*.test.mjs、node tests/ui/issue-bainary-L3-*.test.mjs、既存の node tests/ui/issue-4887-xrefs-pagination.test.mjs
- node scripts/run-quiet-command.mjs --label lint -- npm run lint
- node scripts/run-quiet-command.mjs --label ui -- npm run ui:test
- node scripts/run-quiet-command.mjs --label test -- npm test
- 実機（L0 が main に入った後）: node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test --scenario=xrefs-stress,omnibox-matrix --out=<scratch>/L3

## 完了条件（全部満たす）
- xrefs-stress: staleErrors = 0（20 回中）。参照がある文字列で emptyResults = 0。
- omnibox-matrix: inconsistentCount = 0、zeroHitJapaneseCount = 0（日本語自由文で次の行動が出ないまま 0 件になる件数）。
- lint / ui:test / npm test が通る。ハードコーディングがない。

## 完了報告（この形で返す）
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / 計測値（ベースライン → 修正後）/ IMPORTANT FINDINGS / 越境要求 / 登録してほしいテストコマンド
```

---

## L4 — 目的検索（Pinpoint）のランキングと callers 追跡

```text
あなたは rhgrive3/hex-ida の実装エージェント（レーン L4：Pinpoint のランキング・多段 callers・間接呼び出し）です。

## 共通ルール（省略禁止）
- ベース: origin/main の最新。作業ブランチ: fix/bainary-L4-pinpoint。push してドラフト PR を main に出す。
- 行番号はヒント。関数名と grep で現在位置を確かめる。
- ハードコーディング禁止: bainary-test 固有のアドレス・シンボル名・文字列・件数を、製品コード・しきい値・テストの期待値に書かない。
  「ログ関数っぽい名前」のような名前リストで除外しない。構造（呼び出し元の数、文字列参照しかしない、store/RMW の有無など）で判断する。
- Pinpoint の点数を確率として扱わない（docs/HEX_COMPLETION_GOAL.md §1-5）。
- 変更許可リスト外のファイルは編集しない。必要なら報告の「越境要求」に書く。package.json は触らない。
- 既存テストの削除・skip・期待値の緩和は禁止。
- 重いコマンドは `node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>` で実行。

## 背景（確定済みの事実）
- js/pinpoint-legacy.js（fuse / decide の直後の「1-hop stripped caller RMW expansion … max 2/seed, max 6 total」）で、
  文字列を直接参照するログ関数・UI 描画関数が上位を占め、実際に store / RMW する数段先の関数まで届かない。
- js/program.js の callersOf は callTo/callFrom（直接の bl）だけを見る。blr / vtable / 関数ポインタ / objc_msgSend を挟むと
  「呼び出し元なし」になり追跡が止まる。refFrom/refTo/refKind（参照インデックス）は既にある。
- 目的のカテゴリ一覧や結果に重複が出る。同じ関数に結果が集中する。

## 変更してよいファイル
- js/pinpoint-legacy.js（全体）
- js/program.js（callersOf と、新しい間接呼び出し元インデックス）
- js/goals.js（ランキング・カテゴリ定義・重複排除。オムニボックスの意図判定 API の意味は変えない＝L3 が依存）
- js/analyze.js（間接呼び出し・関数ポインタ参照の記録が必要な場合のみ）
- 新規: js/analysis/pinpoint-evidence-store.js（下の契約どおり）と、そのストアを app に付ける 1 行（app 初期化の場所は js/app.js の
  コンストラクタ付近。ここは L1/L2 の領域外なので 1 行の追加だけ許可）
- Pinpoint 結果から関数を開く箇所で recordPinpointEvidence を呼ぶ必要があれば、その呼び出し 1 か所（ファイル名を報告に書く）
- 新規テスト: tests/issue-bainary-L4-*.test.mjs
## 変更禁止
- js/ui/product-evidence-hardened.js / product-hardened.js（L5）、js/ui/product-base.js（L3/L5/L6）、js/ai/interaction/omnibox.js（L3）、
  js/objc-legacy.js（L1）、cpp/** / wasm/**、package.json

## 証拠ストア契約（L5 がダックタイピングで読む。名前と形を変えない）
app.pinpointEvidence = { get(addrKey), list(), clear() }
addrKey = BigInt アドレスの 10 進文字列。
Entry = { address: bigint, goalId: string|null, query: string, rank: number, score: number, epoch: number,
          reasons: [{ kind: 'string-ref'|'store'|'rmw'|'caller-hop'|'indirect-caller'|'field-name'|'type-fit'|string,
                      text: string, sourceAddress: bigint|null, hop: number, weight: number }] }
目的検索を 1 回実行するたびに clear() してから、上位候補を全部記録する。

## 実装要件
1. 間接呼び出し元（新 API。例 program.indirectCallersOf(target, limit)）。完全性の情報（completeness）を必ず付ける。
   - 関数ポインタ: target の先頭アドレスを参照するデータ／コード参照（refKind でアドレス取得と分かるもの）の持ち主を「アドレスを取った関数」として返す。
   - ObjC: target が IMP であるメソッドの selector を求め、その selref を参照して objc_msgSend 系を呼ぶ関数を返す（候補扱い。確定扱いにしない）。
   - vtable: target を含む vtable を参照する関数（コンストラクタ等）と、同じスロットを blr で呼ぶ関数（分かる範囲で）。
   - 返り値に edgeKind（'direct'|'address-taken'|'objc-selector'|'vtable'）を付ける。
2. 多段展開: 文字列シードから callers を BFS で最大 3〜4 段たどる（直接＋間接）。予算はノード数と時間で切り、超えたら partial と理由コードを出す。
   展開は既存の「1 段・seed あたり 2 件・合計 6 件」制限を置き換える。各段で「store / RMW をする関数」を優先する。
3. ランキング:
   - 文字列を参照するだけで store/RMW がない関数（ログ・表示の中継）は、点数を下げて「経由点」として扱い、その先（呼び出し元側）の書き込み関数を上げる。
     判断は構造で行う（名前で行わない）。
   - 同じ関数は 1 回だけ出す（関数先頭で重複排除）。1 つの関数に根拠が集中しても、上位 10 件のうち同一関数は 1 件。
   - カテゴリ一覧の重複（同じラベル・同じ goalId）をなくす。
4. 各候補の理由を上の契約の reasons に入れる（hop と kind を必ず付ける）。
5. 既存の Pinpoint テスト（tests/ui/issue-2601-pinpoint-architecture-query.mjs、tests/pinpoint-cxx-query-recovery-browser.mjs など）を壊さない。

## 必須の単体テスト（新規）
- 合成プログラム: 文字列 → ログ関数 → 中継 → blr → 書き込み関数 の形で、書き込み関数が上位 3 位以内に入ること。
- 関数ポインタ経由・objc selector 経由・vtable 経由で indirectCallersOf が呼び出し元を返すこと（edgeKind 付き）。
- 予算超過で partial になること。重複が出ないこと。

## 検証コマンド
- node tests/issue-bainary-L4-*.test.mjs
- node scripts/run-quiet-command.mjs --label lint -- npm run lint
- node scripts/run-quiet-command.mjs --label ui -- npm run ui:test
- node scripts/run-quiet-command.mjs --label test -- npm test
- 実機（L0 が main に入った後）: node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test --scenario=pinpoint --out=<scratch>/L4

## 完了条件（全部満たす）
- pinpoint: 全 goal で duplicateAddresses = 0、duplicateCategoryLabels = 0。
- pinpoint: store/RMW 根拠を持つ候補が出る goal では、writeEvidenceCount の合計がベースラインの 2 倍以上、かつ maxHop ≥ 2 の候補がある goal が 1 つ以上。
- pinpoint: 1 goal あたりの実行時間がベースラインの 1.5 倍以下。
- app.pinpointEvidence が契約どおりに動く（単体テストで確認）。
- lint / ui:test / npm test が通る。ハードコーディングがない。

## 完了報告（この形で返す）
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / 計測値（ベースライン → 修正後）/ IMPORTANT FINDINGS / 越境要求 / 登録してほしいテストコマンド
```

---

## L5 — 根拠タブ・概要ステータス・数値の一致

```text
あなたは rhgrive3/hex-ida の実装エージェント（レーン L5：根拠タブ、概要の状態表示、画面間の数値の一致）です。

## 共通ルール（省略禁止）
- ベース: origin/main の最新。作業ブランチ: fix/bainary-L5-evidence-counts。push してドラフト PR を main に出す。
- 行番号はヒント。関数名と grep で現在位置を確かめる。
- ハードコーディング禁止: bainary-test 固有のアドレス・シンボル名・文字列・件数を、製品コード・しきい値・テストの期待値に書かない。
- 根拠の判定（verdict）を UI 側で強めない・弱めない（既存方針）。
- 変更許可リスト外のファイルは編集しない。必要なら報告の「越境要求」に書く。package.json は触らない。
- 既存テストの削除・skip・期待値の緩和は禁止。
- 重いコマンドは `node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>` で実行。

## 背景（確定済みの事実）
- 目的検索から開いた関数でも、根拠タブ（js/ui/product-evidence-hardened.js）は Pinpoint の採点理由を受け取らず「表示できる根拠がありません」になる。
- 概要（js/ui/product-hardened.js）で、役割分類が「まだ分類できません（UNKNOWN）」なのに、解析状態が「確認済み（Confirmed）」と並ぶ。
  2 つは別の軸（分類の確度／解析の完了度）だが、画面がそれを説明していないので矛盾に見える。
- 関数数が画面により 153,492 と 194,906、サイズが 44.3 MB（ファイル全体）と 26.7 MB（実行領域）。種類の説明がない。
  関係箇所: js/ui/product-base.js（isTruncatedWithoutFunctions、buildInitialLandingCard、installAddressBar、renderExplorer の件数）、
  js/ui/panels/file.js（file.functionCount）、js/ui/v6-workbench-bridge.js（summary.functionCount、staged.stages.callgraph.functionCount）。

## 変更してよいファイル
- js/ui/product-evidence-hardened.js（全体）
- js/ui/product-hardened.js の先頭のラベル表〜formatAnalysisStatus、baseClassificationBadge、renderCanonicalFunctionOverview、renderCanonicalClaims のみ
- js/ui/product-base.js の isTruncatedWithoutFunctions、buildInitialLandingCard、installAddressBar 内の関数数表示、renderExplorer 内の件数表示のみ
- js/ui/panels/file.js（全体）
- js/ui/v6-workbench-bridge.js の件数集計部分のみ（summary / staged の functionCount 等）
- js/i18n.js（追記のみ。キーは l5. で始める）
- 新規: js/ui/canonical-counts.js（数値の唯一の出どころ）
- 新規テスト: tests/issue-bainary-L5-*.test.mjs、tests/ui/issue-bainary-L5-*.test.mjs
## 変更禁止
- product-hardened.js の strings 部分（L2）、product-base.js の他の関数（L3/L6）、js/pinpoint-legacy.js・goals.js・program.js（L4）、
  js/analysis/pinpoint-evidence-store.js（L4 が作る。import しない）、cpp/** / wasm/**、package.json

## L4 との契約（import しない。ダックタイピングで読む）
const entry = app.pinpointEvidence?.get?.(address.toString()) ?? null;
Entry = { address, goalId, query, rank, score, epoch, reasons:[{kind, text, sourceAddress, hop, weight}] }
L4 がまだ main に無くても動くように、無いときは今までどおりの表示にする。テストではモックの app.pinpointEvidence を使う。

## 実装要件
1. 根拠タブ:
   - エンジンの根拠（loadEvidencePages）に加えて、entry があれば「目的検索の採点理由（推定）」という別の区画で reasons を出す。
     各行に kind・hop・sourceAddress（押すとそのアドレスへ移動）を出す。バッジは「未確認」系にし、確認済みに見せない。
   - entry.epoch が今の解析世代より古ければ「古い検索結果」と表示する。
   - エンジンの根拠が 0 件でも、採点理由があれば空状態にしない。両方 0 件のときだけ既存の空状態を出す。
2. 概要の状態表示:
   - 「役割の分類」と「解析の完了度」を、別々のラベル付きの行で出す（例:「役割: まだ分類できません」「解析: 完了（役割は未分類）」）。
   - 分類が UNKNOWN のとき、解析状態を無条件の「確認済み」とだけ出さない。formatAnalysisStatus に分類を渡せるようにし、組み合わせで文言を決める。
   - 既存の判定値（completeness / verdict）の意味は変えない。表示だけを直す。
3. 数値の一致:
   - js/ui/canonical-counts.js に、数値を 1 か所で決める関数を作る（例 getCanonicalCounts(app)）。返す項目は種類ごとに分ける:
     functions.discovered（自動検出した関数）、functions.symbolTable（シンボル表の関数）、functions.callGraph（呼び出しグラフのノード）、
     bytes.file（ファイル全体）、bytes.executable（実行可能領域の合計）、bytes.slice（選択中スライス）など。どれも出どころを付ける。
   - 全画面の表示をこの関数経由にし、ラベルに種類を必ず書く（「関数（自動検出）」「ファイルサイズ」「実行可能領域」など）。
     種類の違う数を同じ「関数」「サイズ」ラベルで出さない。
   - 解析が途中なら「途中の値」と分かる表示にする。

## 必須の単体テスト（新規）
- 根拠タブ: モック entry ありで採点理由の区画が出る／なしで従来どおり／古い epoch で「古い」表示。
- 概要: UNKNOWN × complete の組み合わせで、無条件の「確認済み」が出ないこと。
- canonical-counts: 同じ app から、全画面の表示関数が同じ値を受け取ること。

## 検証コマンド
- node tests/issue-bainary-L5-*.test.mjs、node tests/ui/issue-bainary-L5-*.test.mjs、既存の node tests/ui/issue-2519-product-evidence-consumer.test.mjs と node tests/ui/issue-5508-verdict-badge.test.mjs
- node scripts/run-quiet-command.mjs --label lint -- npm run lint
- node scripts/run-quiet-command.mjs --label ui -- npm run ui:test
- node scripts/run-quiet-command.mjs --label test -- npm test
- 実機（L0 が main に入った後。L4 も main に入っていれば evidence も確認）:
  node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test --scenario=evidence,counts --out=<scratch>/L5

## 完了条件（全部満たす）
- counts: conflicts = 0、unlabeledAmbiguous = 0。
- evidence: contradictory = false。
- evidence（L4 が main に入っている場合）: pinpointReasonRows ≥ 1。入っていない場合は、モックでの単体テスト合格をもって代え、そのことを報告に書く。
- lint / ui:test / npm test が通る。ハードコーディングがない。

## 完了報告（この形で返す）
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / 計測値（ベースライン → 修正後）/ IMPORTANT FINDINGS / 越境要求 / 登録してほしいテストコマンド
```

---

## L6 — デコンパイラのフォールバック削減 ＋ プリリュード表示

```text
あなたは rhgrive3/hex-ida の実装エージェント（レーン L6：デコンパイラ出力の品質）です。

## 共通ルール（省略禁止）
- ベース: origin/main の最新。作業ブランチ: fix/bainary-L6-decompiler。push してドラフト PR を main に出す。
- 行番号はヒント。関数名と grep で現在位置を確かめる。
- ハードコーディング禁止: bainary-test 固有のアドレス・シンボル名・文字列・件数を、製品コード・しきい値・テストの期待値に書かない。特定の関数だけ通す分岐を作らない。
- 重い処理は C++20/WASM（wasm/hex_engine.wasm）を正規エンジンとする（docs/HEX_COMPLETION_GOAL.md §1-4）。JS 側に同じ処理を重複実装しない。
- 未対応は捏造せず partial / unknown と構造化理由コードで示す。
- 変更許可リスト外のファイルは編集しない。必要なら報告の「越境要求」に書く。package.json は触らない。
- 既存テストの削除・skip・期待値の緩和は禁止。
- 重いコマンドは `node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>` で実行。

## 背景（確定済みの事実）
- 一部の関数（ObjC クラスメソッドなど）で、正規のデコンパイラから「簡易版（Fallback decompiler）」に落ち、レジスタ直出しの読みにくい出力になる。
  フォールバックの理由文は js/decompile-base.js にある:
  - "Semantic IR covers X/Y Basic Blocks; detached exception regions could not be preserved losslessly, so the isolated faithful fallback was used."
  - "Semantic IR covers X/Y Basic Blocks; disconnected or indirect targets use the isolated faithful fallback."
  - "Semantic IR decompiler fallback: <error>"
  表示用の訳は js/ui/product-base.js の DECOMPILE_WARNING_TEXT。
- 疑似C の先頭に、再コンパイル用の長い typedef プリリュードがそのまま出て読みにくい。
  既にプリリュード折りたたみの仕組みがある（product-base.js の renderFunctionWorkspace 内 preludeLength / ui-prelude-fold-bar / fold-prelude、
  既存テスト tests/ui/prelude-fold.test.mjs）。なぜ初期表示で見えているのか（判定漏れ・条件の誤り・別経路の描画）を突き止める。

## 変更してよいファイル
- cpp/**（デコンパイラ・Semantic IR 関連）
- wasm/hex_engine.wasm、js/core/hex-engine-wasm.js（正規ビルド node scripts/build-wasm.mjs の出力としてのみ。手で編集しない）
- js/decompile-base.js、js/decompiler/**
- js/ui/decompiler-provenance.js
- js/ui/product-base.js の renderFunctionWorkspace 内の疑似C表示（プリリュード関連）と DECOMPILE_WARNING_TEXT のみ
- css/** のプリリュード表示に関わるルールのみ
- scripts/bainary-test-audit.mjs（フォールバック理由の集計を足す場合）
- 新規テスト: tests/issue-bainary-L6-*.test.mjs、cpp/tests/ 配下の新規ネイティブテスト
## 変更禁止
- js/objc-legacy.js / js/apple/**（L1）、js/pinpoint-legacy.js / js/program.js（L4）、product-base.js の他の関数（L3/L5）、
  js/ui/product-hardened.js / product-evidence-hardened.js（L2/L5）、package.json

## 実装要件
1. まず測る: bainary-test から seed 付きで関数を抜き出し（L0 の decompile-sample、または scripts/bainary-test-audit.mjs を拡張）、
   フォールバック理由ごとの件数を出す。上位の理由から順に直す。
2. 主な原因ごとの直し方（実際の原因に合わせて選ぶ。推測で全部やらない）:
   - 「disconnected or indirect targets」: 間接分岐（blr/br のジャンプ表、末尾呼び出し、例外の着地点）で到達できないブロックを、
     到達性の計算に正しく入れる。jump table の復元、tail call の判定、noreturn 呼び出しの扱いを確かめる。
   - 「detached exception regions」: 例外領域（LSDA の landing pad）を Semantic IR で表せるようにするか、表せない部分だけを局所的にフォールバックし、
     関数全体を降格させない（部分フォールバック）。
   - 「Semantic IR decompiler fallback: <error>」: エラーの種類ごとに原因を直す。直せないものは構造化理由コードで partial にする。
3. 降格するときも、出力の先頭にある説明文は、何が理由で、どの範囲が簡易版かを示す（既存の訳表を更新）。
4. プリリュード: 初期表示では折りたたむ（1 行のバーにまとめる）。コピーとエクスポートには従来どおり含める（既存方針）。
   折りたたみが効かない経路（初回描画、ストリーミング更新、別スライス、フォールバック出力）を全部確かめる。
5. C++ を変えたら、ネイティブテスト（ASan/UBSan）を通す。WASM を正規ビルドし、生成物を同じ PR に入れる。再ビルドで差分 0 を確かめる。

## 必須のテスト（新規）
- C++: 間接分岐・例外領域・末尾呼び出しを含む小さな ARM64 関数（合成バイト列）で、Semantic IR が全ブロックを扱い、フォールバックしないこと。
- JS: プリリュードがある出力で、初期表示が折りたたみになり、コピー結果にはプリリュードが含まれること（既存 prelude-fold テストに加えて、フォールバック出力の経路も）。

## 検証コマンド
- node scripts/build-wasm.mjs（その後 git status で生成物の差分を確認。もう一度ビルドして差分 0）
- node scripts/run-quiet-command.mjs --label cpp -- npm run test:cpp-native
- node scripts/run-quiet-command.mjs --label wasm -- npm run wasm-memory:test
- node tests/issue-bainary-L6-*.test.mjs、node tests/ui/prelude-fold.test.mjs
- node scripts/run-quiet-command.mjs --label lint -- npm run lint
- node scripts/run-quiet-command.mjs --label ui -- npm run ui:test
- node scripts/run-quiet-command.mjs --label test -- npm test
- 重い監査は GitHub Actions で: gh api -X POST repos/rhgrive3/hex-ida/actions/workflows/bainary-test-audit.yml/dispatches -f ref=fix/bainary-L6-decompiler -f inputs[count]=500
  （run ID と結論を報告に書く）
- 実機（L0 が main に入った後）: node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test --scenario=decompile-sample --seed=1 --out=<scratch>/L6

## 完了条件（全部満たす）
- decompile-sample（同じ seed）: fallbackCount がベースラインの 1/2 以下、objcClassMethodFallbackCount がベースラインの 1/3 以下。
- decompile-sample: preludeVisibleByDefault = 0。
- bainary-test-audit ワークフローで、新しい不変条件違反が増えていない（ベースラインの run と比べる）。
- ネイティブテスト・wasm-memory・lint・ui:test・npm test が通る。WASM 再ビルド差分 0。ハードコーディングがない。

## 完了報告（この形で返す）
TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / 計測値（ベースライン → 修正後、理由別内訳）/ Actions run ID / IMPORTANT FINDINGS / 越境要求 / 登録してほしいテストコマンド
```

---

## INT — 統合・最終検証

```text
あなたは rhgrive3/hex-ida の統合エージェント（INT）です。レーン L0〜L6 の成果を main に統合し、最終の実機検証まで終わらせます。

## 最初に読む
- docs/lanes/bainary-test-remediation-prompts.md（この文書。§0 の領域所有表と L4→L5 契約）
- docs/HEX_COMPLETION_GOAL.md、docs/ENGINEERING_PROCESS_GUARDRAILS.md（MUST / MUST NOT と完了チェックリスト。生成物の扱い）
- 各レーンの完了報告（TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / 計測値 / 越境要求 / 登録してほしいテストコマンド）

## 作業ブランチ
origin/main の最新から integrate/bainary-remediation を作る。push して PR を main に出す（ドラフトで始め、全条件を満たしたら ready にする）。

## 手順
1. 受け入れ確認（各レーン PR ごと）
   - 報告をうのみにしない。git diff、CHANGED FILES、テスト結果を自分で確かめる。
   - 変更が §0.2 の所有領域の外に出ていないか確かめる。出ていたら、そのレーンに差し戻すか、自分で所有者の意図どおりに直す。
   - ハードコーディング検査: git diff origin/main...<ブランチ> の追加行に、bainary-test 固有のアドレス（16 進の大きな定数）・シンボル名・文字列が無いことを確かめる。
     L0 のベースライン JSON（docs/perf/）以外に固有値があれば差し戻す。
2. マージ順（依存の少ない順）: L0 → L1 → L2 → L3 → L4 → L5 → L6。
   - 同じファイルの別領域どうしの衝突は、両方の変更を残す形で解く。同じ領域の衝突は、所有者の変更を優先し、もう一方の意図を報告に書く。
   - L4 の後に L5 を入れ、app.pinpointEvidence の契約（§0.3）が両方で一致しているかを単体テストと実機で確かめる。
   - L6 の生成物（wasm/hex_engine.wasm、js/core/hex-engine-wasm.js）は、統合後の HEAD で node scripts/build-wasm.mjs をやり直し、差分 0 を確かめる。差分が出たら正規ビルドの結果をコミットする。
3. テスト登録: 各レーンの「登録してほしいテストコマンド」を package.json の適切なスクリプト（ui:test / test / core:test など）に追加する。L0 のプローブは package.json に "perf:bainary" として登録する（CI の必須ゲートにはしない。重いので）。
4. 越境要求を全部処理する。処理しなかったものは、理由を 1 文で書く。
5. 全体ゲート（統合後の HEAD で）:
   - node scripts/run-quiet-command.mjs --label check -- npm run check
   - node scripts/run-quiet-command.mjs --label cpp -- npm run test:cpp-native
   - NODE_OPTIONS=--experimental-global-webcrypto node --test tests/phase6/foundation/capability-truth.test.mjs tests/phase9/foundation/preflight.test.mjs
   - 重いものは GitHub Actions で、push した正確な SHA に対して並列に回す: bainary-test-audit.yml、cpp-native-tests.yml、そのほか PR で必須のワークフロー。
     run ID・結論・成果物を記録する。
6. 最終の実機計測（統合後の HEAD、同じ seed、全シナリオ）:
   node tests/perf/bainary-ux-probe.mjs --binary=/tmp/bainary-test/bainary-test \
     --scenario=load-io,functions-search,strings-scan,xrefs-stress,omnibox-matrix,pinpoint,evidence,counts,decompile-sample --seed=1 --out=<scratch>/final
   docs/perf/bainary-ux-final-<短い SHA>.json / .md として PR に入れる。

## 最終の完了条件（全部満たす。1 つでも欠けたら完了と言わない）
| 項目 | 基準 |
|---|---|
| load-io.abortListenerAdds | ≤ 500（ベースライン 83,873） |
| load-io.abortListenerPeak | ≤ 64（ベースライン 20,715） |
| load-io.readAtCalls | ベースラインの 1/20 以下 |
| load-io.objcReadyMs | ベースラインの 1/5 以下 |
| functions-search.lateSearch | hits > 0、ms ≤ 2,000 |
| strings-scan | continueButtonEffective = true、finalScanned = finalTotal、finalCount > 60,000、heapPeakBytes ≤ ベースライン × 1.5 |
| xrefs-stress | staleErrors = 0、参照のある文字列で emptyResults = 0 |
| omnibox-matrix | inconsistentCount = 0、zeroHitJapaneseCount = 0 |
| pinpoint | duplicateAddresses = 0、duplicateCategoryLabels = 0、writeEvidenceCount 合計 ≥ ベースライン × 2、maxHop ≥ 2 の goal が 1 つ以上 |
| evidence | contradictory = false、pinpointReasonRows ≥ 1 |
| counts | conflicts = 0、unlabeledAmbiguous = 0 |
| decompile-sample | fallbackCount ≤ ベースライン × 0.5、objcClassMethodFallbackCount ≤ ベースライン × 0.33、preludeVisibleByDefault = 0 |
| 先頭スタブ誤命名 | L1 の検査で 0 件 |
| ゲート | npm run check、test:cpp-native、capability-truth/preflight、必須 Actions が全部成功 |
| 生成物 | WASM 再ビルド差分 0 |
| ハードコーディング | 製品コード・テスト期待値に bainary-test 固有値 0 |

基準を満たさない項目があれば、自分で直す（所有レーンの方針に沿って）。どうしても直せないものだけ、具体的な原因を 1 文で書く（「要調査」は不可）。

## 禁止事項
- テストの削除・skip・期待値の緩和、基準値の書き換えで通すこと。
- 他人のブランチの履歴の書き換え。
- bainary-test 固有値のハードコーディング。

## 完了報告（この形で返す）
- 統合 PR の URL と HEAD SHA
- 各レーンのマージ結果（そのまま／修正して取り込み／差し戻し）
- ベースライン → 最終の計測表（上の全項目）
- 実行したゲートと Actions の run ID・結論
- 処理した越境要求と、処理しなかったもの（理由 1 文）
```
