# Pinpoint 根本完成 — 調査結果と実装役向け最終実行プロンプト

Status: **design / implementation prompt**（この文書はコード変更を含まない）
Base: `main` @ `6ec8109`（2026-12-02 に直接読んだ実装に基づく）
Scope: Pinpoint の候補生成・名前一致・スコアリング・判定・検証・Dataflow 連携・WASM/JS 境界・評価ゲート

§1〜§4 が調査結果と設計、§5 が「そのまま実装役へ渡す最終実行プロンプト」。

---

## §1. 現状の棚卸し（コードから取った事実）

### 1.1 呼び出し構造

```
js/pinpoint.js  pinpoint()                         (:994)
 ├─ pinpointField()                                (:929)  ← legacy を limit:400 で呼び、
 │    └─ legacyPinpointField()  pinpoint-legacy.js:137     返った候補を「もう一度」fuse/sort/decide する
 ├─ pinpointLocation() → legacy (:974)             (field.top が無いときだけ)
 └─ pinpointFunction() → legacy (:981)
js/pinpoint-legacy.js にも pinpoint() (:2180) / bestVerdict() (:2214) が残っている（facade と重複）
```

### 1.2 候補生成・ラウンド制御（`js/pinpoint-legacy.js`）

| 項目 | 値・場所 | 事実 |
|---|---|---|
| 候補上限 | `MAX_CANDIDATES = 400`（:70） | 証拠を組む上限 |
| 語彙救済上限 | `MAX_LEXICAL_RESCUE = 64`（:75） | 完全一致があるとき、語並び/語彙一致を最大 64 個だけ後ろに足す |
| レーン比較子 | `byRecallLane`（:83） | **`js/pinpoint.js:96` と同一ロジックの重複定義** |
| 検証枠 | `VERIFY_ROUND = 4`（:89）× `MAX_ROUNDS = 3`（:90） | 1 クエリで逆アセンブル検証される field 候補は**最大 12 個** |
| 検証対象の除外 | `:286` | `source === 'cxx'` と `recallLane` の候補は**一度も検証されない** |
| deep 検証 | `:303` `{ deep: ranked.indexOf(c) < 4 }` | クラスメソッド走査は上位 4 位だけ、各 `pickMethodsToRead(…, 3)`（:702） |
| 事前オッズ | `:258-262` | 絞り込み時 `byName.length || asked.length`、それ以外は `universe`（全 ivar 数） |
| クラス文脈の打ち切り | `:374` メソッド先頭 120 本、`:413` 文字列上位 120 本 | 無言の切り詰め |

facade 側（`js/pinpoint.js:929-972`）は legacy の結果を受けて `narrowedPriorCount()`（:69）で**別の式**の prior を計算し、全候補を再 `fuse` → 再 sort → `decide(…, {allowTrustedTwoGroup:true})` する。legacy の検証ループは**legacy 側の prior と順位で検証対象を選んだ後**なので、facade の最終順位と検証対象の選び方が一致する保証が無い。

### 1.3 名前一致（`js/goals.js`）

- `normalizeFieldName`（:303）: `_`/`m_`/`s_`/`g_` 除去、camel/Pascal/数字境界で分割、小文字化。
- `singularizeToken`（:316）: 4 文字以上の英単語のみ。`ies→y`、`(ch|sh|x|z)es→`、末尾 `s` 除去。`ss|us|is` は保持。
- `wordSequenceMatches`（:326）: **語順は保存**（連続部分列）。複数形ゆれは stem で吸収。最大 8 位置。
- `wordCoverage`（:361）: 語順を無視した被覆率。**2 文字未満の語は無視**。
- `matchField`（:530）のスコア階層: 完全一致 1.2（`literal+exact`）／語並び完全一致 1.0（`literal+sequence`）／stem のみ語並び 0.9（非 literal）／全語被覆 0.95（`literal+words`）／stem のみ全語被覆 0.85（非 literal）／被覆 ≥0.6 で `0.45×cover`。語彙（`FIELD_VOCAB`）strong 1/0.75、weak 0.4。role（max/base/min ×0.45 等）は literal 以外にだけ掛かる。
- `typeFits`（:643）: `FIELD_VOCAB[goal.id].type` が無い自由入力は常に `'unknown'`。`number` 目的ではポインタ/オブジェクトは `'conflict'`。
- `accessorKind`（:677）: `foo`/`isFoo`/`setFoo:` の名前規則だけ。

### 1.4 スコアリングと判定（`js/evidence.js`）

- 尤度比は**手設定**（`EVIDENCE` :224）。主要値: `field-name-asked` 400、`field-name-contains` 58、`field-name-words` 45、`field-name-exact` 55、`property-name` 10、`accessor-name` 8、`type-numeric` 2.2、`size-fits` 1.6、`getter-verified`/`setter-verified` 40、`access-verified` 12、`rmw-verified` 20。
- `FAMILY_CAP`（:169）: NAME 120、TYPE 6、CONTEXT 25、USAGE 80、STRUCT 12、VERIFIED 4000、NAMING 1e9。→ `field-name-asked`(400) は 120 に切られ、`contains`(58) との差は 400/58≈6.9 倍ではなく **約 2 倍**に圧縮される。
- `fuse`（:727）: prior = 1/(candidates + absent(40))。識別証拠を先に適用し、裏付け証拠は `0.2 + 0.8×clamp(idLogOdds/ln10)` で割引。未検証なら `UNVERIFIED_CEIL = ln(0.97/0.03)`（:962）で頭打ち。
- `GROUP`（独立性の単位）: NAME/CONTEXT→METADATA、TYPE/STRUCT→STRUCTURAL、USAGE/VERIFIED→DATAFLOW。
- `decide`（:1177）/`verdictForFusions`: confirmed = 識別証拠あり + 検証済み + 独立 group ≥3 + p≥0.99 + margin≥20 倍。likely = p≥0.85 + margin≥4 倍 + (group ≥3 **または** field 経路だけ {METADATA, STRUCTURAL} の厳密 2 group, :1026)。
- **校正は本番で未使用**: `fuse(…, {calibration})` と `calibrationReport` は存在するが、Pinpoint のどの経路も `calibration` を渡していない。「確率」は校正されていないスコア。

### 1.5 検証層（`js/verify.js`）と Dataflow 層の不整合

| 機能 | `verify.js` | `dataflow-legacy.js` | `dataflow-semantic.js` |
|---|---|---|---|
| 直接 `ldr/str [self,#imm]` | ○（`verifyAccessor` :25） | ○ | ○ |
| レジスタ添字の ivar（`ldr x0,[x0,x8]`、非脆弱 ivar） | **×**（`m.indexed` を skip, :49, :242） | ○（`indexAddr`, :41） | 部分的 |
| `objc_getProperty(self,_cmd,offset,atomic)` | **×**（`flowsToReturn` は `bl/blr/br` と分岐で false, :172-173） | ○ `PROPERTY_HELPERS`（:570-574） | ○ `PROPERTY_HELPER_ABI`（:559） |
| `objc_setProperty*`（2 系統の引数順） | **×** | ○ | ○ |
| `objc_storeStrong`/`objc_loadWeakRetained`/`objc_storeWeak` 等（番地渡し） | **×** | ○ `POINTER_HELPERS`（:587-591） | **×（無い）** |
| self レジスタ | `selfRegisters`（legacy 由来, ARM64 `x0` 固定 :47） | ARM64 のみ | IR 経由 |
| setter の引数 | `x2` / `v0` 固定（:7, :207） | — | — |
| x86-64 / Swift / C++ `this` アクセサ | **×** | × | × |
| 命令数上限 | 40（:29） | — | — |

→ **同じ「アクセサか」という問いに 3 か所が別々の答えを持つ**。Pinpoint の field 経路が使うのは最も弱い `verify.js` だけ。

### 1.6 WASM / JS 境界

- field 経路は**全部 JS**。WASM は function 経路の `fn-field-rmw`（`pinpoint-legacy.js:2108`、`scanArm64RmwFields`）でだけ使われる。
- 既存 WASM スキャナ: `hex_scan_arm64_rmw_fields`（`cpp/src/analysis/rmw_field_scanner.cpp:25`）、`hex_scan_x86_64_rmw_fields` / `hex_classify_x86_64_behavior`（`x86_64_rmw_scanner.cpp:1025,1049`）、`hex_classify_arm64_behavior`、`hex_infer_arm64_abi`、ObjC/Swift メタデータ（`objc_swift_metadata_scanner.cpp:150-669`）、`hex_arm64_program_scan_*`。**アクセサ検証・フィールドアクセス走査の WASM 実装は無い。**
- `docs/HEX_COMPLETION_GOAL.md` §1.4: 重い走査・照合・デコードは WASM を唯一の正規エンジンにし、JS 重複実装は求めない。

### 1.7 評価ゲート

- `tests/accuracy-base.mjs:427`（`pinpoint`）: ObjC ivar のうち**名前が一意で 4 文字以上**のものを、`stride(…, 40)`（:47）で **40 個だけ**抽出。正解判定は **`top` の一致のみ**（verdict は見ない）。
- `:466`（`pinpoint-partial`）: ObjC ivar 名の**末尾 2 語**（各 3 文字以上・全体で一意）を 40 個。語順入れ替え・複数形・プロパティ名・C++/Swift フィールドは出題されない。
- `tests/accuracy-gate.mjs`: BattleCats（:34-35）と TsumTsum（:76-77）は `pinpoint` / `pinpoint-partial` = 1.0。**YWP にはこの 2 項目のゲートが無い**（ObjC クラス表が無いと出題が 0 件になり N/A）。
- CI: `.github/workflows/cross-binary-accuracy.yml` の `pinpoint` パーティション（`tests/accuracy-partitions.json`）。実バイナリは `npm run fixtures:large`（`tests/fixtures/real-binaries.json`、SHA-256 固定）。
- ユニットテスト: `npm test` に入っているのは `pinpoint-partial-query-recall`、`pinpoint-generic-ranking-hygiene`、`pinpoint-p4-field-2group-likely`、`pinpoint-jev-shortlist`、`pinpoint-cxx-query-recovery-browser`、`pinpoint-jev-eligibility`、`pinpoint-false-likely-confidence`、`evidence-verdict`。**`pinpoint-legacy-hygiene.test.mjs`、`pinpoint-precision-tempo.test.mjs`、`pinpoint-rmw-structural.test.mjs`、`issue-5109-pinpoint-cancel-unexamined.mjs`、`ir-exact-constant-memo-and-pinpoint-budget.test.mjs` は `package.json` のどのスクリプトからも呼ばれていない**（2026-12-02 時点でローカル実行はすべて pass）。

### 1.8 実バイナリでの実測ベースライン（main @ 6ec8109, 2026-12-02）

取得: `npm run fixtures:large`（3 本とも Git blob SHA 一致）→ `python3 tests/oracle.py` + `tests/oracle-cfg-normalize.py` で oracle 生成。

**(a) 既存ゲートそのまま**（`node tests/accuracy.mjs --only=pinpoint,pinpoint-partial`）

| バイナリ | `pinpoint` | `pinpoint-partial` |
|---|---|---|
| BattleCats | 1.000（40/40） | 1.000（40/40） |
| TsumTsum | 1.000（40/40） | **0.975（39/40）← ゲート 1.0 に不合格**。`touch timestamp → FBAdWebKitContentContainer._lastTouchStartTimestamp` |
| YWP | N/A（0/0） | N/A（0/0） |

**(b) 層別の拡張計測**（同じ正解定義。完全一致 / 末尾 2 語 / 先頭 2 語 / 末尾 2 語の語順逆転、各 150 問を全体から等間隔抽出。母集団: BattleCats 4462/1090/1025/1090、TsumTsum 4572/1115/1023/1115）

| バイナリ | exact | tail | head | rev | confirmed の誤り | likely の誤り |
|---|---|---|---|---|---|---|
| BattleCats | 100.0% | 98.0% | 95.3% | 95.3% | **1 / 102** | 1 |
| TsumTsum | 98.0% | 95.3% | 94.0% | 95.3% | **4 / 114** | 0 |

- 正解候補は全問で候補リストに入っていた（`truthMissing = 0`）。**外れはすべて順位付けと判定の問題**で、候補生成の問題ではない。
- **型クラスによる confirmed の偏り**: primitive は BattleCats 99/215、TsumTsum 111/215 が confirmed。object は BattleCats 1/274、TsumTsum 1/266 だけ。（D1 の定量化）
- **正解フィールドのアクセサ検証率**: BattleCats 258/396（65%）、TsumTsum 257/376（68%）。検証できなかったアクセサの命令パターン（BattleCats）: レジスタ添字 ivar を含む 61、`objc_setProperty*` 25、`objc_storeStrong` 20、weak 系 12、`objc_getProperty` 9、40 命令超 6、未分類 39。TsumTsum も同じ傾向（未分類 47、レジスタ添字 27、weak 16 …）。（D2 の定量化）
- **confirmed の誤りの実例**（すべて false-confident）:
  - `touch timestamp`（TsumTsum, tail）: 正解 `GADTouchGestureRecognizer._lastTouchTimestamp`（NSDate、`field-name-contains`）の getter は `adrp x8; ldrsw x8,[x8,#0x39c]; ldr x0,[x0,x8]; ret`。`verify.js:49` が `indexed` を skip するため未検証。勝者は `field-name-words`（より弱い名前一致）だが `ldr d0,[x0,#imm]` で getter/setter とも検証され ×40×40。
  - `current progress`（BattleCats, head）: 正解 `FBAdVideoProgressBar._currentProgressLabel`（UILabel、`contains`）の getter 4 命令 / setter 14 命令が未検証。words 一致の double が検証済みで **confirmed**。
  - `shouldUseIDFV`（TsumTsum, exact）: 正解 `ISApplicationSettings._shouldUseIDFV` に対し、`SSESKAdNetworkService._shouldUseIdfv`（大文字小文字だけ違う）も `field-name-asked` になり、setter まで検証された方が **confirmed**。
  - `m_Callback`（TsumTsum, exact）: `normalizeFieldName` が `m_` を除くため `ImageSaver.callback` / `USRVNativeCallback._callback` / `MoviePlayer.m_Callback` の 3 つが全部 `field-name-asked`。アクセサの無い正解（struct）は検証されず、メソッド走査で検証された別クラスが **confirmed**。

---

## §2. 構造的欠陥（クラス単位の根本原因）

各項目は「症状 → 根本原因 → 直す単位」。特定クエリの対症療法は禁止。

**D1. 型クラスによる証拠の非対称（ポインタ vs プリミティブ）**
- 症状: 自由入力（例: 時刻・トークン・ID 系）でオブジェクト型フィールドが同名のプリミティブや別フィールドに負ける、または likely に届かない。
- 原因: (a) `size-fits` は `!isPointerFieldType` のときだけ付く（`pinpoint-legacy.js:490-492`、測定版も同条件 :677-684）→ ポインタは STRUCTURAL group を得られず、field 専用の {METADATA, STRUCTURAL} 2-group likely に構造的に届かない。(b) ポインタ型 property の getter/setter は ARC/ランタイムヘルパ経由が多く、`verify.js` が検証できない（D2）→ VERIFIED/DATAFLOW group も得られない。(c) `typeFits` は自由入力で `'unknown'` を返すが、`size-fits` 側は型クラスで分岐するので「不明」なのに片側だけ加点される。
- 直す単位: 「宣言型と目的の整合」を型クラス中立の 1 つの証拠に再定義する（後述 §3.2）。

**D2. ランタイム合成アクセサと他 ABI の検証漏れ**
- 原因: `verifyAccessor` は「self+即値ディスプレースメントへの直接メモリ命令」しか見ない。非脆弱 ivar（レジスタ添字）、`objc_getProperty`、`objc_setProperty*`、`objc_storeStrong`、`objc_loadWeakRetained`/`objc_storeWeak`、`objc_copyStruct`、Swift の stored property アクセサ（`self` = x20）、C++ の `this` アクセサ、x86-64（`rdi`/`rsi`、Win64 は `rcx`/`rdx`）を全部取りこぼす。
- 直す単位: 「アクセサ証明」を 1 つの正規実装（WASM, §3.3）にし、ヘルパ ABI 表を 1 つにする。

**D3. 3 重のアクセサ/ヘルパ知識**
- 原因: `verify.js`、`dataflow-legacy.js`（`PROPERTY_HELPERS`/`POINTER_HELPERS`）、`dataflow-semantic.js`（`PROPERTY_HELPER_ABI`、pointer helper 無し）が独立に同じ ABI を記述。
- 直す単位: 単一のヘルパ ABI 表（データ）＋単一の検証器。dataflow 側は同じ表を読む。

**D4. 二重のランキング核（facade と legacy）**
- 原因: `pinpoint.js` が legacy の結果を別 prior で再 fuse/再 decide する。`byRecallLane` は 2 か所に重複、`pinpoint()`/`bestVerdict()` も 2 か所。検証対象の選択と最終順位が別の prior に基づく。
- 直す単位: ランキング核（候補生成 → 証拠 → fuse → 検証ループ → decide）を 1 モジュールにし、facade は I/O（キャンセル・予算・キャッシュ・JEV・C++ preference）だけにする。

**D5. 名前一致・上限・検証 LR のバランス崩壊**
- 原因: NAME 上限 120 が `asked`(400) と `contains`(58) の差を 2 倍に潰す一方、`getter-verified`(40) は VERIFIED 上限 4000 の中で丸ごと効く。結果として「部分一致 + 検証済み」(58×40) が「完全一致 + 未検証」(120) を上回る。`byRecallLane` のレーン強制はこれを**完全一致があるときだけ**隠している。完全一致が無い（partial）クエリでは、検証枠に入れたかどうか（D6）で順位が決まる。
- 直す単位: LR を手設定から**データで推定した表**へ（§3.4）。レーン強制は「確率モデルで説明できない例外」なので、推定後に不要になることを示してから撤去する。

**D6. 検証枠の打ち切りと検証バイアス**
- 原因: 12 個上限、recall lane と C++ は未検証、deep は上位 4 だけ。検証された候補だけが ×40 を得るので、「検証されたこと」自体が順位を決める（観測バイアス）。
- 直す単位: 検証を「上位 K の逐次深掘り」から「決着に必要な候補の集合を決める停止規則」へ（§3.5）。安い証明（アクセサ 2 本）は候補全員に WASM バッチで掛ける。

**D7. C++ フィールドの無料 VERIFIED**
- 原因: `buildFieldCandidate` が C++ 名前付きメンバに `access-verified`（kind `verified`）を**逆アセンブルなしで**付ける（:535）。member-index の事前証明を再利用しているが、ObjC 候補は同じ扱いを受けない。
- 直す単位: 事前証明の再利用は全言語で同じ規則（証明 ID と provenance を持つ `access-proven` 系証拠）にする。

**D8. 未校正の確率と判定**
- 原因: §1.4。0.99/0.85 のしきい値は手設定 LR の上のスコア。
- 直す単位: 実バイナリ由来のラベル付きコーパスで LR を推定し、leave-one-binary-out で校正曲線を作り `fuse({calibration})` に渡す。

**D9. 評価が狭すぎて「100%」が根本完成を意味しない**
- 原因: 40 サンプル、ObjC のみ、top 一致のみ、語順入れ替え・複数形・プロパティ名・C++/Swift・x86-64 を出題しない、YWP 未ゲート。
- 直す単位: 既存 2 項目は**そのまま維持**し、全数・層別・verdict 精度の新項目を追加する（§3.6）。

**D10. テスト配線漏れ**
- 原因: §1.7 の 5 本が canonical runner から外れている（EP-005 相当）。
- 直す単位: `pinpoint:test` スクリプトに集約し `npm test` から呼ぶ。配線漏れを検出するテストを足す。

**D11. 「完全一致」の同値類が広すぎる**
- 症状: §1.8 の `shouldUseIDFV` / `m_Callback` で confirmed の誤り。
- 原因: `normalizeFieldName`（`goals.js:303`）が先頭 `_`・`m_`・`s_`・`g_` を除き、小文字化してから比べる。そのため、綴りが本当に同じもの・大文字小文字だけ違うもの・接頭辞だけ違うものが、全部同じ `field-name-asked`（LR 400、NAME 上限 120 まで）になる。打ち込まれた綴りそのものとの一致を区別する段が無い。
- 直す単位: 名前一致を段で分ける。「綴りが完全に同じ（先頭 `_` だけ無視）」＞「大文字小文字・`m_` 等の接頭辞だけ違う」＞「語並び」＞「語の被覆」。各段は別の証拠コードにして、LR は §3.4 で推定する。特定の接頭辞や名前で分岐しない。

**D12. 検証の有無が confirmed を決め、正解が検証できない形だと誤った候補が confirmed になる**
- 症状: §1.8 の confirmed 誤り 5 件はすべて「正解が未検証、勝者が検証済み」。
- 原因: D2（検証できない形）と D6（検証枠）と、`decide` が「top が検証済み」かだけを見て「2 位以下に未検証の有力候補が残っていないか」を見ないこと。
- 直す単位: confirmed の条件に「名前の証拠で top 以上の候補が未検証のまま残っていない」を加える（§3.5 の停止規則と同じ判定を使う）。新しい例外分岐ではなく、判定の前提条件として入れる。

---

## §3. 目標アーキテクチャ

### 3.1 モジュール分割（JS）

| 新モジュール | 責務 | 置き換え元 |
|---|---|---|
| `js/pinpoint/candidates.js` | クラス表 → 候補、名前一致の分類（asked/sequence/words/vocab）、文脈 | `pinpoint-legacy.js` :137-260, :360-583 |
| `js/pinpoint/evidence-build.js` | 候補 → 証拠（型クラス中立） | `buildFieldCandidate` |
| `js/pinpoint/rank-core.js` | prior・fuse・停止規則つき検証ループ・decide の**唯一の核** | legacy :255-320 と facade :929-972 |
| `js/pinpoint/verify-adapter.js` | WASM アクセサ/フィールドアクセス検証の呼び出しと結果 → 証拠変換 | `verify.js` の `verifyAccessor` / `fieldUse` 利用部 |
| `js/pinpoint.js` | 公開 API・キャンセル・予算・キャッシュ・JEV・C++ preference | 現 facade（ランキング再計算は削除） |
| `js/analysis/objc-runtime-helpers.js` | ランタイムヘルパ ABI の**唯一の表**（データ） | 3 か所の表 |

`js/pinpoint-legacy.js` は移行完了後に削除。公開 export 名は `js/pinpoint.js` から維持する（既存 import 先を壊さない）。

### 3.2 型クラス中立の構造証拠

- `size-fits` を廃止し `storage-consistent`（STRUCTURAL）に置き換える: 「宣言型の幅と種類が、目的の期待型と矛盾しない」。期待型が不明なら、プリミティブとポインタの**両方に同じ強さ**で付くか、**両方に付かない**。
- 測定版（getter で実測した幅 = 宣言幅）も型クラスで分岐しない。ポインタは 8 バイト（arm64/x86-64）で実測一致を判定する。
- `typeFits` は `'fit' | 'conflict' | 'unknown'` のまま。自由入力の目的語から期待型を推す場合（「時刻」→ double/NSDate/int64 のどれでも可）は「どれでも可」を表現でき、片側だけを優遇しない。

### 3.3 WASM 側の責務（`cpp/src/analysis/`）

新規 `cpp/src/analysis/field_access_verifier.{hpp,cpp}`、export `hex_verify_field_access_batch`:
- 入力: 関数ごとの {コードバイト, 開始 VA, アーキ (arm64/x86_64), 呼出規約 (darwin-arm64 / sysv / win64 / swift), self の入口レジスタ}、問い {offset, size, mode: getter|setter|any}、ヘルパ呼び出し先表 {スタブ VA → helper id}、ivar offset 変数表 {VA → 定数オフセット}。
- 出力（固定レイアウト、static_assert、v1）: {getter, setter, exclusive, fromArgument, measuredSize, via: direct|indexed-ivar|getProperty|setProperty|setProperty4|storeStrong|loadWeak|storeWeak|copyStruct|swift-self|cxx-this, otherOffsets, completeness: exact|partial|unsupported|truncated}。
- 実装する認識: 直接/レジスタ添字（ivar offset 変数解決）、tail call と bl の両方のヘルパ呼び出し、引数レジスタの即値/番地の後方追跡（mov/movz/movk/add/adrp+ldr）、ARC identity ヘルパ（retain/autorelease 系）通過、arm64e PAC（`retaa`, `braa` 等）、x86-64 の `mov rax,[rdi+off]; ret` / `mov [rdi+off], rsi` / Win64 版。
- 既存 `hex_scan_arm64_rmw_fields` / `hex_scan_x86_64_rmw_fields` を「クラスメソッドがそのオフセットを触るか」の走査に使う（新しい走査器を作らない）。
- 0-import、サイズ予算（raw ≤ 4 MiB / gzip ≤ 1.5 MiB）を守る。

JS に残すもの: 目的の解釈、名前一致、証拠の組み立て、LR 表、fuse/decide、ランキング、説明文、UI。理由: 方針（policy）であり軽く、テスト容易で、単一の真実として JS にあるため。

### 3.4 LR 推定と校正

- 新規 `tools/pinpoint/build-labeled-corpus.mjs`: 3 本の実バイナリから、メタデータを正解とする問いを**全数**生成（完全一致、末尾 2 語、先頭 2 語、語順入れ替え、複数形ゆれ、プロパティ名、C++ 名前付きメンバ、Swift stored property）。各候補の証拠ベクトルと正誤を JSONL に出す（バイナリ本体は含めない）。
- 新規 `tools/pinpoint/fit-evidence.mjs`: 証拠コードごとの LR を正例/負例の頻度比（Laplace 平滑化）で推定し、**leave-one-binary-out** で検証。family 上限も同じデータで決める。出力 `js/pinpoint/evidence-table.v2.json`（版、コーパス digest、推定日時ではなくコーパス SHA を identity にする）。
- 校正曲線（単調）を同じ手順で作り、`fuse({calibration})` に渡す。`calibrated:true` の時だけ UI に確率表現を許す。
- 手で数値を書き換えることは禁止。表の変更は必ずこのツールの再実行で行う。

### 3.5 検証の停止規則

- 全候補（上限 400）の安いアクセサ証明を WASM バッチで 1 回実行（関数数で予算化）。
- その後の deep（クラスメソッド走査）は「top と 2 位の判定が、未検証候補の最良ケースで覆り得る」間だけ続ける。覆り得ない候補は検証しない。予算切れは `missing: ['verification-budget']` と未検証候補数を返す（無言で止めない）。
- recall lane と C++ も同じ規則で検証対象になる。
- confirmed の前提条件（D12）: 「名前の証拠が top 以上の候補が、未検証のまま残っていない」。残っていれば、検証を続けるか、confirmed を出さず `missing: ['unverified-rival']` を返す。

### 3.6 評価の拡張（既存は弱めない）

- 既存 `pinpoint` / `pinpoint-partial`（40 サンプル、BattleCats/TsumTsum = 1.0）は**そのまま**。
- 追加 feature（`tests/accuracy-base.mjs` に追記、`tests/accuracy-partitions.json` の `pinpoint` パーティションに追加）:
  - `pinpoint-full`: 一意な名前の全数（stride なし）。
  - `pinpoint-partial-full`: 末尾 2 語・先頭 2 語・語順逆転・複数形の全数（§1.8(b) の計測と同じ出題規則。現状 94.0–98.0%）。
  - `pinpoint-exact-identity`: 大文字小文字だけ違う・`m_` 等の接頭辞だけ違う同名フィールドがあるときの完全一致（D11）。
  - `pinpoint-typeclass`: プリミティブ / ポインタ / ObjC オブジェクトで層別した正解率（層間の差がゲート）。
  - `pinpoint-verdict`: confirmed の precision = 1.0、likely の precision、false-confident 件数 = 0。
  - `pinpoint-cxx` / `pinpoint-swift`: C++ 名前付きメンバ・Swift stored property（YWP をここでゲート）。
- `tests/accuracy-gate.mjs` に上記の floor を追加。YWP に `pinpoint` 系のゲートを足す（出題 0 件なら N/A ではなく「出題 0 = 失敗」とするか、出題可能な C++/Swift 項目で測る）。

---

## §4. 段階的実装プランと並列レーン

### 4.1 フェーズ（依存順）

| Phase | 内容 | 依存 |
|---|---|---|
| P0 | ベースライン: §1.8 の実測を正式なツールで再現して記録（現状 TsumTsum `pinpoint-partial` は 0.975 で不合格）。現行の全 pinpoint テストと accuracy の結果を記録。§1.7 の未配線 5 本を `pinpoint:test` に集約。ラベル付きコーパス生成器（3.4）を作り、D1/D2/D6 の影響を数で出す（型クラス別正解率、アクセサ検証の失敗理由別件数、検証枠外で正解だった件数） | なし |
| P1 | ヘルパ ABI 表の単一化（`objc-runtime-helpers.js`）。`dataflow-legacy` / `dataflow-semantic` が同じ表を読む。semantic に pointer helper を追加 | P0 |
| P2 | WASM `hex_verify_field_access_batch`（3.3）＋ネイティブテスト＋ JS アダプタ。JS `verifyAccessor` との差分をコーパスで出し、WASM が上位互換であることを示す | P1 |
| P3 | ランキング核の単一化（3.1 `rank-core.js`）。facade の再 fuse を削除。出力が P0 と同一であることを確認してから次へ（純粋なリファクタ） | P0 |
| P4 | 型クラス中立の構造証拠（3.2）と C++ 事前証明の統一（D7） | P3 |
| P5 | 停止規則つき検証（3.5）。verify-adapter を WASM に切替 | P2, P3 |
| P6 | LR 推定・校正（3.4）。新しい表と校正曲線を有効化。`byRecallLane` のレーン強制が不要になったことを測ってから撤去（不要と示せなければ残し、理由を記録） | P4, P5 |
| P7 | 評価拡張（3.6）とゲート追加。`pinpoint-legacy.js` と `verify.js` の旧実装削除 | P6 |

### 4.2 10 レーン（ファイル所有は重ならない）

| レーン | 担当 | 所有パス |
|---|---|---|
| L1 | 候補生成・名前一致 | `js/pinpoint/candidates.js`, `js/goals.js`（matchField/typeFits/accessorKind/正規化） |
| L2 | 証拠組み立て（型クラス中立） | `js/pinpoint/evidence-build.js` |
| L3 | ランキング核・停止規則 | `js/pinpoint/rank-core.js`, `js/pinpoint.js` |
| L4 | 判定・LR 表・校正 | `js/evidence.js`, `js/pinpoint/evidence-table.v2.json` |
| L5 | WASM アクセサ検証器 | `cpp/src/analysis/field_access_verifier.*`, `cpp/tests/test_field_access_verifier_native.cpp` |
| L6 | ヘルパ ABI 表・Dataflow 統一 | `js/analysis/objc-runtime-helpers.js`, `js/dataflow-legacy.js`, `js/dataflow-semantic.js` |
| L7 | JS 検証アダプタ・旧 verify 退役 | `js/pinpoint/verify-adapter.js`, `js/verify.js`, `js/analysis/wasm-suite.js`（呼び出し追加分） |
| L8 | ラベル付きコーパス・LR 推定ツール | `tools/pinpoint/**` |
| L9 | 評価拡張・ゲート | `tests/accuracy-base.mjs`（追記のみ）, `tests/accuracy-gate.mjs`, `tests/accuracy-partitions.json`, `tests/pinpoint-*.test.mjs`（新規） |
| L10 | 独立検証（製品コードを持たない） | 反例クエリ生成、層別差分、回帰再現、敵対的レビュー |

統合オーナー（親）だけが触る: `package.json`、`scripts/build-wasm.mjs`、生成物（`wasm/hex_engine.wasm`, `js/core/hex-engine-wasm.js`, `userscript/*`）、`.github/workflows/**`。

### 4.3 各レーンの受入条件

- L1: 語順入れ替え・複数形・略語境界・プロパティ名の単体テスト。名前一致の段（D11: 綴り完全一致 ＞ 大文字小文字・接頭辞違い ＞ 語並び ＞ 被覆）が別の証拠コードで出ること。`matchField` の既存フィールドは維持し、段は追加フィールドで返す。
- L2: 同一の目的・同一の宣言幅で、プリミティブとポインタの構造証拠の LR が等しいことのテスト。
- L3: P3 時点で全テスト・accuracy 出力がベースラインと完全一致。重複定義（`byRecallLane`/`pinpoint`/`bestVerdict`）が 0。
- L4: 表は L8 ツールの出力からのみ生成されることを検査するテスト（手編集検出）。`calibrated:true` 経路のテスト。
- L5: ネイティブテストで全 `via` 種別 × arm64/arm64e/x86-64(SysV/Win64) を網羅。0-import、サイズ予算内。
- L6: 3 か所の表が 1 つになり、旧表の定義が 0。dataflow の既存テスト全緑。
- L7: WASM 不在時は「検証なし（unverified）」で fail-closed し、JS で同じ検証を再実装しない。
- L8: コーパス生成が決定的（同一入力 → 同一 SHA）。leave-one-binary-out の結果を記録。
- L9: 既存 feature と閾値を一切変えない差分であること（diff で確認）。新 feature の floor を追加。
- L10: 各ラウンドで新しい反例を出すか、「0 件」を証拠付きで報告。

---

## §5. 最終実行プロンプト

```text
<role>
あなたは rhgrive3/hex-ida の Pinpoint 実装リード（統合オーナー）です。
10 レーンのサブエージェントを常時稼働させ、ループ改善で Pinpoint を根本から完成させます。
</role>

<must_read_first>
ブランチ claude/hex-ida-architecture-design-ev9u1w にある
  docs/HEX_PINPOINT_COMPLETION_PROMPT.md（調査結果 §1、構造的欠陥 §2、目標設計 §3、計画 §4）
を最初に全部読む。続けて docs/HEX_COMPLETION_GOAL.md と docs/ENGINEERING_PROCESS_GUARDRAILS.md を読む。
作業は main から切ったブランチで行い、設計書の事実（ファイル・行番号）を main の最新で再確認してから始める。
</must_read_first>

<goal>
Pinpoint（候補生成・名前一致・スコア・判定・検証・WASM/JS 境界）を、クラス単位の根本原因から直す。
対象の欠陥は設計書 §2 の D1–D12:
 D1 ポインタ/プリミティブで構造証拠・検証証拠が非対称
 D2 objc_getProperty / objc_setProperty* / objc_storeStrong / objc_loadWeakRetained / 非脆弱 ivar /
    Swift self(x20) / C++ this / x86-64 のアクセサが検証できない
 D3 アクセサ・ヘルパ ABI の知識が verify.js / dataflow-legacy.js / dataflow-semantic.js に 3 重
 D4 js/pinpoint.js が legacy の結果を別 prior で再 fuse/再 decide する二重ランキング核
 D5 NAME 上限 120 と検証 LR 40 のバランス崩壊（レーン強制で隠れている）
 D6 VERIFY_ROUND=4 × MAX_ROUNDS=3 の検証枠と、recall lane / C++ の未検証による観測バイアス
 D7 C++ 名前付きメンバだけ逆アセンブルなしで access-verified を得る
 D8 LR が手設定で未校正（fuse の calibration が本番で未使用）
 D9 評価が 40 サンプル・ObjC のみ・top 一致のみで、YWP は pinpoint 未ゲート
 D10 pinpoint 系テスト 5 本が npm test に配線されていない
 D11 「完全一致」が大文字小文字・m_ 等の接頭辞違いまで同じ field-name-asked になる
 D12 正解が未検証の形だと、検証済みの別候補が confirmed になる（false-confident）

現状（main @ 6ec8109、設計書 §1.8 の実測）:
 - TsumTsum の既存ゲート pinpoint-partial は 0.975（39/40）で不合格。YWP は pinpoint 系が出題 0 件（N/A）。
 - 層別 150 問×4 種: 正解率 94.0–100%、confirmed の誤りが BattleCats 1/102・TsumTsum 4/114。
 - 外れはすべて「正解は候補リストにあるが順位か判定が誤り」。候補生成の取りこぼしは 0。
 - confirmed は primitive に偏る（object は 1/274・1/266 だけ）。正解のアクセサの約 1/3 が未検証
   （レジスタ添字 ivar、objc_setProperty*、objc_storeStrong、weak 系、objc_getProperty、40 命令超）。
</goal>

<completion_gates>
すべて同じ exact commit SHA で真のときだけ「完了」:
1. ユニット: npm test と npm run check が全緑。pinpoint 系テストは新設の `npm run pinpoint:test` に集約され、
   設計書 §1.7 の未配線 5 本を含む全 pinpoint テストが canonical runner から実行されている。
2. 実バイナリ: BattleCats / TsumTsum / YWP の 3 本で
   - 既存 feature `pinpoint` と `pinpoint-partial` が 100%（YWP は現在 N/A。YWP で出題できる
     C++/Swift フィールドの問いを追加し、そこで 100% を示す。出題 0 件を合格扱いしない）。
   - 追加 feature（設計書 §3.6）: pinpoint-full / pinpoint-partial-full / pinpoint-exact-identity / pinpoint-typeclass /
     pinpoint-verdict / pinpoint-cxx / pinpoint-swift の floor を満たす。
     confirmed の precision は 1.0、false-confident は 0 件、型クラス間の正解率差は floor 以内。
3. Invariant Gates: tools/validation/invariant-gates.mjs を含む既存ゲートが全緑。WASM は 0-import、
   raw ≤ 4 MiB / gzip ≤ 1.5 MiB。C++ ネイティブテスト全緑（本数は減らさない）。
4. 境界: アクセサ/フィールドアクセスの命令レベル検証は WASM（cpp/src/analysis/field_access_verifier.*）
   だけが行う。ランタイムヘルパ ABI 表は js/analysis/objc-runtime-helpers.js の 1 つだけ。
   ランキング核は js/pinpoint/rank-core.js の 1 つだけ。旧実装（pinpoint-legacy.js、verify.js の
   重複部分、3 か所のヘルパ表、2 か所の byRecallLane / pinpoint() / bestVerdict()）が残っていない。
5. LR 表と校正曲線は tools/pinpoint/ のツール出力からだけ生成され、コーパス SHA を identity に持つ。
</completion_gates>

<prohibitions>
- 特定のクエリ文字列・フィールド名・クラス名・ゲーム名・バイナリ名による分岐やハードコード。
- ランキングや判定への場当たり的な例外分岐（「この条件のときだけ順位を上げる」型の局所修正）。
  既存の例外（byRecallLane のレーン強制、P4 の trusted 2-group）は、データで不要と示した場合だけ撤去し、
  示せなければ理由を記録して残す。新しい例外は追加しない。
- テスト・閾値・サンプル・分母・正解判定を緩めること。既存 accuracy feature と floor は変更しない（追加のみ）。
- LR・上限・しきい値の手編集。数値は必ずツールの再実行で変える。
- WASM 検証器と同じ検証を JS に再実装すること。WASM が使えないときは「未検証」で fail-closed。
- 根拠のない名前・型・確率の表示。校正されていないスコアを確率として見せること。
- 生成物（wasm/hex_engine.wasm, js/core/hex-engine-wasm.js, userscript/*）をレーンがコミットすること。
</prohibitions>

<design>
設計書 §3 に従う。要点:
- JS 分割: js/pinpoint/candidates.js（候補・名前一致）/ evidence-build.js（型クラス中立の証拠）/
  rank-core.js（prior・fuse・停止規則つき検証・decide の唯一の核）/ verify-adapter.js（WASM 呼び出し）。
  js/pinpoint.js は公開 API・キャンセル・予算・キャッシュ・JEV・C++ preference だけ。既存 export 名は維持。
- 構造証拠: size-fits を storage-consistent に置換。期待型が不明ならプリミティブとポインタに同じ強さで
  付くか、両方に付かない。実測幅の一致もポインタ（8 バイト）に同じ規則で適用する。
- WASM: hex_verify_field_access_batch（固定レイアウト + static_assert、v1）。
  入力 = 関数バイト・VA・アーキ・呼出規約・self 入口レジスタ・{offset,size,mode}・ヘルパ呼び出し先表・
  ivar offset 変数表。出力 = getter/setter/exclusive/fromArgument/measuredSize/via/otherOffsets/completeness。
  via = direct | indexed-ivar | getProperty | setProperty | setProperty4 | storeStrong | loadWeak |
        storeWeak | copyStruct | swift-self | cxx-this。
  arm64 / arm64e(PAC) / x86-64 SysV / Win64 を扱う。クラスメソッド走査は既存の
  hex_scan_arm64_rmw_fields / hex_scan_x86_64_rmw_fields を使い、新しい走査器を作らない。
- ヘルパ ABI 表: objc_getProperty(self,_cmd,offset,atomic) は offset=x2、
  objc_setProperty(self,_cmd,offset,value,atomic,copy) は offset=x2/value=x3、
  objc_setProperty_{atomic,nonatomic}[_copy](self,_cmd,value,offset) は value=x2/offset=x3、
  objc_storeStrong / objc_storeWeak / objc_initWeak / objc_loadWeakRetained 等は番地（self+offset）渡し。
  実装前に objc4 の宣言で引数順を確認し、出典を表に残す。
- 検証の停止規則: 全候補の安いアクセサ証明を WASM バッチで 1 回。deep 走査は「未検証候補の最良ケースで
  top/2 位が覆り得る」間だけ続ける。予算切れは missing に理由と未検証数を出す。recall lane と C++ も対象。
- LR 推定: tools/pinpoint/build-labeled-corpus.mjs（全数・層別の問いと証拠ベクトル、決定的）→
  tools/pinpoint/fit-evidence.mjs（頻度比 + 平滑化、leave-one-binary-out、family 上限も推定）→
  js/pinpoint/evidence-table.v2.json と単調校正曲線。fuse({calibration}) を本番で使う。
</design>

<phases>
設計書 §4.1 の順に進める。前フェーズの完了条件が exact SHA で真になるまで次を統合しない（先行実装は可）。
 P0 ベースライン記録（§1.8 を正式ツールで再現）・未配線テスト集約・コーパス生成器・D1/D2/D6/D11/D12 の影響を数で出す
 P1 ヘルパ ABI 表の単一化（dataflow 2 系統も同じ表を読む）
 P2 WASM 検証器 + ネイティブテスト + JS アダプタ（JS verifyAccessor の上位互換をコーパスで示す）
 P3 ランキング核の単一化（純リファクタ。出力がベースラインと完全一致することを確認）
 P4 型クラス中立の構造証拠と C++ 事前証明の統一
 P5 停止規則つき検証、verify-adapter を WASM に切替
 P6 LR 推定・校正の有効化、例外分岐の要否をデータで判断
 P7 評価拡張とゲート追加、旧実装の削除
</phases>

<swarm_protocol>
常に 10 レーン（設計書 §4.2 の L1–L10、所有パスは重ならない）を稼働させる。
- 各レーンへの指示には: 目的 / 所有パス / 禁止事項 / 必須テスト / 受入条件（設計書 §4.3）を書く。
- 現フェーズで仕事が無いレーンは、反例クエリ生成・層別差分・敵対的レビュー・ベンチ分析を担当する。
- ループ: 実装 → レーン単独テスト → L10 反例 → 親が候補マージツリーで全ゲート →
  最初の決定的乖離を特定して担当レーンへ最小再現付きで返す → 繰り返す。
- 止まったレーンの残り作業は、変更ファイルとテスト状況を添えて別レーンへ渡す。
- レーンの完了報告は、親が差分・テスト・CI・accuracy 結果で確かめてから受け入れる。
- 生成物の再生成とコミットは親だけ。
</swarm_protocol>

<verification>
ローカル（毎ループ）:
  npm run pinpoint:test                                   # P0 で新設、全 pinpoint テストを集約
  node --test tests/pinpoint-*.test.mjs
  node tests/evidence-verdict.mjs
  npm run test:cpp-native                                 # P2 以降は field_access_verifier を含む
  node scripts/build-wasm.mjs                             # 0-import とサイズ予算（親のみコミット）
  node tools/validation/invariant-gates.mjs
  node tools/pinpoint/build-labeled-corpus.mjs --check    # 決定性（同一 SHA）
  node tools/pinpoint/fit-evidence.mjs --check            # 表がツール出力と一致
  node scripts/run-quiet-command.mjs --label check -- npm run check
実バイナリ（CI、exact SHA）:
  npm run fixtures:large で 3 本を SHA-256 一致で取得し、
  .github/workflows/cross-binary-accuracy.yml の pinpoint パーティションを 3 ターゲットで実行、
  tests/accuracy-gate.mjs を通す。run ID・結論・artifact（accuracy-*.json）を記録する。
失敗時の切り分け:
  1. どの層で最初に外れたかを特定する: 候補に正解が無い（L1）→ 正解はあるが証拠が足りない（L2/L5/L7）→
     証拠はあるが順位が負ける（L3/L4）→ 順位は正しいが verdict が過大/過小（L4）。
  2. 型クラス別・via 別・クエリ種別別の層別結果で、局所ではなくクラス単位の原因かを確認する。
  3. 最小再現（クラス表の断片 + 関数バイト）をテストとして先に追加し、それを緑にする修正だけを入れる。
「完璧」と報告してよい条件:
  completion_gates の 1–5 がすべて同じ exact SHA で真、L10 の直近ラウンドの新規反例 0、
  accuracy を同じ SHA で 2 回実行して結果が一致。1 つでも欠けたら完了と言わない。
  本当に塞がれた項目があれば、他を全部終えてから、具体的なブロッカーを 1 文で書く。
</verification>

<ledger>
docs/PINPOINT_COMPLETION_LEDGER.md を唯一の進捗記録にする:
ベースライン値、層別の正解率、via 別の検証成功数、LR 表とコーパスの SHA、各フェーズの exact SHA /
CI run ID / 結論 / ブロッカー（1 文）。
</ledger>

<first_actions>
1. 必読文書を読み、§1 の事実を main の最新で再確認して台帳を作る。
2. P0 を 10 レーンで開始: L9 = pinpoint:test 集約と配線漏れ検出テスト、L8 = コーパス生成器、
   L10 = 現行の層別失敗の洗い出し、L5 = WASM 検証器のインターフェース草案とネイティブテスト雛形、
   L6 = 3 か所のヘルパ表の差分表、残りレーン = D1/D2/D6 の影響計測と反例準備。
3. P0 の結果（数値）を台帳に書いてから P1 と P3 を並列で始める。
</first_actions>
```
