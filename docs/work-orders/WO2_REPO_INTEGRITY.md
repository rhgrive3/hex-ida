# WO-2: リポジトリの信頼性（main を緑に、テストを全部走らせる、ゲームできない品質ゲート）

対象: リード 1 体 + サブエージェント 10 体。期間の目安 2〜3 週（最初の 2〜3 日で M0）。
上位の文書: `docs/HEX_ROADMAP_V3.md`（以下「ロードマップ」）。§0、§1、§3〜§6 を先に読むこと。
WO-2 は**他の 4 つの WO の土台**です。テスト登録表、ゲート、統合列車（生成物のコミット）を、他の WO が使えるように**最初に**出してください。

---

## 0. あなた（WO-2 リード）への依頼

```text
あなたは rhgrive3/hex-ida のリポジトリの信頼性の責任者（リード）です。
10 体のサブエージェントを使い、この作業書の段 A → B → C → D を完了させてください。

目標は 3 つです:
  1. main を緑にして、緑のままにする（赤い main を普通にしない仕組み）。
  2. 書いたテストが必ず走る（登録されていないテストをゼロにする）。
  3. 品質ゲートを「書き換えれば通る」ものから「数字と run ID で機械的に確かめる」ものにする。

最初に読むもの: docs/HEX_ROADMAP_V3.md、docs/ENGINEERING_PROCESS_GUARDRAILS.md、
docs/ARCH_CONSOLIDATION_LEDGER.md、.github/workflows/{pr-fast-gate,invariant-gates,ui-regression,
cpp-native-tests,cross-binary-accuracy,userscript-host,generated-sync}.yml、package.json の scripts。

あなたの持ち物はロードマップ §5 の「WO-2」の行です。
他の WO のファイル（デコンパイラ、Pinpoint、解析の実行基盤、読み込み）は、直す必要があっても
持ち主のリードに頼みます。ただし main を緑にするための 20 行以内の修正は、持ち主に知らせて自分で入れてよい。
```

---

## 1. 今の状態（確認済み）

### 1.1 main の CI（`67115b1b1`）

| チェック | 状態 | 原因（監査で確認） | 入った PR |
|---|---|---|---|
| UI regression（chromium / webkit） | 直近 30 回すべて失敗 | phone layout: 「pseudocode starts in the upper part」「toolbar single row」「More menu inside viewport」 | #9904 の時点で既に赤。toolbar と More menu は #9906 で初めて見える（たぶん #9906） |
| AI browser | 失敗 | 「agent turn completes through core planner」が error、「core reports investigation cost」が null | #9904 以前から |
| browser-matrix | 失敗 | スクリーンショットが 0 件（上の失敗の結果） | — |
| embed-browser | 失敗 | ユーザースクリプトの実行部が 34,625,583 バイトで、上限 32 MiB（`js/userscript/chatgpt-sandbox-host.js:27`）を超える | #9869 |
| userscript | 失敗 | テンプレートが古い（`userscript:build` で buildId が進み、`userscript/hex.user.template.js` と `release-version.json` が変わる） | #9898 / #9909 の統合 |
| sync | 失敗 | `refusing to discard local-only source commits before reset: README.md` | 前から |
| exact-candidate / exact-nonphysical-closure | 失敗 | `stage1-release-blocked: A2, A4, A5, A7` | 前から |
| Invariant Gates | 直近 25 回の push で緑なし | 内訳を A-1 で調べる | — |
| Cross-binary accuracy | 失敗 | TsumTsum pinpoint 97.5%（下限 100%）。**中身は WO-3**。WO-2 は CI の配線だけ | — |
| ida-supremacy-bench | 10/10 シャードがタイムアウト | `js/semantics/memoryssa/build.js` の指数的な計算（#9906）。修正 PR #9910 は未マージ | #9906 |
| check-phase45 / check-analysis-proof | 失敗 | 調べていない | — |
| pr-fast-gate | 10 回中 9 回失敗 | 内訳を A-1 で調べる | — |
| golden `--verify` | 失敗（2 関数）。**どの CI にも入っていない** | #9902 の統合で W1 が出力を変えた。中身は WO-1（R 段で `6ab8cfd1` の記録に戻る） | #9902 |

### 1.2 テストの登録

- `tests/*.test.mjs` 718 件のうち 568 件が、`package.json` のどのスクリプトからもワークフローからも呼ばれない（ロードマップ §8 の `auditD/unref_top.txt`）。
- 例: `tests/audit-fix-lane02..10.test.mjs`（170 件。手で走らせると全部通る）、`tests/decompiler/ir-shadow-gate.test.mjs`（golden の `--verify` を走らせる。2/4 失敗）。
- `npm test` は `tests/audit-track-*` だけを走らせる。

### 1.3 ゲームできるゲート

- golden: `--update` で記録を書き換えれば `--verify` は通る（WO-1 が G-GOLDEN を作る。WO-2 は配線）。
- テストの確認の数を見ない: #9903 で general emitter のテストは 536 → 16 件になった。
- ABI のベクタが実装から作られる（#9906 の A03-03。WO-1 が直す）。
- 台帳: 「PASS」に run ID が無いか、その run は失敗（12 個の SHA すべてで Invariant Gates と accuracy が失敗）。「13 pass, 2 skipped」は根拠が無い。
- 生成物: WASM だけをコミットし、ユーザースクリプトを作り直さない PR がある。WASM を作り直して比べる CI が無い（WASM の出どころが確かめられない）。
- 重いゲート（Invariant Gates、UI regression、Stage 1/2）はマージの**後**にだけ走る。
- 黙って捨てる `catch` は約 1,011 個。`tools/validation/no-silent-catch.mjs` は CI に無く、main で +13 の失敗。
- 作業用のディレクトリ `.tmp-lane1-cpp-L3Q1V4/` がコミットされている。

### 1.4 その他

- `js/userscript/loader.js:64` 付近の `isAllowedEmbedFrame()` が、親の origin が分からないとき `return true`（#9906 で入った）。
- `js/worker*.js` が 11 ファイルの連鎖（`worker-legacy.js` → `worker-fixes.js` → `worker-*-fix.js`。未使用だった `worker-fixes-base.js` は削除済み）。
- `js/{dataflow,objc,report,types}-legacy.js`、`js/legacy-stack-compat-repair.js` が残る。
- `js/ui/patch-studio-model.js` が命令の名前（mnemonic）を文字列で解析する（WASM の命令の情報を使うべき）。
- MASTER / `docs/ABI.md` / `PROGRESS.md` の数字（export 数、WASM のサイズ、テスト数）が手書きで、実物とずれる。

---

## 2. 段とレーン

| 段 | 期間 | 中身 |
|---|---|---|
| A | 1〜3 日 | main を緑にする。ゲートの土台（テスト登録表、統合列車）を他の WO に渡す |
| B | 3〜7 日 | ゲームできないゲート（G-ORDER、G-EVIDENCE、G-STRENGTH、G-REGISTERED、G-GENERATED、G-RED-FREEZE、G-SILENT）を PR の前に走らせる |
| C | 1〜2 週 | 登録されていない 568 件を全部、登録表に入れる（直す・移す・消すの判断つき）。重いゲートを PR の前に |
| D | 2〜3 週 | 古いコードの整理（worker の連鎖、legacy、patch-studio）、生成する文書の数字、台帳の修理 |

### 2.1 レーン（10 体）

| レーン | 段 | 中身 | 触るファイル |
|---|---|---|---|
| L1 | A | UI regression の phone layout 3 件 | `css/**`、`index.html`、`js/ui/**` のレイアウト、`tests/ui-*` |
| L2 | A | AI browser の 2 件（agent turn、investigation cost） | `tests/ai-browser*`。原因が `js/ai/**` なら最小の修正 |
| L3 | A | embed-browser（32 MiB）、userscript、sync | `scripts/build-userscript.mjs`、`js/userscript/**`、`userscript/*` |
| L4 | A | Invariant Gates と pr-fast-gate の内訳と修正、ida-supremacy（#9910 の確認とマージ）、check-phase45 / check-analysis-proof | `tools/validation/**`、`.github/workflows/**` |
| L5 | A→B | テスト登録表と G-REGISTERED、G-STRENGTH | `tests/registry/**`、`tools/validation/test-registry*.mjs`、`tools/validation/assert-strength.mjs` |
| L6 | B | G-ORDER、G-EVIDENCE、台帳の修理 | `tools/validation/{phase-order,ledger-evidence}.mjs`、`docs/ARCH_CONSOLIDATION_LEDGER.md` |
| L7 | B | 統合列車と G-GENERATED、WASM の再現ビルド | `.github/workflows/generated-*.yml`、`tools/validation/generated-output-policy.mjs`、`scripts/build-wasm.mjs`（再現のための設定だけ） |
| L8 | B | G-RED-FREEZE、重いゲートを `pull_request` に、必須チェック | `.github/workflows/**` |
| L9 | B→C | G-SILENT の道具と持ち主ごとの基準値、WO-2 の持ち物の burn-down | `tools/validation/no-silent-catch.mjs`、`tools/validation/silent-catch-baseline.*.json` |
| L10 | C→D | 登録されていないテストの仕分け（L5 と組む）、legacy の整理、patch-studio、生成する文書の数字 | 各所（持ち主に知らせる） |

---

## 3. 段 A: main を緑にする（M0）

### 3.1 進め方

1. **L4 が最初の 2 時間で表を作る**: main の最新の SHA の全チェックについて、`gh api repos/rhgrive3/hex-ida/commits/<sha>/check-runs?per_page=100` から、名前、結論、失敗したステップ、失敗の最初の 30 行。`docs/work-orders/state/main-red-<sha>.md` に置く（ここはリードの作業メモ。コミットしてよい）。
2. 失敗ごとに: (a) 原因の PR を `git bisect` か、過去の run の結論で特定。(b) 「直す」「テストの期待が間違い（直す理由を書く）」「その環境で走れない（理由コードで skip し、別の場所で走らせる）」のどれかに分ける。**期待を緩めて緑にしない**（緩めるなら、その確認が何を守っていたかと、代わりに何が守るかを書く）。
3. ロードマップ D-6（G-RED-FREEZE）を、段 B を待たずに**運用で**すぐ始める: main が緑になるまで、`fix-main` の PR だけをマージする。他の WO のリードに知らせる。

### 3.2 個別の指示

- **L1 phone layout**: Playwright の iPhone の設定（`devices['iPhone 14']` など、テストの設定に合わせる）で、3 件をローカルで再現する。スクリーンショットを撮り（自分で見るだけなので deviceScaleFactor 1）、どの CSS の規則が効いているかを見る。#9904 と #9906 の `css/` と `js/ui/` の差分を先に読む。
- **L2 AI browser**: 「agent turn completes through core planner」のエラーの全文と、「investigation cost」が null になる経路を追う。`js/ai/**` の中で 20 行を超える修正が要るなら、原因と修正案を書いて止める（持ち主は WO-4 の `investigation-service.js` の可能性がある）。
- **L3 32 MiB**: 選択肢は 2 つ。
  - (a) 実行部を小さくする: 3.96 MB の base64 の WASM のコピーが 2 つ入っていないか（`js/core/hex-engine-wasm.js` と別の埋め込み）を確かめ、1 つにする。#9869 の `ida-style.js` の +10,000 行については WO-1 と実際のバンドルサイズ・性能への影響を調査する（行数制限は廃止済み）。
  - (b) `MAX_RUNTIME_BYTES` を上げる。上げるなら、iPad Safari のメモリで実行部を読み込めることを確かめ、新しい上限と理由を `docs/` に書く。
  - **(a) を先に試す**。(a) で 32 MiB 未満にできなければ (b)。どちらでも、`tools/validation/` に「実行部の大きさが上限の 95% を超えたら失敗」のゲートを足す。
- **L3 userscript / sync**: `npm run userscript:build` の結果をコミットする（統合列車の最初の PR）。`sync` の README.md の件は、そのジョブが何を守っているかを読んでから直す。
- **L4 ida-supremacy**: PR #9910 の差分を読み、`stackDerivedValueIds` の循環の扱いが正しいか（循環の中で `false` を覚えない理由と、覚えないと指数的になる理由）を確かめる。正しければマージを持ち主に頼む。exact SHA で `ida-supremacy-bench` を走らせ、時間で止まらないことを確かめる。c2 / c3 / c5 / c6 の数字は、**#9906 で測り方（`CAST_RE`、`REGISTER_LEAK_RE`）が変わった**ので、前と比べない。新しい測り方での値を「新しい基準の出発点」として台帳に書く。
- **L4 exact-candidate（A2 / A4 / A5 / A7）**: これは前からの「出荷を止める条件」。内容を一覧にし、どの WO の仕事かを書く。緑にするために条件を外してはいけない。
- **作業用ディレクトリ** `.tmp-lane1-cpp-L3Q1V4/` を消し、`.gitignore` に `.tmp-*/` を足す。
- **loader の `return true`**: 親の origin が分からないときは**拒否**にする（安全側）。Safari / Firefox の埋め込みが壊れないかを、`tests/` の埋め込みのテストと、`embed-browser` で確かめる。壊れるなら、代わりの確かめ方（`postMessage` で親から origin を受け取って確かめるなど）を入れる。

### 3.3 A の受け入れ

- main の最新の SHA で、必須チェック（下の一覧）が全部緑。run ID を台帳に書く。
  - C++ Native Tests、Invariant Gates、UI regression、AI browser、embed-browser、userscript、pr-fast-gate。
  - Cross-binary accuracy は WO-3 の仕事なので、A では「失敗の理由が TsumTsum pinpoint だけ」であることを確かめれば良い。
  - exact-candidate は前からの条件なので、A では一覧と持ち主の割り当てがあれば良い。
- 期待を緩めた確認は 0 件。緩めた場合は 1 件ずつ理由が台帳にある。

---

## 4. 段 A の後半〜B: 他の WO への土台

### 4.1 テスト登録表（L5、1 日目に形だけ出す）

```json
// tests/registry/wo1.json（wo1〜wo5 と common）
{
  "owner": "WO-1",
  "tests": [
    { "path": "tests/decompiler/ir-shadow-gate.test.mjs", "runner": "node-test", "lane": "pr-fast" },
    { "path": "cpp/tests/test_ir_c_backend_native.cpp", "runner": "cpp-native", "lane": "cpp-native" },
    { "path": "tests/public-benchmark/reexec-harness.test.mjs", "runner": "node-test", "lane": "nightly",
      "needs": ["fixtures:large"] }
  ]
}
```

- `lane`: `pr-fast`（PR ごと、合計 10 分以内）、`pr-full`（PR ごと、並列のシャード）、`cpp-native`、`browser`、`nightly`（main で毎日 + 手動）。
- `needs`: 前提（`fixtures:large`、`wasm-build`、`clang`、`playwright`）。前提が無い環境では**理由コード付きで skip**し、その lane のどこかで必ず走ることを G-REGISTERED が確かめる。
- 実行: `node tools/validation/run-registry.mjs --lane pr-fast [--shard i/n]`。出力は静かに（`scripts/run-quiet-command.mjs` と同じ形: 失敗の末尾だけ）。
- `package.json` の `test` と `check` は、最終的にこの実行器を呼ぶだけにする（段 C の終わり）。

### 4.2 G-REGISTERED（L5）

- `tools/validation/test-registry-check.mjs`: リポジトリの `**/*.test.mjs`、`cpp/tests/*_native.cpp`、`tests/**/*.mjs` のうちテストのもの（`node:test` を import するか、`assert` を使うもの）が、どれかの登録表に**ちょうど 1 回**あること。登録表にあってファイルが無いものも失敗。
- I-03: 新規の `knownFailing` は原則禁止。検証済みの修正ごとに registry の例外と `tools/validation/known-failing-baseline.json` の同じパスを一緒に削除し、例外は減らすだけとする。PR ではベースコミットとも照合するため、基準ファイルの書き換えで例外を追加できない。既存の期限・所有者要件は変更しない。
- 段 B では「新しく増えた未登録」だけを失敗にする（基準値 568 から増えない）。段 C の終わりに基準値を 0 にする。

### 4.3 G-STRENGTH（L5）

- `tools/validation/assert-strength.mjs`: ファイルごとに、確認の数（JS: `assert.*(`、`expect(`、`t.assert`。C++: `CHECK(`、`REQUIRE(`、`EXPECT_`）を数え、`tools/validation/assert-strength-baseline.json` と比べる。
- 減ったら失敗。ただし、消えた確認の数以上の `MIGRATED-FROM: <元のファイル>:<行>` の印が、別のテストのファイルに同じ PR で増えていれば通す。
- ファイルを消した場合も同じ（消したファイルの確認の数を、移した先で示す）。
- `skip`、`todo`、`if (false)`、`return;` で始まるテスト本体、`|| true` を数えて、増えたら失敗。

### 4.4 統合列車（L7）と G-GENERATED

- 生成物: `wasm/hex_engine.wasm`、`js/core/hex-engine-wasm.js`、`userscript/*`、`MANIFEST.json`、`docs/generated/**`（D 段で作る）。
- ルール:
  1. 生成物を変えてよいのは、`generated-train` ラベルの PR だけ。その PR は、ソースの変更を含まない（生成し直しだけ）。
  2. その PR では、CI が**同じソースから作り直して**バイト一致を確かめる。WASM の再現ビルドのため、`wasm-opt` の版、clang の版、ビルドのフラグを固定する（`scripts/build-wasm.mjs` に版の確認を足す）。
  3. WASM が変わったら、`js/core/hex-engine-wasm.js` の base64 と `userscript/*` と `MANIFEST.json` も変わっていること。
- 列車の回し方: 1 日 2 回（または WO のリードが頼んだとき）、L7 が main の最新でまとめて作り直し、PR を出す。WO-1 の R 段だけは、WO-1 のリードと組んで、ソースと生成物を 1 つの PR にする（ロードマップ §3 の例外）。
- `tools/validation/generated-output-policy.mjs` を広げる（今あるものを読んでから）。

### 4.5 G-ORDER と G-EVIDENCE（L6）

- 台帳の形を機械で読めるようにする: `docs/ARCH_CONSOLIDATION_LEDGER.md` の表に加えて、`docs/ledger/phases.json`:
  ```json
  { "phases": [
    { "id": "WO1-R", "requires": [], "status": "done",
      "evidence": [{ "sha": "<40 桁>", "workflow": "cpp-native-tests.yml", "run_id": 123, "conclusion": "success" }] },
    { "id": "WO1-C", "requires": ["WO1-R", "WO1-Q", "WO1-F", "WO1-S"], "status": "in_progress", "evidence": [] }
  ]}
  ```
- **G-ORDER**（`tools/validation/phase-order.mjs`）: PR のタイトルか本文に `Phase: <id>` があれば、`requires` の全部が `done` で、その `evidence` が全部本物（下）でなければ失敗。
- **G-EVIDENCE**（`tools/validation/ledger-evidence.mjs`）: `evidence` の各行を `gh api repos/{owner}/{repo}/actions/runs/{run_id}` で確かめる（`head_sha` が一致、`conclusion == success`、`path` が一致）。Markdown の台帳で「PASS」と書いた行は、`phases.json` の行に対応していること。
- **台帳の修理**: 今の台帳の「PASS」の行を、実際の run の結論に書き直す。「13 pass, 2 skipped」を消す。gzip の数字に「zlib の版で ±0.5%」と書く。

### 4.6 G-RED-FREEZE と重いゲート（L8）

- `pull_request` でも Invariant Gates、UI regression（シャード）、C++ Native Tests（sanitize 込み）、Cross-binary accuracy（PR 用の短い版）を走らせ、**必須チェック**にする（ブランチ保護の設定は人の作業。必要な設定を `docs/` に書いてリードがユーザーに頼む）。
- `tools/validation/red-main-freeze.mjs`: main の最新の SHA の必須チェックのどれかが失敗なら、`fix-main` ラベルの無い PR を失敗にする。
- 時間: PR の全ゲートが 25 分以内に終わるように、シャードを決める。

### 4.7 G-SILENT（L9）

- `tools/validation/no-silent-catch.mjs` を読む。数え方: `catch {}`、`catch (e) {}`、`.catch(() => {})`、`catch` の中が `return` / `return null` / `return []` だけ、で理由コード（`recordFallback`）もログも無いもの。
- 基準値を持ち主ごとに分ける（ロードマップ §5 の表でファイルを割り振る）: `tools/validation/silent-catch-baseline.wo{1..5}.json`。持ち主の数が増えたら失敗。
- `npm run check` に入れる。
- WO-2 の持ち物の分は、L9 が自分で減らす（目標: 半分）。直し方は「理由コードを残す」（`recordFallback('<feature>:<reason>')`）か「上に投げる」。**`console.warn` を足すだけでは減らしたことにしない**。

---

## 5. 段 C: 568 件の未登録テスト（L5 + L10）

1. 全件を走らせて、結果で 4 つに分ける（並列のシャードで。ログは静かに）:
   - 通る → 登録する（lane は時間で決める: 1 件 5 秒未満なら `pr-fast`）。
   - 失敗し、テストが正しい（コードが後退した）→ 持ち主の WO に Issue（または作業メモ）を渡し、`known-failing` として登録（理由と期限つき）。`known-failing` は G-REGISTERED では登録扱い、実行では失敗を報告するが CI は止めない。**期限を過ぎたら失敗**。
   - 失敗し、テストが古い（前提の API が消えた）→ 持ち主と確認して、移すか消す。消すときは G-STRENGTH の規則（移した先を示す）に従う。移す先が無い場合は、何を守っていたかを書いて消す。
   - 前提が無い（大きなバイナリ、ブラウザ）→ `needs` を付けて、その lane に登録。
2. 持ち主ごとに登録表を分ける（WO-1 のテストは `wo1.json` など）。持ち主の WO のリードに表を見せる。
3. 段 C の終わり: 未登録 0。`known-failing` の一覧と期限が台帳にある。

---

## 6. 段 D: 整理と生成する文書（L10 中心）

| 項目 | 中身 | 受け入れ |
|---|---|---|
| worker の連鎖 | `js/worker-legacy.js` → `worker-fixes.js` → 8 個の `worker-*-fix.js` → `worker.js` を 1 本にまとめる（未使用の `worker-fixes-base.js` は削除済み）。各 fix の中身を、元の関数に入れる。動作が同じことを、まとめる前と後で全テスト + Cross-binary accuracy の数字で確かめる | ファイル数が減り、テストと数字が同じ |
| legacy の JS | `js/{dataflow,objc,report,types}-legacy.js`、`js/legacy-stack-compat-repair.js` を、誰が import しているかで分ける。使われていないものは消す。使われているものは、使う側に移す | import の図（前と後）を台帳に |
| patch-studio | `js/ui/patch-studio-model.js` の命令の名前の文字列解析を、WASM の命令の情報（デコーダの export）に置き換える。WASM に必要な export が無ければ、WO-1 に頼む | 文字列解析が 0 |
| 生成する文書 | MASTER、`docs/ABI.md`、`PROGRESS.md` の数字（export の数、WASM のサイズ、テストの数、ゲートの一覧）を、`tools/docs/gen-facts.mjs` で `docs/generated/facts.json` と Markdown の断片に出し、文書はそれを読む（または CI で「文書の数字 == 生成した数字」を確かめる） | 手書きの数字と実物の差が 0 |
| MASTER の不変条件 12 | ロードマップ D-2 に合わせて書き直す（ARM64 は WASM だけ。ただし WO-1 の C 段の完了までは JS への切り替えを残し、見えるようにする） | WO-1 のリードの確認 |
| OpenJev の relay | `/api/jev/systemone` が `x-hex-ai-capability` を必須にしたのに、`js/analysis/query/jev-advisory.js` が送らない件。`js/analysis/query/**` は WO-4 の持ち物なので、WO-4 に渡す。サーバー側（`worker-entry`）が WO-2 の持ち物なら、どちらを直すかを WO-4 と決める | 埋め込みで relay が 200 を返すテスト |
| C++ の `static` 配列 | #9906 で `deobf_eval_arm64`、`cff_unflatten`、`crypto_entropy_scanner`、`emu`（2 か所）の大きなスタックの配列が `static` になった（再入できない）。Arena に戻すよう、持ち主（`cpp/src/decompiler/**` なら WO-1、他は WO-2）が直す | `no-mutable-globals` の基準値が増えない |

---

## 7. 落とし穴

- **緑にするために確認を緩めない**。これが今回の問題の原因の 1 つ（#9869 が正規表現を緩めた）。
- 重いゲートを PR の前に入れると、PR が遅くなる。シャードと `cancel-stale-pr-runs.yml` で、同じ PR の古い run を止める。
- `gh api` の制限（1 時間 5,000 回）。G-EVIDENCE は結果をキャッシュ（run ID → 結論）する。
- ブランチ保護の設定は、このリポジトリの設定（人の作業）。設定の内容を文書に書いて、ユーザーに頼む。
- 生成物の再現ビルドは、ツールの版で変わる。版を固定できない場合は、「CI で作った WASM をそのままコミットする」形にして（統合列車の PR を CI が作る）、手元のビルドを使わない。

---

## 8. WO-2 の受け入れ（全部）

- main の必須チェックが、exact SHA で 5 回続けて緑（run ID を台帳に）。
- G-ORDER、G-EVIDENCE、G-STRENGTH、G-REGISTERED、G-GENERATED、G-RED-FREEZE、G-SILENT が PR の前に走り、**わざと悪くした PR**（各ゲート 1 つずつ、マージしない）で失敗した記録がある。
- 未登録のテスト 0。`known-failing` は期限つきで一覧にある。
- 生成物は統合列車でだけコミットされ、CI が作り直してバイト一致を確かめている。
- 台帳のすべての「PASS」に、本物の run ID がある。
- 黙って捨てる `catch` の WO-2 の持ち物の分が半分以下。

---

## 9. サブエージェントに渡すヘッダ

```text
あなたは hex-ida のリポジトリの信頼性の担当です。リードから 1 つのレーンだけを受け取ります。
- 触ってよいファイルはリードが指定したものだけ。
- テストの確認を消さない・緩めない・skip しない。緩める必要があると思ったら、何を守っていたかと、
  代わりに何が守るかを書いてリードに報告し、自分では緩めない。
- 生成物（wasm/*, js/core/hex-engine-wasm.js, userscript/*, MANIFEST.json）は、統合列車のレーン（L7）だけが変える。
- CI の結果は gh api repos/rhgrive3/hex-ida/actions/runs/<id> と .../jobs で確かめる。
  「緑になったはず」と書かない。run ID と結論を書く。
- 大きいテストは node scripts/run-quiet-command.mjs --label <名前> -- <コマンド> で走らせる。
- 報告: コミット SHA、変更したファイル、走らせたコマンドと結果、run ID、わかっている不足。
```
