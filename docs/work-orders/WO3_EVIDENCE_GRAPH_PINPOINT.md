# WO-3: 根拠に正直なプログラムグラフと、Pinpoint / Class Tree / RTTI の品質

対象: リード 1 体 + サブエージェント 10 体。期間の目安 3〜4 週。
上位の文書: `docs/HEX_ROADMAP_V3.md`（以下「ロードマップ」）。§0.3、§3〜§6 を先に読むこと。
開始の条件: M0（main が緑、テスト登録表がある）。それまでは調査と設計だけ進めてよい。

---

## 0. あなた（WO-3 リード）への依頼

```text
あなたは rhgrive3/hex-ida の「プログラムグラフ（誰が誰を呼ぶか）」と「Pinpoint（目的の関数を探す）」の責任者（リード）です。
10 体のサブエージェントを使い、この作業書の段 A → B → C → D を完了させてください。

この WO の考え方は 1 つです:
  「確かな事実」と「推測」を、データの中で区別し、最後（UI、AI のツール、Pinpoint の点数）まで区別したまま運ぶ。
  推測を事実として数えない。分からないものは「分からない」と出す（ロードマップ G9）。

最初に読むもの: docs/HEX_ROADMAP_V3.md、docs/HEX_MASTER_ARCHITECTURE.md（不変条件）、
js/program.js、js/evidence.js、js/pinpoint.js、js/pinpoint/*.js、js/analysis/virtual-tree.js、
js/analysis/cocitation-clusters.js、tools/pinpoint/*.mjs、tools/validation/accuracy-*.mjs、
.github/workflows/cross-binary-accuracy.yml。

あなたの持ち物はロードマップ §5 の「WO-3」の行です。
allCallersOf / indirectCallersOf を呼ぶ 11 か所は、他の WO の持ち物でも行単位で触ってよい（持ち主に知らせる）。
```

---

## 1. 今の状態（確認済み）

### 1.1 呼び出しの辺に、確かなものと推測が混ざる

- `js/program.js` の `allCallersOf` / `indirectCallersOf` は、次を同じ「呼び出し元」として返す:
  - 確かなもの: `BL` / `BLR`（解決済み）の直接の呼び出し、`objc_msgSend` で selector とクラスが両方決まったもの。
  - 推測: ObjC の selector の**名前だけ**の一致、vtable の中に関数のアドレスがあるだけ、アドレスを取っただけ（`ADRP+ADD` で関数のアドレスを作った）。
- 利用者（区別していない）: `js/auto.js`、`js/ui/product-base.js`、`js/agent/tools-core.js`（AI のツール。`:408` 付近）、`js/report-legacy.js`、`js/pinpoint/location-function.js`、`js/role.js`、`js/graphview-base.js`、`js/rank.js`、`js/analysis/query/app-adapter.js`、`js/analysis/demand-driven-runtime.js`、`js/analysis/entry-paths.js`。
- 結果: AI は推測の呼び出し元を事実として説明する。グラフの表示も区別しない。

### 1.2 Pinpoint の根拠の型

- `js/pinpoint/location-function.js:854`: `item.edgeKind === 'direct' ? 'fn-callee-match' : 'fn-callee-match'` — 2 つの分岐が**同じ値**。推測の辺も `fn-callee-match` になる。
- `js/evidence.js:377`: `fn-callee-match` は `lr: 2.8, kind: 'fact', id: true`。`:378` の `fn-va-locality-core`（アドレスが近いだけ）も `id: true`（「同一性の根拠」として扱われる）。
- 尤度比（lr）は `tools/pinpoint/fit-evidence.mjs` で当てはめるが、学習とテストのバイナリが分かれていない（同じバイナリで当てはめて同じバイナリで測る）。

### 1.3 その他

- `js/goals.js`（1,720 行）は、目的の言葉 → 関数名の手書きの辞書。新しいアプリで効かない。
- co-citation（`js/analysis/cocitation-clusters.js`）は、呼び出し元が非常に多い関数（`objc_msgSend`、`swift_retain` など）を落とす仕組みが無い。参照 300 万件で同期 5.4 秒（メイン スレッドが止まる）。
- 時計で結果が変わる: Pinpoint の BFS は 250 ms で打ち切り、query-recovery は 15,000 ms（ロードマップ G-CLOCK。止め方は WO-4 の `WorkBudget` に置き換える）。
- Cross-binary accuracy: TsumTsum の pinpoint が 97.5%（下限 100%）で失敗。
- テストの多くが登録されていない（WO-2 の段 C と組む）。
- 評価のバイナリが iOS のアプリ 3 つだけ（BattleCats、TsumTsum、YWP）。

---

## 2. 目標と受け入れ（数字は exact SHA の CI で）

| ID | 目標 | 受け入れ |
|---|---|---|
| T1 | 辺に種類と根拠がある | すべての呼び出しの辺に `kind`（下の表）がある。`proven` でない辺を「呼び出し元」として返す API が 0 |
| T2 | 利用者が区別する | 11 か所すべてが、既定で `proven` だけを使う。推測を使う所は明示的に `{ include: [...] }` を渡し、UI / AI の文に「推測」と出す |
| T3 | Pinpoint の根拠が正直 | 推測の辺から作った根拠は `kind: 'inference'`、`id: false`。`fn-callee-match` は `proven` の辺だけ |
| T4 | 当てはめと評価を分ける | 尤度比を当てはめるバイナリと、評価するバイナリが別（holdout）。評価の数字は holdout だけで出す |
| T5 | 精度 | Cross-binary accuracy が緑（TsumTsum pinpoint 100% を含む）。holdout で top-1 / top-5 / MRR が前より下がらない。**推測を事実として出した割合**（新しい指標）が 0 |
| T6 | 決定的 | 時計で打ち切らない（`WorkBudget`）。同じ入力で 2 回、端末の速さを変えても同じ結果 |
| T7 | 速さ | 参照 300 万件の co-citation が、メイン スレッドを 50 ms 以上止めない（WO-4 の worker で動かすか、作業量で区切って返す） |

### 2.1 辺の種類（T1）

| `kind` | 意味 | 例 |
|---|---|---|
| `direct` | 解決済みの直接の呼び出し | `BL <関数>`、stub を通した外部関数 |
| `indirect-resolved` | 間接の呼び出しで、行き先が 1 つに決まった | `BLR x8` で x8 の値が定数として決まる、ObjC で受け手のクラスと selector が両方決まる |
| `objc-selector-name` | selector の名前が同じだけ | 受け手のクラスが分からない `objc_msgSend` |
| `vtable-slot` | vtable の中にアドレスがある | C++ / Swift の vtable、witness table |
| `address-taken` | アドレスを作っただけ | `ADRP+ADD`、関数ポインタの表 |
| `tail` | 末尾の呼び出し（`B <関数>`） | |

- `proven` = `direct`、`indirect-resolved`、`tail`。他は `candidate`。
- 辺には `evidence: { site, insnAddr, how }` を付ける（どの命令から、どう決めたか）。

---

## 3. 段とレーン

| 段 | 期間 | 中身 |
|---|---|---|
| A | 1 週 | 辺の種類（T1）と API（T2 の土台）。評価の土台（holdout、新しい指標）を先に作る |
| B | 1〜2 週 | 11 か所の利用者を移す（T2）。Pinpoint の根拠を直す（T3）。尤度比の当てはめ直し（T4） |
| C | 2〜3 週 | 時計を作業量に（T6）、co-citation（T7）、TsumTsum 97.5% の原因、vtable / RTTI の取りこぼし |
| D | 3〜4 週 | 評価のバイナリを増やす（iOS 以外）、`goals.js` の辞書を減らす、テストの登録 |

### 3.1 レーン（10 体）

| レーン | 段 | 中身 | 触るファイル |
|---|---|---|---|
| L1 | A | 辺の種類と `evidence`。`program.js` の辺の作り方 | `js/program.js`、辺を作る所（ObjC の解決、vtable の読み取り。持ち主に確認） |
| L2 | A | 新しい API: `callersOf(fn, { include })`、`calleesOf`、`edgesOf`。古い `allCallersOf` / `indirectCallersOf` は、`proven` だけを返す薄い包みにして、使用を数える（後で消す） | `js/program.js` |
| L3 | A | 評価の土台: holdout の分け方、新しい指標（推測を事実として出した割合、根拠ごとの寄与）、評価の出力の形 | `tools/pinpoint/**`、`tools/validation/accuracy-*.mjs`（WO-2 に知らせる） |
| L4 | B | 利用者の移行 1: AI のツール（`js/agent/tools-core.js`）、`js/analysis/query/app-adapter.js`、`js/analysis/demand-driven-runtime.js`、`js/analysis/entry-paths.js` | 各ファイルの該当の行（持ち主に知らせる） |
| L5 | B | 利用者の移行 2: UI（`js/ui/product-base.js`、`js/graphview-base.js`）、`js/report-legacy.js`、`js/auto.js`、`js/role.js`、`js/rank.js` | 同上 |
| L6 | B | Pinpoint の根拠（`location-function.js:854` ほか）、`evidence.js` の `kind` / `id` の見直し | `js/pinpoint/**`、`js/evidence.js` |
| L7 | B | 尤度比の当てはめ直し（holdout、正則化、根拠どうしの相関） | `tools/pinpoint/fit-evidence.mjs`、`js/pinpoint/evidence-table.v2.json` |
| L8 | C | 時計を `WorkBudget` に（Pinpoint の BFS、query-recovery の Pinpoint 側）。co-citation の fan-in の閾値と作業量の区切り | `js/pinpoint/**`、`js/analysis/cocitation-clusters.js`、`js/analysis/va-locality-expander.js` |
| L9 | C | TsumTsum pinpoint 97.5% の原因調べと修正。vtable / RTTI の取りこぼし（`js/analysis/cxx/**`、`virtual-tree.js`） | `js/analysis/cxx/**`、`js/analysis/virtual-tree.js` |
| L10 | D | 評価のバイナリを増やす、`goals.js` を減らす、テストの登録（`tests/registry/wo3.json`） | `tools/pinpoint/**`、`js/goals.js`、`tests/accuracy*`、`tests/pinpoint-*` |

---

## 4. 段 A の仕様

### 4.1 辺（L1）

- 辺を作る所ごとに、上の表の `kind` を付ける。**分からない場合は `candidate` の側に倒す**（事実を作らない）。
- ObjC: 受け手のクラスが決まる条件を書く。例: `self` のメソッドの中の `[self foo]`（クラスは定義のクラスか子クラス。子クラスで上書きがあれば、行き先は 1 つに決まらない → `objc-selector-name` のまま、候補を全部持つ）。`+[Foo alloc]` の後の `init`（受け手のクラスが決まる）。
- vtable: `vtable-slot` は、その vtable のクラスと、スロットの番号を `evidence` に持つ。`BLR` の呼び出し側で、どの vtable のどのスロットかが決まれば `indirect-resolved` にしてよい（クラスの階層の中で上書きが 1 つだけのとき）。
- 決定的: 辺の並びはアドレス順。Map の挿入順に頼らない。

### 4.2 API（L2）

```js
// js/program.js
program.callersOf(fnAddr, { include = ['direct', 'indirect-resolved', 'tail'], budget } = {})
  // → [{ from, kind, evidence }]。include に無い kind は返さない。budget（WorkBudget）が尽きたら
  //    { partial: true, reason: 'budget' } を結果に付ける
program.calleesOf(fnAddr, opts)
program.edgesOf(fnAddr, { direction: 'in' | 'out', include, budget })
program.edgeKinds  // 定数の表
```

- `allCallersOf` / `indirectCallersOf` は、互換のための包み（`proven` だけ）にして、`@deprecated` と使用回数の計測（テストの中で数える）を付ける。段 D の終わりに消す。

### 4.3 評価の土台（L3）

- holdout: バイナリ単位で分ける（関数単位で分けると、同じアプリの似た関数が両側に入る）。今は 3 アプリしか無いので、**1 つを外して当てはめ、外したもので測る**を 3 回（leave-one-binary-out）。D 段で増やす。
- 新しい指標:
  - `fact_from_candidate_rate`: 出力（UI に出す根拠、AI のツールの答え、Pinpoint の根拠）のうち、`candidate` の辺から作ったのに `fact` として出したものの割合。目標 0。
  - 根拠ごとの寄与（その根拠を外したとき、top-1 がどれだけ変わるか）。
- 評価の出力: `tools/pinpoint/report-<sha>.json`（バイナリごと、目的ごと、top-1 / top-5 / MRR、上の指標）。CI の artifact にする。

---

## 5. 段 B の仕様

### 5.1 利用者の移行（L4、L5）

利用者ごとに次を決めて、PR に表で書く:
- 推測の辺が要るか（例: グラフの表示は、推測の辺を点線で出したい。AI のツールは、推測を「推測」と書けば出してよい）。
- 要らないなら既定（`proven` だけ）。
- 要るなら `include` を明示し、出力に種類を運ぶ（UI: 線の種類と凡例。AI のツール: 結果の各行に `kind`、文に「推測（selector の名前が同じ）」）。

AI のツール（`js/agent/tools-core.js`）は特に大事: AI が事実として話すので、`candidate` の行には `confidence: 'candidate'` と理由を付け、ツールの説明文にも「candidate は事実ではない」と書く。

### 5.2 Pinpoint の根拠（L6）

- `location-function.js:854`: `direct` / `indirect-resolved` / `tail` → `fn-callee-match`（fact）。それ以外 → 新しい `fn-callee-candidate`（`kind: 'inference'`、`id: false`、lr は L7 で当てはめる）。
- `fn-va-locality-core` を `id: false` にする（アドレスが近いことは、同一性の根拠ではない）。
- `evidence.js` の全部の行について、`kind` と `id` が本当かを表にして見直す（何を観測したら `fact` と言えるか）。`id: true` は「その根拠だけで関数が特定できる」ものだけ。

### 5.3 尤度比（L7）

- `fit-evidence.mjs` を leave-one-binary-out で回す。
- 根拠どうしの相関（例: `fn-callee-match` と co-citation は同じ辺から来る）を考える。同じ観測から出る根拠は、掛け算で 2 回数えない（グループにして最大値だけ使う、など）。
- 尤度比の上限を決める（1 つの根拠で決まり過ぎない）。
- 結果を `evidence-table.v2.json` に。前の表との差と、holdout の数字を PR に書く。

---

## 6. 段 C の仕様

### 6.1 時計を作業量に（L8）

- Pinpoint の BFS（250 ms）、co-citation、va-locality の打ち切りを、`WorkBudget`（WO-4 が 1 日目に出す。ロードマップ §6.1）の作業量にする。作業量は「訪れた節点の数」「見た辺の数」。
- 尽きたら、結果に `partial: true` と `reason: 'budget'` を付け、UI に「途中まで」と出す（ロードマップ §6.2）。
- 作業量の上限は、今の 250 ms で処理できる量を、遅い端末（iPad）で測って決める（決めた値はコードの定数。時計は使わない）。
- G-CLOCK（WO-4 の道具）で、この範囲の時計の読み取りが 0 になること。

### 6.2 co-citation（L8）

- fan-in の閾値: 呼び出し元が全関数の 1% 以上（または固定値、例 500 以上）の関数は、co-citation の対象から外す。外した関数の一覧と数を結果に付ける。
- 300 万件で、メイン スレッドを 50 ms 以上止めない: 作業量で区切って、`await` で返す（WO-4 の worker で動かせるなら、そちらへ）。

### 6.3 TsumTsum 97.5%（L9）

- `tools/validation/accuracy-pinpoint-shard-worker.mjs` で、失敗した目的を一覧にする。目的ごとに、正解の関数の順位、上位の関数の根拠を出す。
- 原因を分ける: (a) 辺が足りない（vtable / ObjC の解決の取りこぼし）、(b) 根拠の重みの問題（L7 と組む）、(c) 正解のラベルの誤り（ラベルを直すときは、なぜ誤りかを 1 件ずつ書く。**下限を下げない**）。
- vtable / RTTI: `js/analysis/cxx/**` と `virtual-tree.js` で、RTTI（`typeinfo`）から作れるクラスの階層の再現率を測る（正解: シンボル付きのバイナリ。`nm` の `__ZTV` / `__ZTI` から）。

---

## 7. 段 D の仕様（L10）

- 評価のバイナリを増やす: iOS 以外（Android の ARM64 の `.so`、macOS の ARM64 のツール、Linux の ARM64 の ELF）。ライセンスで再配布できないものは、`tools/fetch-large-fixtures.mjs` と同じく、取り方と SHA-256 だけをコミットする（このファイルは WO-5 の持ち物なので、追加を WO-5 に頼む）。シンボル付きのビルドを正解にし、シンボルを消したものを入力にする。
- `goals.js`: 辞書の言葉が、どれだけ Pinpoint の結果に効いているかを測る（辞書を外したときの holdout の数字）。効いていない行を消す。効いている所は、辞書ではなく「根拠」（文字列の参照、API の呼び出し）にする。
- テストを `tests/registry/wo3.json` に全部入れる。

---

## 8. 落とし穴

- **数字を上げるために下限やラベルを変えない**。TsumTsum の 100% の下限を下げるのは、ラベルの誤りを 1 件ずつ示した場合だけ。
- 推測の辺を全部外すと、Pinpoint の再現率が下がる。外すのではなく、**弱い根拠として**残す（`fn-callee-candidate`）。
- 同じアプリの中で当てはめて同じアプリで測ると、数字が良く見える。必ず holdout。
- 決定的: Map / Set の順番、`Object.keys` の順番、浮動小数点の足し算の順番で結果が変わる所がある。並べてから足す。
- 11 か所の利用者は他の WO の持ち物。1 か所の変更は 20 行以内にし、持ち主に知らせる。

---

## 9. WO-3 の受け入れ（全部）

- T1〜T7 が満たされている（§2 の表の数字を、exact SHA の CI の artifact で）。
- `allCallersOf` / `indirectCallersOf` が消えている（または、使う所が 0 で、消す PR が出ている）。
- Cross-binary accuracy が緑。holdout の評価の数字が台帳にある（run ID 付き）。
- G-CLOCK で WO-3 の範囲の時計の読み取りが 0。
- WO-3 のテストが全部 `tests/registry/wo3.json` にある。黙って捨てる `catch` の WO-3 の分が、基準値より減っている。

---

## 10. サブエージェントに渡すヘッダ

```text
あなたは hex-ida のプログラムグラフ / Pinpoint の担当です。リードから 1 つのレーンだけを受け取ります。
- 確かな事実と推測を区別する。分からないものは candidate に倒す。推測を fact と書かない。
- 触ってよいファイルはリードが指定したものだけ。他の WO のファイルは 20 行以内、持ち主に知らせる。
- 時計（Date.now / performance.now / setTimeout の時間）で処理を止めない。js/platform/work-budget.js の WorkBudget を使う。
- 評価は holdout（当てはめに使っていないバイナリ）で。下限やラベルを変えて数字を上げない。
- テストは tests/registry/wo3.json に登録する。確認を消さない・緩めない。
- 報告: コミット SHA、変更したファイル、走らせたコマンドと結果（評価の数字は前と後）、わかっている不足。
```
