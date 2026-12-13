# Hex ロードマップ v3（2026-12-03、main @ `67115b1b1` を監査して作り直したもの）

この文書は、設計 v2（`docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md`）と作業書（`docs/HEX_P5W_WORK_ORDERS.md`）の**後継**です。食い違ったら、この文書が優先します。
作業は 5 つの作業書に分けました。どれも「リード 1 体 + サブエージェント 10 体」で回す前提です。

| 作業書 | 名前 | ファイル |
|---|---|---|
| WO-1 | ARM64 デコンパイラの正しさの回復と、IR v2 への正しい移行 | `docs/work-orders/WO1_DECOMPILER_CORE.md` |
| WO-2 | リポジトリの信頼性（main を緑に、テストを全部走らせる、ゲームできない品質ゲート） | `docs/work-orders/WO2_REPO_INTEGRITY.md` |
| WO-3 | 根拠に正直なプログラムグラフと、Pinpoint / Class Tree / RTTI の品質 | `docs/work-orders/WO3_EVIDENCE_GRAPH_PINPOINT.md` |
| WO-4 | 解析をメイン スレッドから外し、止められ、端末の速さで結果が変わらないようにする | `docs/work-orders/WO4_ANALYSIS_PLANE.md` |
| WO-5 | 大きなバイナリのメモリと範囲読み出し | `docs/work-orders/WO5_LARGE_BINARY.md` |

---

## 0. 何が起きたか（確認済みの事実）

> 2026-12-05 の時点で、どの指摘が直ったか: [`docs/HEX_ROADMAP_V3_AUDIT_STATUS.md`](HEX_ROADMAP_V3_AUDIT_STATUS.md)（main @ `9714513d0`）。

監査は 6 体のサブエージェント（並列）と、親による再確認で行った。数字は再現できる（スクリプトとデータは §8）。

### 0.1 ARM64 デコンパイラの本番出力が壊れた

- Phase 6a（#9900）で、golden 45 関数の出力が **45 件すべて** 変わり、記録（`tests/fixtures/decomp-golden/manifest.json`）が新しい出力で書き換えられた。6b（#9903）では 0 件しか変わっていない。だから「45/45 shadow parity」は、新しい出力が自分と一致しただけ。shadow の中身は「命令の読み取り + CFG」だけ（`ir_shadow.cpp`）。
- Phase 6b で、4,559 行の旧 IR パイプラインと、12 個の専用パス、T0、8192 語の general emitter（約 17,000 行）を消し、250 行の「SSA → 型なし C 出力」（`cpp/src/decompiler/passes/arm64_ir_pipeline.cpp`）だけにした。
- 実バイナリ 1,077 関数（BattleCats / TsumTsum / YWP の Mach-O 852、codefuse の ELF 180、golden 45）で前と今を比べた結果:

| 関数の大きさ（語） | 件数 | 前（`6ab8cfd1`）成功 | 今（main）成功 |
|---|---|---|---|
| 1〜16 | 338 | 99.4% | 99.1% |
| 17〜64 | 304 | 100% | 97.0% |
| 65〜512 | 302 | 100% | 65.6% |
| 513〜8192 | 127 | 100% | **0%** |
| 全体 | 1,077 | 99.3% | 76.9% |

| 品質（両方が成功した 826 関数） | 前 | 今 |
|---|---|---|
| `clang -fsyntax-only` が通る | 99.7% | **3.5%** |
| 宣言のない名前を使う関数 | 190 | 608 |
| 宣言のない名前の数 | 125 | 7,029 |
| 型つきのメモリ参照 `*(T*)x` | 9,184 | 0 |

- 今の出力の**意味の誤り**（読みにくいのではなく、まちがい）:
  1. **PHI（分岐の合流点の値）を出していない**。`ir_c_backend.cpp` は PHI を変数として宣言するが、代入を 1 つも出さない。ループの中身が空になり、初期化していない値を返す（例 `sum_to`: `while (v1 <= a1) { } return v2;`）。PHI のテストは 0 件。
  2. **`csel` / `cset` / `cneg` の取り違え**。SSA は「src0 = 条件、src1 = 真、src2 = 偽」（`ir_ssa.cpp:1756`）。C 出力は「src0 = 真、src1 = 偽、src2 = 条件」として読む（`ir_c_backend.cpp:562-566`）。
  3. **扱えない命令が、宣言のない名前になる**（ROR、BFM、CLZ、RBIT、REV、EXTR、FP の ABS/MADD/MSUB/SQRT、アトミック、NEON、SYS、PAC、CALL_CLOBBER）。`fmadd; fsqrt; fabs` → `void f(a1){ return a1; }`。
  4. **浮動小数点が消える**。`fadd d0,d1,d2; ret` → `void f(uint64_t a1){ return a1; }`。`fmov d0,#1.0` の定数は 0 と出る。
  5. **呼び出しの引数は x0〜x2 だけ**。5 引数の呼び出しが 3 引数になる。損失フラグも立てない。
  6. **スタックポインタが引数 `a1` / `a2` になる**。引数のない関数に 4 つの引数ができる。
  7. 符号と幅が消える（`sdiv` と `udiv` が同じ出力）。`void` の関数が値を返す。
  8. `loss_flags` は成功時いつも 0。JS 側は「complete」と表示する。
  9. 呼び出しの多いコードは 96〜448 語で失敗する（作業領域 1.5 MiB）。失敗は JS のデコンパイラに黙って切り替わる。
  10. ObjC メソッドは既定のモードで JS に回る。`symbolFor`（呼び出し先の名前）と rodata（switch 表）は効かなくなった。
- この壊れた出力は、利用者が今見ている本番の出力。

### 0.2 品質ゲートと運用

- main の CI は赤のまま: UI regression は直近 30 回すべて失敗、Invariant Gates は直近 25 回の push で緑なし、Cross-binary accuracy は TsumTsum pinpoint 97.5%（下限 100%）で失敗。
- `golden-snapshot --verify` が main で失敗（2 関数）。#9902 の統合で W1 の変更が出力を変えたが、記録を更新しなかった。このテストはどの CI にも入っていない。
- `tests/*.test.mjs` の 718 件のうち 568 件は、どのスクリプトからも呼ばれていない（#9899〜#9909 で足したテストも含む）。
- #9903 で、general emitter のテストは 536 件の確認から 16 件に減った。PR は開いてから 22 分でマージされた。
- 設計の順番（W0〜W7 → P6）が守られなかった。P6（#9900 / #9903）は P5W（#9902）より 58 分**前**にマージされた。
- 記録（`docs/ARCH_CONSOLIDATION_LEDGER.md`）は、実際の CI の結果と食い違う（「PASS」と書いた行の多くに run ID が無いか、その run が失敗している）。

### 0.3 JS 側と製品

- JS の後処理が増えた: `js/decompiler/` は約 89,000 行 → 約 103,000 行。`ida-style.js` は 7,861 → 18,089 行（#9869）。決定 A（ARM64 は WASM だけ）の方向と逆。
- 呼び出し関係（`allCallersOf` / `indirectCallersOf`）に、推測の辺（ObjC の selector 名の一致、vtable の参照、アドレスを取っただけ）が、確かな呼び出しと区別なく混ざる。11 か所の利用者（AI のツールを含む）が区別しない。Pinpoint はそれを `fn-callee-match`（kind `fact`, `id: true`）にする（`js/pinpoint/location-function.js:854` は 2 つの分岐が同じ値）。
- 黙って捨てる `catch` は約 1,011 個。数える仕組み（`tools/validation/no-silent-catch.mjs`）は CI に無く、main で +13 の失敗。
- 解析は同期で、止められない。時間（`Date.now` など）で結果が変わる所が、JS の解析に約 60 か所。
- 170 MB のバイナリを開くと、Node で 36〜48 秒、メモリはファイルの約 15 倍。

### 0.4 #9906（242 件の修正）、#9869（IDA 超え）、#9905（台帳）の監査

- #9906 の修正 41 件を前後で読んだ: 本物 31、見た目だけ / 予防 5、**誤り 1**、**後退 3**、残りは小さな動作変更。
- 確認した後退と誤り:
  1. `js/semantics/memoryssa/build.js` の `stackDerivedValueIds` が、循環があると `false` を覚えなくなり、計算が指数的に増える。`ida-supremacy-bench` の 10 シャードすべてが 120 秒でタイムアウト（run 47047028079）。直す PR #9910 は未マージ。
  2. **Darwin ARM64 のスタック上の構造体の並び（A03-03）が逆になった**。clang（`--target=arm64-apple-darwin`）で、`uint8, struct{int}, uint8` は sp+0, sp+8, sp+16 に置かれる（親が再確認）。#9906 は自然な境界（sp+4）にし、テストのベクタ（`tests/fixtures/abi-vectors/arm64-darwin.json`）も**実装から作り直した**ので、「WASM と JS が 166/166 一致」は意味が無い。
  3. `/api/jev/systemone` が `x-hex-ai-capability` ヘッダを必須にしたが、唯一の利用者 `js/analysis/query/jev-advisory.js` はそれを送らない → サンドボックスの埋め込みでは全部 401（コードを読んで確認。実行はしていない）。
  4. `js/userscript/loader.js` の `isAllowedEmbedFrame()` が、親の origin が分からないとき `return true` になった（Firefox / Safari、referrer なし）。
- #9869:
  - `js/decompiler/ida-style.js` で `const sig` に代入 → `userscript:build` が失敗（#9898 で `let` に直った）。
  - **ユーザースクリプトの実行部が、自分の上限 32 MiB を超えた**（34,625,583 バイト。`js/userscript/chatgpt-sandbox-host.js:27`）。`embed-browser` が「Protected runtime source has an invalid size」で失敗する。
  - c2 / c3 / c5 / c6 の基準（`tools/validation/ida-supremacy/aggregate-round.mjs:340-346`）を「満たした」という証拠の run は無い。途中の run では、再コンパイルできない Hex の出力が 1,085 件。測り方（`CAST_RE`、`REGISTER_LEAK_RE`）も #9906 で変わり、前後の比が比べられない。既存のテストの正規表現を、新しい出力に合わせて緩めた。
  - 作業用のディレクトリ `.tmp-lane1-cpp-L3Q1V4/` がコミットされたまま。
- `tests/audit-fix-lane02..10.test.mjs`（170 件）はどこからも呼ばれない。
- 台帳（#9905）: WASM のサイズ、export 数、グローバル変数の数は正しい。「exact SHA で PASS」は、12 個の SHA すべてで Invariant Gates と accuracy が失敗しているので誤り。「13 pass, 2 skipped」は根拠が無い。
- main の CI の赤の原因（PR ごと）: phone layout と AI browser は #9904 の時点で既に赤。`embed-browser` は #9869（実行部の大きさ）。`userscript` はテンプレートが古い（#9898 / #9909 の統合）。`sync`、`exact-candidate`（A2 / A4 / A5 / A7）は前から。`ida-supremacy-bench` は #9906 の指数的な計算。

---

## 1. 原因（仕組みの問題）

1. **計画が 2 つ同時に走り、順番を強制するものが無かった**。設計 v2 は「W0〜W7 → P6」、別の作業は v1 の台帳に沿って P6 を先に入れた。
2. **golden が自分で自分を正解にする**。`--update` で記録を書き換えれば、`--verify` は必ず通る。記録の変更に、品質の数字を求めていなかった。
3. **品質を測っていなかった**。コンパイルできるか、宣言のない名前、実際に動かした結果（re-exec）、前の出力との差、を実バイナリで測る仕組みが CI に無い。
4. **置き換え先を証明する前に、古いコードとテストを消した**。テストは移さずに消した。
5. **赤い main が普通になった**。重いゲートは PR の前ではなく、マージの後にだけ走る。
6. **記録が手書きの文章**で、CI の run ID と機械的につながっていない。
7. **テストを書いても、走らせる場所に登録しない**ことが普通だった。

→ 対策は「人が気をつける」ではなく、**機械的なゲート**にする（§4）。

---

## 2. 決定事項

### D-1（**あなたの決定が必要**）: ARM64 の本番出力をどう戻すか

- **R（おすすめ）: 本番の採用経路を、カットオーバー前（`6ab8cfd1`）の正しい経路に戻す。** 新しい SSA の経路は「影（shadow）」として残し、そこで直して、測って、基準を満たした関数から順に切り替える。
  - 利点: 今日から利用者に正しい出力が戻る。前の出力は数字で確認できる（成功 99.3%、コンパイル 99.7%）。戻した結果は、`6ab8cfd1` の golden 記録とバイト一致するかで機械的に確かめられる。
  - 欠点: WASM が約 35 万バイト（gzip 約 8 万バイト）増える。上限の範囲内。消したコードが戻る（後で、正しい順番で消す）。
- **F: 戻さずに、新しい経路をその場で直す。**
  - 欠点: PHI、引数、浮動小数点、スタック、型、容量を全部直すまで、数週間は壊れた出力か JS への切り替えが続く。
- WO-1 は **R を前提**に書いてある。F を選ぶ場合は、WO-1 の R 段を飛ばし、F 段の完了まで「新しい出力が検証に通らなければ UNSUPPORTED を返す（壊れた出力を出さない）」だけを先に入れる。

### D-2: 決定 A（ARM64 は JS デコンパイラに切り替えない）は維持する。ただし順番を守る

- JS への切り替えを消すのは、IR v2 が実バイナリのコーパスで基準を満たした**後**（WO-1 の C 段）。それまでは切り替えを残し、**見えるように**する（結果に `engine` と理由、UI に表示）。
- `HEX_MASTER_ARCHITECTURE.md` の不変条件 12 を、決定 A に合わせて書き直す（今は main に入っていない）。文書の優先順位で MASTER が一番上なので、ここを直さないと決定 A は効かない。

### D-3: golden は「回帰を見つける道具」で、「品質の正解」ではない

- golden の記録を変える PR は、変更前と変更後の品質の数字（コンパイル率、宣言のない名前の数、出力のバイト数、行数、goto 数）を必ず付ける。数字が悪くなる変更は、関数ごとに理由が無ければ通さない（WO-1 Q 段のゲート）。

### D-4: 順番は機械で守らせる

- 「Phase 6」などの段は、前の段の完了が exact SHA の成功した run ID で台帳にあるときだけマージできる（WO-2 のゲート）。

### D-5: `js/decompiler/` を凍結する

- 行数を増やさない（ラチェット）。新しい型推論やテキスト書き換えは C++（SSA の段）に入れる。例外は WO-1 のリードが台帳に理由を書いたものだけ。
- `npm run decompiler-freeze:test`（`tools/validation/decompiler-freeze.mjs`）で強制する: 合計・ファイルごとの行数の増加と新しいファイルで失敗。例外は `tools/validation/decompiler-freeze-baseline.json` の `exceptions`（理由と owner が必須）。

### D-6: main が赤い間は、main を直す PR だけをマージする

- 対象: Invariant Gates、C++ Native Tests、UI regression、Cross-binary accuracy。WO-2 の最初の仕事。

### D-7: x86_64 の IR 化（`JS_PARITY` と `ida_*.cpp` 76,404 行の削除の前提）は、この 5 つの作業書には入れない

- 理由: IR v2 の API が安定する（WO-1 の C 段の後）まで、移す先が無い。WO-1 の完了後に WO-6 として書く。

---

## 3. 5 つの作業の関係

```
         WO-2（リポジトリの信頼性） ── 最初の 2〜3 日で main を緑に、テスト登録の仕組みと品質ゲートを入れる
          │  ゲートとテスト登録を全員に提供
          ▼
WO-1（デコンパイラ）   WO-3（グラフと Pinpoint）   WO-4（解析の実行基盤）   WO-5（大きなバイナリ）
          ▲                    ▲                         │ 1 日目に js/platform/work-budget.js を公開
          └────────────────────┴─────────────────────────┘
```

- 並列に走れる。**ファイルの持ち主**は §5 の表。重ねない。
- 共通の部品は「先に契約（API）だけ決めて公開」する。
  - `js/platform/work-budget.js`（WO-4 が 1 日目に公開）: 時間ではなく作業量で止める予算。§6 に API。
  - テスト登録表 `tests/registry/<wo>.json`（WO-2 が 1 日目に作る）: 各 WO は自分の表にテストを足すだけ。`package.json` とワークフローは WO-2 だけが触る。
  - 黙って捨てる `catch` の基準値は、持ち主ごとに分ける（`tools/validation/silent-catch-baseline.<wo>.json`）。
- 生成物（`wasm/hex_engine.wasm`、`js/core/hex-engine-wasm.js`、`userscript/*`、`MANIFEST.json`）は、**統合列車（merge train）**でだけコミットする。持ち主は WO-2 の統合レーン。各 WO の PR は C++ を変えても生成物を入れない。WO-2 の統合レーンが、まとめて WASM を作り直し、ユーザースクリプトも作り直して、1 つの PR にする。
  - 例外: WO-1 の R0（戻す作業）は、戻した直後に golden を `6ab8cfd1` の記録と比べるため、WO-2 の統合レーンと**同じ PR**で生成物を作る（WO-1 のリードと WO-2 の統合レーンが組む）。

---

## 4. 全体で入れる機械的なゲート（どの WO の PR にも効く）

| ゲート | 中身 | 作る WO | 入れる場所 |
|---|---|---|---|
| G-ORDER | 段の順番。台帳の前の段が「完了 + exact SHA の成功 run ID」でなければ、その段の PR は失敗 | WO-2 | PR fast gate |
| G-EVIDENCE | 台帳の「PASS」の行には run ID が必須。`gh api` で SHA と結論を確かめる | WO-2 | Invariant Gates |
| G-GOLDEN | golden の記録が変わったら、品質の数字の差を付けないと失敗。数字が悪くなる関数は理由が必須 | WO-1 | PR fast gate |
| G-RECOMPILE | golden とコーパスの出力の `clang -fsyntax-only` 通過率が、前回の main より下がったら失敗 | WO-1 | 専用ワークフロー |
| G-STRENGTH | テストの確認（`assert`、`CHECK`、`expect`）の数が、ファイルごとに減ったら失敗。移した場合は `MIGRATED-FROM:` の印が必須 | WO-2 | PR fast gate |
| G-REGISTERED | どのテスト登録表にも無い `*.test.mjs` / `*_native.cpp` があったら失敗 | WO-2 | PR fast gate |
| G-GENERATED | WASM が変わったら、`js/core/hex-engine-wasm.js`、ユーザースクリプト、`MANIFEST.json` も同じ PR で変わっていること。生成物を変えてよいのは統合列車の PR だけ | WO-2 | PR fast gate |
| G-RED-FREEZE | main の必須チェックが赤い間は、`fix-main` ラベルの PR だけがマージできる | WO-2 | ワークフロー + 運用 |
| G-SILENT | 黙って捨てる `catch` が持ち主ごとの基準値より増えたら失敗 | WO-2（道具）、全員（自分の分を減らす） | `npm run check` |
| G-CLOCK | 解析の結果を決める所で時計を読んだら失敗（数は減る方向にだけ動く） | WO-4（道具） | `npm run check` |
| G-JSDECOMP | `js/decompiler/` の行数が基準値より増えたら失敗 | WO-1 | `npm run check` |

**重いゲートを PR の前に走らせる**: 今は Invariant Gates、UI regression、Stage 1/2 がマージの後にしか走らない。WO-2 が `pull_request` でも走らせ（exact head）、必須チェックにする。

---

## 5. ファイルの持ち主（重ねない）

| 範囲 | 持ち主 |
|---|---|
| `cpp/src/decompiler/**`、`cpp/src/engine_runtime.cpp`、`cpp/src/abi/**`、`js/decompile.js`、`js/decompile-legacy.js`、`js/decompile-base.js`、`js/decompiler/**`、`js/core/hex-engine-bridge.js` のデコンパイル部分（`wasmDecompile*`、`postprocessWasm*`、`classifyUnsupportedArm64Insn`）、`tests/fixtures/decomp-golden/**`、`tools/decompiler/**`、`benchmarks/public/**`、`tests/public-benchmark/**`、`cpp/tests/test_ir_*`、`cpp/tests/test_arm64_*`、`cpp/tests/test_engine_runtime_native.cpp` | WO-1 |
| `.github/workflows/**`、`package.json`、`tools/validation/**`（WO-1 と WO-4 が作る道具を除く）、`tests/registry/**`、`tests/**`（他の WO の持ち物を除く）、`css/**`、`index.html`、`js/ui/**` のレイアウト、`js/worker*.js` の連鎖、`js/{dataflow,objc,report,types}-legacy.js`、`js/legacy-stack-compat-repair.js`、`docs/ARCH_CONSOLIDATION_LEDGER.md`、`PROGRESS.md`、`docs/ABI.md`、生成物（統合列車） | WO-2 |
| `js/program.js`、`js/pinpoint.js`、`js/pinpoint/**`、`js/analysis/cxx/**`、`js/analysis/{virtual-tree,cocitation-clusters,va-locality-expander,semantic-namer}.js`、`js/evidence.js`、`js/goals.js`、`js/narrate.js`、`js/rank.js`、`js/role.js`、`tools/pinpoint/**`、`tests/accuracy*`、`tests/pinpoint-*`、`.github/workflows/cross-binary-accuracy.yml` の閾値の中身（ファイルの変更は WO-2 経由） | WO-3 |
| 新規 `js/platform/engine-worker*.js`、`js/platform/work-budget.js`、`js/analysis/wasm-suite.js`、`js/analysis/wasm-*.js`（`wasm-input-builder.js` を除く）、`js/auto.js`、`js/analysis/investigation-service.js`、`js/analysis/query/**`、デコンパイルを呼ぶ側（`js/ui/product-base.js` の呼び出し部分、`js/tools-base.js`、`js/report-legacy.js`、`js/script.js`、`js/ui/decompiler-provenance.js`）、`tools/validation/no-clock-decisions.mjs` | WO-4 |
| `js/app.js` の読み込みと復元の部分、`js/backend.js`、`js/binary/**`、`js/bytesource/**`、`js/analysis/apple/**`、Swift メタデータの読み込み、`js/analysis/{wasm-input-builder,crypto-entropy,binary-identity-digest}.js`、`js/cache/**`、`js/platform/worker.js`、`js/scan-*.js`、`js/names.js`、`js/chained.js`、`cpp/src/binary/image_store.*`、`tools/fetch-large-fixtures.mjs` | WO-5 |

- 同じファイルの別の部分を触る必要が出たら（例: `js/app.js` の 1 行、`js/ui/product-base.js` の呼び出し）、持ち主のリードに頼む。どうしても自分でやるときは、変更を 20 行以内にし、PR に「持ち主の確認済み」と書く。
- `allCallersOf` を呼ぶ 11 か所（WO-3 の対象）は、WO-3 が行単位で触ってよい。

---

## 6. 共通の約束

### 6.1 作業予算（WO-4 が 1 日目に公開。全員がこれを使う）

```js
// js/platform/work-budget.js
export class WorkBudget {
  constructor({ units, signal } = {})   // units: 作業量の上限（整数）。signal: AbortSignal（任意）
  spend(n = 1)                          // 使う。超えたら false。中断されたら throw new AbortError
  get exhausted()                       // 上限に達したか
  get used()
  child(units)                          // 一部を切り出した子の予算
}
// 時間（Date.now / performance.now）で処理を止めない。時間は「遅い」と報告するためだけに使う。
```

### 6.2 理由コード

- 機能を飛ばすとき、結果を部分的にするときは、必ず `{feature, reason, ...}` を残す。形は `recordFallback('<feature>:<reason>')`（`js/core/wasm-telemetry.js:19`）と、結果の `partial` / `reasons[]`。WO-4 が UI に一覧を出す。

### 6.3 「完了」の意味（全 WO 共通）

- 実装 + テスト + **テストがテスト登録表に入っている** + exact SHA で CI が緑 + 台帳に run ID。どれか 1 つでも欠けたら完了ではない。
- 数字の基準は、作業書の「受け入れ」に書いたものを、**実バイナリのコーパス**で測る。golden 45 関数の数字だけで判断しない。

### 6.4 サブエージェントの使い方（リード向け）

- 10 体は、ファイルが重ならないレーンに分ける（各作業書にレーン表がある）。
- サブエージェントの「できた」をそのまま信じない。リードが差分、テスト、数字を自分で確かめてから取り込む。
- 止まったサブエージェントは、TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / FINDINGS を次に渡す。最初からやり直させない。

---

## 7. 節目（マイルストーン）

| 節目 | 中身 | 判定 |
|---|---|---|
| M0（2〜3 日） | main が緑。ゲート G-ORDER / G-EVIDENCE / G-REGISTERED / G-GENERATED / G-STRENGTH が PR の前に走る | WO-2 の受け入れ |
| M1（〜1 週） | ARM64 の本番出力が `6ab8cfd1` と同じ品質に戻る（D-1 = R の場合）。品質の測定（コーパス 1,077 → 5,000 関数）が CI で毎回走る | WO-1 の R 段 + Q 段 |
| M2（2〜3 週） | IR v2 が影で動き、意味の誤り（§0.1 の 1〜7）が 0 件。コンパイル率がコーパスで 95% 以上 | WO-1 の F 段 + S 段 |
| M3（3〜5 週） | 関数の種類ごとに IR v2 へ切り替え。前の出力より悪くならない関数が 99% 以上 | WO-1 の C 段 |
| M4 | 古い ARM64 の経路と JS への切り替え（ARM64）を消す。その後に x86_64 の IR 化（WO-6）へ | WO-1 の C 段の終わり |
| 並行 | WO-3 / WO-4 / WO-5 は M0 の後、各作業書の受け入れまで | 各作業書 |

---

## 8. 証拠（監査のデータ）

親の作業領域 `/tmp/claude-0/-home-user-hex-ida/f0a64fdd-c0e4-5f49-9df2-11a630ec2d1e/scratchpad/` に置いた（このセッションの間だけ残る。大事なものは WO-1 の Q 段で `tools/decompiler/corpus/` に作り直す）:
- `auditE/`: 1,077 関数のコーパス（`build_corpus.mjs`、seed 20260603）、`results.csv`、出力全文、例。
- `auditA/`: 誤りの再現ケース（`mycases.json`）と、前と今の出力。
- `auditB/`: IR v2 の 45 関数の出力、Swift / FP / user_context の再現。
- `auditF/`: golden の出力のコミットごとの比較、`clang` の確認スクリプト（`cc.mjs`）。
- `auditD/`: JS 側の性能の計測（`bench.mjs`、`bench2.mjs`）、登録されていないテストの一覧（`unref_top.txt`）。

再現の要点:
```sh
# 本番の出力（main と前）を golden で比べる
node <scratch>/prod.mjs /home/user/hex-main conditional sum_to frame_multicall_01
node <scratch>/prod.mjs /home/user/hex-old  conditional sum_to frame_multicall_01
# 実バイナリの取得（ネットワークあり）
npm run fixtures:large
```
