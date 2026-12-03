# WO-4: 解析をメイン スレッドから外し、止められ、端末の速さで結果が変わらないようにする

対象: リード 1 体 + サブエージェント 10 体。期間の目安 3〜4 週。
上位の文書: `docs/HEX_ROADMAP_V3.md`（以下「ロードマップ」）。§3、§5、§6 を先に読むこと。
**1 日目の義務**: `js/platform/work-budget.js` を公開する（ロードマップ §6.1 の API）。WO-3 と WO-5 がこれを使う。

---

## 0. あなた（WO-4 リード）への依頼

```text
あなたは rhgrive3/hex-ida の「解析の実行基盤」の責任者（リード）です。
10 体のサブエージェントを使い、この作業書の段 0 → A → B → C を完了させてください。

目標は 4 つです:
  1. 重い解析（WASM の解析、デコンパイル、co-citation、構造解析）を、メイン スレッドではなく worker で動かす。
     iPad の Safari で、画面が 50 ms 以上止まらない。
  2. 解析を止められる（利用者が別の関数に移ったら、前の解析を止める）。止めた後に壊れない。
  3. 結果が端末の速さで変わらない。時間ではなく作業量で止める（WorkBudget）。
  4. 機能を飛ばしたとき、結果が部分的なときに、理由が利用者に見える（ロードマップ §6.2）。

最初に読むもの: docs/HEX_ROADMAP_V3.md、js/backend.js（worker の作り方）、js/platform/worker.js、
js/analysis/wasm-suite.js、js/auto.js、js/analysis/investigation-service.js、js/analysis/query/**、
js/core/wasm-telemetry.js、js/decompile.js の入口（呼び出し方だけ。中身は WO-1）。

あなたの持ち物はロードマップ §5 の「WO-4」の行です。
```

---

## 1. 今の状態（確認済み）

- 時計の読み取り（`Date.now()` / `performance.now()`）: `js/` で約 300 か所、109 ファイル。そのうち**結果を決める**もの（打ち切り、分岐）が約 60 か所。例: Pinpoint の BFS 250 ms、query-recovery 15,000 ms。遅い端末では結果が変わる。
- worker: `js/backend.js:461/468` で `js/platform/worker.js` または `js/worker.js`（12 ファイルの連鎖、WO-2 がまとめる）。他に capstone、il2cpp、diff、x86_64 の semantic-function、dyld-runtime で個別の worker。**WASM のエンジンを持つ worker が無い**ので、`wasm-suite.js` の解析とデコンパイルはメイン スレッドで同期に走る。
- デコンパイルを呼ぶ所: `js/ui/product-base.js`、`js/ui/decompiler-provenance.js`、`js/tools-base.js`、`js/report-legacy.js`、`js/script.js`、`js/ai/tools/registry-base.js`、`js/analysis/query/app-adapter.js`、`js/analysis/semantic-function.js`。どれも同期か、止められない Promise。
- 止める仕組み: `AbortSignal` を最後まで運んでいる所がほとんど無い。WASM の呼び出しは途中で止められない。
- co-citation（参照 300 万件）で 5.4 秒、メイン スレッドが止まる（WO-3 の L8 と組む）。
- 機能を飛ばした理由: `recordFallback()`（`js/core/wasm-telemetry.js:19`）はあるが、UI に一覧が無い。ARM64 の JS への切り替え（`engine: 'js'`、`fallbackReason: 'wasm_rejected'`）も目立たない。
- AI のブラウザのテスト「core reports investigation cost」が null（WO-2 が A 段で調べる。原因が `investigation-service.js` なら WO-4 が直す）。
- OpenJev の relay: `/api/jev/systemone` が `x-hex-ai-capability` を必須にしたのに、`js/analysis/query/jev-advisory.js`（296 / 361 / 422 行）は送らない → サンドボックスの埋め込みで全部 401（#9906。WO-2 から渡される）。

---

## 2. 目標と受け入れ（数字は exact SHA の CI で）

| ID | 目標 | 受け入れ |
|---|---|---|
| P1 | 作業予算 | `js/platform/work-budget.js` が 1 日目に main にある。単体テストつき |
| P2 | エンジンの worker | `js/platform/engine-worker.js` が WASM のエンジンを持ち、解析とデコンパイルを RPC で受ける。メイン スレッドで WASM の重い呼び出し（関数 1 つで 16 ms を超えうるもの）が 0 |
| P3 | 止められる | どの RPC も `AbortSignal` で止められる。止めたら worker の中で作業量の区切りで止まる。WASM の 1 回の呼び出しが長いときは、worker を捨てて作り直す（respawn）。止めた後の次の呼び出しが正しく動く |
| P4 | 決定的 | G-CLOCK: 結果を決める所での時計の読み取りが、基準値から減る方向にだけ動く。WO-4 の持ち物では 0。同じ入力で、CPU を 4 倍遅くしても（Playwright の CPU throttle）結果がバイト一致 |
| P5 | 画面が止まらない | Playwright の long task 計測で、代表の操作（バイナリを開く、関数を選ぶ、Pinpoint、Class Tree、AI のツールの実行）で、50 ms を超える long task が 0（iPad の設定で） |
| P6 | 理由が見える | 結果の `partial` / `reasons[]` と `recordFallback` が、UI の 1 つの場所（「この結果の制限」）に出る。ARM64 の `engine: 'js'` と理由も出る |
| P7 | iPad のメモリ | worker を足しても、メモリの最大が今より 10% 以上増えない（WO-5 と同じ測り方） |

---

## 3. 段とレーン

| 段 | 期間 | 中身 |
|---|---|---|
| 0 | 1 日目 | `work-budget.js` を出す（P1）。G-CLOCK の道具を出す |
| A | 1〜2 週 | エンジンの worker と RPC（P2）。止める仕組み（P3） |
| B | 2〜3 週 | 呼び出し側の移行。構造解析を途中から再開できるように。時計を作業量に（P4） |
| C | 3〜4 週 | 計測（P5、P7）、理由の UI（P6）、OpenJev、investigation cost |

### 3.1 レーン（10 体）

| レーン | 段 | 中身 | 触るファイル |
|---|---|---|---|
| L1 | 0 | `work-budget.js` と単体テスト | `js/platform/work-budget.js`、`tests/platform/work-budget.test.mjs` |
| L2 | 0→B | G-CLOCK の道具（`tools/validation/no-clock-decisions.mjs`）と基準値、WO-4 の持ち物の時計を作業量に | 同、`js/analysis/query/**`、`js/auto.js` |
| L3 | A | エンジンの worker と RPC の土台（メッセージの形、ID、エラー、転送） | `js/platform/engine-worker.js`、`js/platform/engine-worker-client.js` |
| L4 | A | 止める仕組み（AbortSignal、作業量の区切り、respawn） | 同上（L3 と組む。ファイルを分ける: `engine-worker-abort.js`） |
| L5 | A→B | `wasm-suite.js` を worker の中で動かす。メイン スレッドの側は client を呼ぶだけに | `js/analysis/wasm-suite.js`、`js/analysis/wasm-*.js`（`wasm-input-builder.js` を除く） |
| L6 | B | デコンパイルの呼び出し側の移行（8 か所） | `js/ui/product-base.js` の呼び出し部分、`js/ui/decompiler-provenance.js`、`js/tools-base.js`、`js/report-legacy.js`、`js/script.js`、`js/ai/tools/registry-base.js` の該当の行、`js/analysis/query/app-adapter.js`、`js/analysis/semantic-function.js` の該当の行 |
| L7 | B | 構造解析を途中から再開（作業量で区切り、状態を保存して続きから） | `js/auto.js`、`js/analysis/investigation-service.js` |
| L8 | C | Playwright の long task の計測と CPU throttle の決定性のテスト | `tests/perf/long-task*.mjs`（WO-2 の登録表 `wo4.json`） |
| L9 | C | 理由の UI（P6） | `js/ui/` の新しい部品（レイアウトは WO-2 に確認）、`js/core/wasm-telemetry.js` |
| L10 | C | OpenJev の relay（401）、investigation cost（null）、iPad のメモリ（P7） | `js/analysis/query/jev-advisory.js`、`js/analysis/investigation-service.js` |

---

## 4. 段 0 の仕様

### 4.1 `work-budget.js`（L1。ロードマップ §6.1 と同じ）

```js
export class AbortError extends Error { constructor(reason) { super('aborted'); this.name = 'AbortError'; this.reason = reason; } }

export class WorkBudget {
  constructor({ units = Infinity, signal = null } = {})
  spend(n = 1)        // used += n。signal が中断なら throw new AbortError(signal.reason)。used > units なら false、それ以外 true
  get exhausted()     // used >= units
  get used()
  get remaining()
  child(units)        // 親の残りと units の小さい方を上限にする子。子の spend は親にも数える。signal は親と同じ
  throwIfAborted()
  toJSON()            // { units, used, exhausted }（結果に付けて報告するため）
}
export const UNLIMITED = Object.freeze(new WorkBudget());
```

- 時計を一切読まない。テスト: 上限ちょうど、子の上限、親が尽きたら子も尽きる、中断、`toJSON`。
- 「遅い」と報告したいときは、別の `js/platform/slow-report.js` で時間を測ってログに出すだけ（結果を変えない）。

### 4.2 G-CLOCK（L2）

- `tools/validation/no-clock-decisions.mjs`: `js/**` の `Date.now()`、`performance.now()`、`new Date()`、`setTimeout(..., n)` の n が定数のもの、を探す。各読み取りを、結果を決める（比べて分岐する、ループを止める）か、報告だけ（ログ、計測の値）かで分ける。分け方: 読み取った値が `if` / `while` / `for` の条件、`return` の値、結果のオブジェクトに入るか（データの流れを 1 関数の中で追う簡単な解析）。分からないものは「決める」に数える。
- 基準値: `tools/validation/clock-decisions-baseline.json`（持ち主ごと）。増えたら失敗。`npm run check` に入れる（WO-2 に頼む）。
- 例外: UI のアニメーション、デバウンス（利用者の入力を待つ）は、`// clock-ok: <理由>` の印で外す。印の数も数えて報告する。

---

## 5. 段 A の仕様

### 5.1 RPC（L3）

```js
// メイン スレッド
const engine = createEngineClient({ maxWorkers: 1 });  // 最初は 1。P7 を見て 2 まで
const r = await engine.call('decompile', { fnAddr, arch, flags }, { signal, budgetUnits });
// r = { ok: true, value, budget: {units, used, exhausted}, reasons: [] } | { ok: false, error: {code, message, reason} }

// worker
registerHandler('decompile', async (args, { budget, signal, port }) => { ... });
```

- メッセージ: `{ id, method, args, budgetUnits }` → `{ id, ok, value | error, budget, reasons }`。
- バイナリのバイト列は、worker に**1 回だけ**渡す（`transfer` か、共有の Blob。WO-5 の ImageStore / RangeReader と相談。大きなバイナリを worker ごとにコピーしない）。
- WASM のモジュールは worker の中で 1 回だけコンパイルする（`WebAssembly.compile` の結果を使い回す）。
- エラー: worker の中の例外は `{ code: 'internal', message }` にして返す。黙って捨てない（G-SILENT）。

### 5.2 止める（L4）

- 作業量の区切り: worker の中のループは、`budget.spend()` を呼ぶたびに中断を見る。中断は、メイン スレッドから `{ type: 'abort', id }` のメッセージで伝え、worker の中の `AbortController` を止める。
- WASM の 1 回の呼び出しは途中で止められない。そこで:
  1. WASM の呼び出しを小さくする（関数ごと、段ごと）。
  2. それでも長い呼び出しの最中に中断が来て、決めた作業量（呼び出しの前に見積もる）を超えたら、worker を `terminate()` して作り直す（respawn）。作り直しの間の呼び出しは待たせる。
- 止めた後のテスト: 1,000 回「呼ぶ → すぐ止める」を繰り返し、最後の呼び出しが正しい結果を返す。メモリが増え続けない。

---

## 6. 段 B の仕様

### 6.1 呼び出し側の移行（L6）

- 8 か所それぞれで、呼び出しを `engine.call('decompile', ...)` に置き換え、`signal` を渡す（利用者が別の関数を選んだら止める）。
- 結果の形（`engine`、`fallbackReason`、`loss_flags`、`partial`、`reasons`）を、そのまま UI まで運ぶ。
- `js/decompile.js` の中身は WO-1 の持ち物。WO-4 は `js/decompile.js` を worker の中で呼ぶだけ。WO-1 が `decompile.js` の出力の形を変えるときは、WO-4 に知らせる。

### 6.2 構造解析を途中から（L7）

- `js/auto.js` と `investigation-service.js` の長い処理を、段（関数の一覧 → 呼び出しの辺 → ObjC / Swift のメタデータ → クラスの階層 → …）に分け、各段の状態を保存できるようにする（`toJSON` / `fromJSON`）。
- 作業量が尽きたら、保存して `partial` で返す。次に呼ばれたら続きから。
- 決定性: 「一気に最後まで」と「区切って続きから」の結果がバイト一致（テスト）。

### 6.3 時計を作業量に（L2）

- WO-4 の持ち物の時計の読み取り（query-recovery の 15,000 ms など）を全部 `WorkBudget` に。作業量の上限は、今の時間の上限で iPad が処理できる量を測って決める。
- 他の WO の持ち物（Pinpoint は WO-3）は、持ち主が直す。L2 は数字を出して各 WO に渡す。

---

## 7. 段 C の仕様

### 7.1 計測（L8）

- `tests/perf/long-task.spec.mjs`（Playwright）: `PerformanceObserver({ type: 'longtask' })` で 50 ms を超える long task を数える。操作: バイナリを開く（中くらいのバイナリ）、関数を選ぶ（10 回）、Pinpoint、Class Tree、AI のツール（モデルの呼び出しは偽物にする）。iPad の設定（`devices['iPad Pro 11']`）。
- 決定性: 同じ操作を、CPU throttle なしと 4 倍（CDP の `Emulation.setCPUThrottlingRate`）で行い、結果（Pinpoint の順位、デコンパイルの出力、Class Tree）がバイト一致。
- どちらも CI の `browser` lane（WO-2 の登録表）に入れる。

### 7.2 理由の UI（L9）

- 結果の `partial` / `reasons[]`、`recordFallback` の記録、デコンパイルの `engine` / `fallbackReason` / `loss_flags` を、1 つの部品「この結果の制限」に出す。理由コードごとに短い説明（日本語と英語）を表に持つ。
- 表示の場所とレイアウトは WO-2（`css/**`、`js/ui/**` のレイアウト）に確認する。phone layout のテストを壊さない。

### 7.3 OpenJev と investigation cost（L10）

- OpenJev: `jev-advisory.js` から `x-hex-ai-capability` を送る（その値をどこから得るかは、サーバー側の `worker-entry` のコードを読んで決める）。または relay の経路を capability の対象から外す。**安全側**を選ぶ: capability を送る方。サンドボックスの埋め込み（`location.origin === 'null'`）でのテストを足す。
- investigation cost が null: `investigation-service.js` の計算の経路を追い、WO-2 の A 段の結果と合わせて直す。

### 7.4 iPad のメモリ（L10）

- worker を足した前と後で、Playwright（Chromium の `performance.memory` と CDP の `HeapProfiler`、WebKit では測れる範囲）でメモリの最大を測る。WO-5 の測り方と同じにする。
- 増えるなら、バイト列の共有（5.1）、WASM のメモリの上限、worker の数を見直す。

---

## 8. 落とし穴

- worker に移すと、メイン スレッドのオブジェクト（DOM、大きな Map）に触れない。`postMessage` で大きなオブジェクトを送ると、構造化複製（structured clone）でコピーされて遅い。送るのは ID と小さな結果だけ。大きなものは `transfer`。
- iOS の Safari では、module worker と `SharedArrayBuffer` に制限がある（COOP / COEP が要る）。`SharedArrayBuffer` に頼らない設計にする。
- ユーザースクリプトの中（chatgpt.com のサンドボックス）では、worker の作り方が違う（Blob URL、CSP）。`js/sandbox.js:638` の作り方を読み、埋め込みでも動くことを `embed-browser` で確かめる。
- respawn すると、worker の中の状態（キャッシュ）が消える。正しさに必要な状態はメイン スレッドか、作り直せる形で持つ。
- 時計を作業量に変えると、遅い端末では今より時間がかかる（今は時間で切っていたので）。P5（画面が止まらない）は worker で守る。作業量の上限は、UI の「途中まで」と合わせて決める。

---

## 9. WO-4 の受け入れ（全部）

- P1〜P7 が満たされている（exact SHA の CI の run ID を台帳に）。
- G-CLOCK が `npm run check` に入っている。WO-4 の持ち物で、結果を決める時計の読み取りが 0。
- デコンパイルと `wasm-suite.js` の解析が、メイン スレッドで走らない（テストで確かめる: メイン スレッドで WASM のエンジンの export を呼んだら失敗するフラグ）。
- WO-4 のテストが全部 `tests/registry/wo4.json` にある。黙って捨てる `catch` の WO-4 の分が基準値より減っている。

---

## 10. サブエージェントに渡すヘッダ

```text
あなたは hex-ida の解析の実行基盤（worker、止める仕組み、作業予算）の担当です。リードから 1 つのレーンだけを受け取ります。
- 時計で処理を止めない。js/platform/work-budget.js の WorkBudget を使う。時間は報告だけに使う。
- AbortSignal を最後まで運ぶ。止めた後に状態が壊れないことをテストで示す。
- 大きなバイト列を postMessage でコピーしない。transfer か共有を使う。SharedArrayBuffer に頼らない。
- 触ってよいファイルはリードが指定したものだけ。デコンパイラの中身（js/decompile.js の中、cpp/**）は WO-1 の持ち物。
- 結果の partial / reasons / engine / fallbackReason を UI まで運ぶ。黙って捨てない。
- テストは tests/registry/wo4.json に登録する。確認を消さない・緩めない。
- 報告: コミット SHA、変更したファイル、走らせたコマンドと結果（long task の数、メモリ、throttle の一致）、わかっている不足。
```
