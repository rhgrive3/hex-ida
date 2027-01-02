# WO-1: ARM64 デコンパイラの正しさの回復と、IR v2 への正しい移行

対象: リード 1 体 + サブエージェント 10 体。期間の目安 3〜5 週。
上位の文書: `docs/HEX_ROADMAP_V3.md`（以下「ロードマップ」）。まずその §0〜§6 を読むこと。
前提の決定: ロードマップ D-1 = **R**（本番の採用経路を `6ab8cfd1` に戻してから、新しい経路を影で直す）。D-1 = F の場合は §9 を読む。

---

## 0. あなた（WO-1 リード）への依頼

```text
あなたは rhgrive3/hex-ida の ARM64 デコンパイラの責任者（リード）です。
10 体のサブエージェントを使い、この作業書の R → Q → F → S → C の段を、この順で完了させてください。
各段の「受け入れ」が exact SHA の CI で真になるまで、次の段の PR を main に入れてはいけません
（Q と F は並列で作業してよい。main に入れる順番だけを守る）。

最初に読むもの（この順）:
  1. docs/HEX_ROADMAP_V3.md（全体。特に §0 の事実、§2 の決定、§4 のゲート、§5 の持ち主、§6 の約束）
  2. この作業書（全体）
  3. docs/ENGINEERING_PROCESS_GUARDRAILS.md（MUST / MUST NOT はマージを止める）
  4. docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md の §2（D1〜D12）と §4（W1〜W7）。履歴として。
  5. docs/HEX_P5W_WORK_ORDERS.md。W3a〜W4c の API の説明として。

あなたが触ってよい範囲はロードマップ §5 の「WO-1」の行だけです。
生成物（wasm/hex_engine.wasm、js/core/hex-engine-wasm.js、userscript/*、MANIFEST.json）は
WO-2 の統合列車でだけコミットします（R0 だけは WO-2 の統合レーンと同じ PR）。
```

---

## 1. 今の状態（確認済み。詳細はロードマップ §0.1）

- 本番: `hex_engine_decompile_arm64` → `try_emit_arm64_ir_pipeline`（250 行）→ `build_and_optimize_arm64_ssa` → `run_ir_c_backend`（型なし、呼び出しの ABI なし、`darwin_abi` なし、`call_arg_roots` なし）。失敗すると JS の `baseDecompile` に黙って切り替わる。
- 型つきの経路 `decompile_arm64_ir_v2`（`cpp/src/decompiler/ir/ir_decompile.cpp`）は、`hex_engine_decompile_arm64_ir_v2_probe` からしか呼ばれない。同じ C 出力部品を使うので、同じ誤りを持つ。
- 誤りの一覧（全部、再現ケースあり。ロードマップ §8 の `auditA/mycases.json`）:

| ID | 誤り | 場所 |
|---|---|---|
| E1 | PHI の代入を出さない（ループの中身が空、未初期化の値を返す） | `ir_c_backend.cpp` の materialize と文の生成（PHI を飛ばす） |
| E2 | SELECT の operand の取り違え | `ir_ssa.cpp:1756` と `ir_c_backend.cpp:562-566` |
| E3 | 扱えない op が宣言のない名前になる（`default: make_var_for_inst`） | `ir_c_backend.cpp` の `build_inst_rhs` |
| E4 | `OP_FP_MOV` の即値が 0 になる | `ir_c_backend.cpp:553` |
| E5 | 呼び出しの引数が x0〜x2 だけ、FP の引数と戻り値（v0〜v7）が無い | `ir_ssa.cpp` の `DEC_BL` / `DEC_BLR`（1975 / 1994 行付近） |
| E6 | 引数の名前が ABI の番号ではなく「使われた順」。sp が引数になる | `ir_naming.cpp:388-424` |
| E7 | 符号と幅が無い。`void` の関数が値を返す。整数を `*` や `->` で参照 | `arm64_ir_pipeline.cpp:160-166`、型マップを渡していない |
| E8 | `loss_flags` がいつも 0 | `engine_runtime.cpp:204` |
| E9 | 作業領域 1.5 MiB で、呼び出しの多い関数は 96〜448 語で失敗 | `engine_runtime.hpp:25`、SSA のメモリ |
| E10 | 印字の 256 KiB 切り捨てを見ていない、linemap 2048 件で切れる | `arm64_ir_pipeline.cpp:173, :21` |
| E11 | ObjC メソッドが既定モードで JS に回る、`symbolFor` と rodata が効かない | `hex-engine-bridge.js:6177`、`:3890`、`engine_runtime.cpp:298-310` |
| E12 | プロローグ / エピローグの callee-saved の退避が `t_1d` などで見える | SSA の `OP_CALLEE_SAVED` と C 出力 |
| E13 | Swift の x20〜x22 が DCE の根に入らない（v2） | `ir_decompile.cpp:30-31` |
| E14 | W4b の型推論の予算が効かない | `ir_decompile.cpp:321-326` |
| E15 | `user_ctx_applied` が「適用した」ではなく「有効」を表す | `ir_decompile.cpp:42-48, 416`、`engine_runtime.cpp:206` |
| E16 | W3d の G14 チェックが G14 を確かめていない（clobber の種類の読み方も誤り） | `test_ir_decompile_e2e_native.cpp:34-60` |
| E17 | JS の後処理が新しい出力に当たって壊す（`liftReexecutableLines` の正規表現が改行をまたぐ、字下げ 2 と 4 の違い） | `js/decompile.js`、`js/decompiler/ida-style.js` |
| E18 | #9906 の A03-03: Darwin のスタック上の構造体（16 バイト以下）を自然な境界に置く誤り。正しくは 8 バイト境界（clang で確認: `uint8, struct{int}, uint8` → sp+0, +8, +16）。テストのベクタも実装から作られていて、正しさを確かめていない | `js/targets/abi/darwin-arm64.js`、`cpp/src/abi/arm64_abi_classifier.cpp`、`tests/fixtures/abi-vectors/arm64-darwin.json` |
| E19 | #9869 が既存のテストの正規表現を新しい出力に合わせて緩めた（`local_frame_m8`、`L1:`、`(uintptr_t)` の 5 か所、ida-layout、reexecutable モード）。`js/decompiler/` の行数が +10,000 | #9869 の差分 |

---

## 2. 段の一覧

| 段 | 名前 | 目的 | 受け入れ（exact SHA の CI で） |
|---|---|---|---|
| R | Restore | 本番を `6ab8cfd1` の正しい経路に戻す。新しい SSA 経路は影にする | §3.4 |
| Q | Quality measurement | 実バイナリのコーパスと品質の測定を CI に入れ、golden の書き換えを止める | §4.5 |
| F | Fix | SSA → 型 → C の誤り E1〜E17 を直す | §5.4 |
| S | Shadow v2 | 本番の採用出力と IR v2 を、同じ入力で毎回比べる | §6.3 |
| C | Cutover | 基準を満たした関数の種類から IR v2 に切り替え、最後に古い経路と JS への切り替えを消す | §7.4 |

---

## 3. R 段: 本番を戻す（最初の 2〜3 日）

### 3.1 やること

1. `6ab8cfd1` から、6b で消したファイルを戻す（`git show 6ab8cfd1:<path>`）。
   - `cpp/src/decompiler/passes/arm64_{simple,memory,branch,fp_atomic,call,frame_bl,frame_vcall,frame_branch_bl,frame_multicall,objc,udf,global_thunk,general}_emit.{cpp,hpp}`
   - 旧 IR パイプライン（`6ab8cfd1:cpp/src/decompiler/passes/arm64_ir_pipeline.cpp`、4,559 行）は、**別の名前**で戻す: `arm64_legacy_ir_pipeline.{cpp,hpp}`、関数名 `try_emit_arm64_legacy_ir_pipeline`。今の 250 行の `arm64_ir_pipeline.cpp` は、影の経路として残す。
   - T0（Resident IR の emitter）と、`engine_runtime.cpp` の採用の順番（`kPasses[]`、T0 の判定、`reset_general_loss_flags`、rodata の slice、user_context の適用）を `6ab8cfd1` と同じにする。
   - 消したテストを戻す: `cpp/tests/test_arm64_*_emit_native.cpp` を `6ab8cfd1`（6b の前、536 件の確認を持つ版）の中身に戻す。`test_engine_runtime_native.cpp` と `tests/performance/wave7-expanded-parity.test.mjs` も、6a / 6b で弱めた確認を戻す。
   - `scripts/build-wasm.mjs` の TU の一覧に、戻したファイルを足す（新しい IR のファイルは残す）。
2. 6a 以降に入った**正しい**変更は残す: W1〜W4 の SSA / 型 / ABI の部品、`field_access_verifier`、#9906 の修正のうち旧ファイルに関係しないもの。旧ファイルに #9906 の修正が当たっていた場合（消す前のファイルに対する修正）は、その修正も当て直す。
3. 新しい経路は、フラグ `HEX_EMIT_FLAG_IR_SHADOW` のときだけ、採用が決まった**後**に、scratch の `ArenaScope` の中で走らせる（G8: 採用出力に触れない）。S 段で使う。
4. `hex_engine_decompile_get_emitter_id()` を本物にする: `DecompResult` に `uint8_t emitter_id` を足し、0 = 旧経路（T0 / kPasses / legacy ir_pipeline / general）、1 = IR v2。R 段ではいつも 0。
5. golden の記録を `6ab8cfd1` の記録に戻す（`git show 6ab8cfd1:tests/fixtures/decomp-golden/manifest.json`）。
6. E18 を直す: Darwin の 16 バイト以下の構造体のスタック引数を 8 バイト境界に戻す（JS と C++ の両方）。ベクタは**実装からではなく clang から**作る: 新しい `tools/abi/gen-darwin-oracle.mjs` が、ケースごとに C の呼び出しを書き、`clang --target=arm64-apple-darwin -O1 -S` のアセンブリから `str` / `strb` のオフセットを読んで期待値にする（clang が無い環境では CI の artifact を使う）。`gen-abi-vectors --check` は、このオラクルとの一致も見る。
7. E19: #9869 で緩めたテストの正規表現を、R 段の後の旧出力に合わせて**元の厳しさ**に戻す。戻せないものは、関数ごとに理由を台帳に書く。
8. JS 側: 6a / 6b で消した、旧出力のための JS の処理（`postprocessWasmGeneralC` など）が残っているか確かめる。消えていたら戻す。#9869（ida-supremacy）の JS の変更が、新しい出力を前提にしていないかを確かめ、前提にしていた所は一覧にする（直すのは F 段の後でよい。今は旧出力と組み合わせて壊れないことだけ確かめる）。

### 3.2 レーン（10 体の割り当て例）

| レーン | 担当 |
|---|---|
| R-a | 旧 emitter の 13 組のファイルを戻し、ビルドを通す |
| R-b | 旧 IR パイプラインを `arm64_legacy_ir_pipeline` として戻す |
| R-c | `engine_runtime.cpp` の採用の順番、T0、rodata、user_context、loss flags を戻す |
| R-d | テストを戻す（`test_arm64_*_emit_native.cpp`、`test_engine_runtime_native.cpp`、wave7 parity） |
| R-e | #9906 の修正のうち、旧ファイルに当たっていたものを探して当て直す |
| R-f | JS 側の確認（postprocess、#9869 の前提、`classifyUnsupportedArm64Insn`） |
| R-g | 影の経路（IR_SHADOW）と `emitter_id` |
| R-h | 戻した WASM で、ロードマップ §0.1 のコーパス（1,077 関数）を走らせ、`6ab8cfd1` と同じ数字になるか比べる |
| R-i | R-h で違いが出た関数の原因調べ |
| R-j | E18（Darwin の並びと clang のオラクル）、E19（緩めたテストを戻す） |

### 3.3 落とし穴

- `6ab8cfd1` の後で、旧ファイルが使っていた共通の部品（`c_emitter`、`decomp_session`、`hex_abi.hpp` など）が変わっている。コンパイルが通っても出力が変わることがある → R-h のコーパス比較で必ず見つける。
- `JS_PARITY` の意味: `6ab8cfd1` では、`JS_PARITY` が立つと（Swift 以外で）旧 IR パイプラインを飛ばしていた。本番は `JS_PARITY` を付けるので、本番の 92% は general emitter（tier 14）だった。この挙動をそのまま戻す。
- サイズ: 6b で減った分（raw −346,820 B、gzip −79,385 B）が戻る。gzip の上限（1.5 MiB）の範囲内であることを確かめて台帳に書く。

### 3.4 R 段の受け入れ

- `node tools/decompiler/golden-snapshot.mjs --verify` が、**`6ab8cfd1` の記録のまま**で 45/45 通る（記録を書き換えない）。
- コーパス 1,077 関数で、成功率と `clang -fsyntax-only` の通過率が `6ab8cfd1` と同じ（±0.5% 以内。違う関数は 1 件ずつ理由を書く）。
- `node scripts/run-cpp-native-tests.mjs` が全部通る。戻したテストの確認の数が `6ab8cfd1` の数以上（G-STRENGTH）。
- 影の経路を有効にしても、採用出力がバイト一致（G8）。
- exact SHA で C++ Native Tests（sanitize 込み）、Invariant Gates、Cross-binary accuracy が成功。run ID を台帳に書く。

---

## 4. Q 段: 品質を測る仕組み（R と並列で作業、R の後にマージ）

### 4.1 コーパス

- `tools/decompiler/corpus/build-corpus.mjs`: 次から、決定的に関数を取り出す（seed 固定、アドレス順）。
  - golden 45（`tests/fixtures/decomp-golden/manifest.json`）
  - `benchmarks/public/codefuse-arm64/inputs/*.bin`（ELF。`STT_FUNC` とサイズで切る）
  - `npm run fixtures:large` で取る 3 つの iOS アプリ（`LC_FUNCTION_STARTS` で切り、`__TEXT,__text` に収める）
  - 大きさの層ごとに件数を固定: 1〜16、17〜64、65〜512、513〜2048、2049〜8192 語。合計 **5,000 関数**を目標（監査では 1,077）。
  - 出力: `tools/decompiler/corpus/corpus-<version>.json`（関数の id、出どころ、語、名前、base）。大きいので、コミットするのは**取り出し方と SHA-256** だけ。実体は CI で作る（`fixtures:large` と同じ取り方）。
- 監査のスクリプト（ロードマップ §8 の `auditE/build_corpus.mjs`）を出発点にしてよい。

### 4.2 品質の指標（関数ごと）

`tools/decompiler/quality/measure.mjs` が、1 つの WASM と 1 つのコーパスについて、関数ごとに次を出す:
- 状態コード、`last_tier`、`emitter_id`、`loss_flags`
- 出力のバイト数、行数、`goto` の数、キャストの数
- **宣言のない名前の数**（C の字句解析で、宣言と使用を数える。正規表現ではなく、小さな字句解析）
- **空の本体**（`{ }` だけのブロック）
- `clang -fsyntax-only -std=gnu11`（`<stdint.h>` を前に付け、暗黙の関数宣言は許す）の成否と、エラーの種類ごとの数
- 呼び出しごとの引数の数、`/* arguments unknown */` の数
- 時間（ms）は記録するが、**判定には使わない**（ロードマップ G-CLOCK）

集計（`aggregate.mjs`）: 大きさの層ごとの成功率、上の指標の合計と分布、前回の main との差。

### 4.3 動かして確かめる（re-exec）

- すでにある `tests/public-benchmark/reexec-harness` と `*-reexec.yml`（humaneval / mbpp / bringup / exebench）を、ARM64 の WASM の出力で走らせる。関数を元のプログラムに差し戻して、動きが同じかを見る（DecompileBench / CODEFUSE-DeBench と同じ考え方。ロードマップ §8 の参考文献）。
- 指標: 再コンパイルできた割合、動きが一致した割合。

### 4.4 ゲート

- **G-GOLDEN**（`tools/validation/golden-rebaseline-gate.mjs`）: `tests/fixtures/decomp-golden/manifest.json` が変わった PR は、`tests/fixtures/decomp-golden/CHANGE.json`（変更前と変更後の指標、関数ごとの理由）が必須。全体のバイト数が 15% 以上減る、`clang` の通過数が減る、どれかの関数に宣言のない名前が増える、のどれかなら失敗。
- **G-RECOMPILE**（`.github/workflows/decompiler-quality.yml`、ファイルの追加は WO-2 経由）: exact SHA でコーパスを測り、前回の main より、成功率・`clang` 通過率・宣言のない名前・空の本体・re-exec 一致率のどれかが悪くなったら失敗。結果を artifact に出し、run ID を台帳に書く。
- JS の行数制限は 2026-12-07 に廃止。行数による実装制約は設けず、G-GOLDEN・G-RECOMPILE による品質評価を維持する。ただし G-RECOMPILE はネイティブ経路を測定し、G-GOLDEN は manifest の変更を検査するため、JS 出力の単独変更を直接検証した証拠にはならない。`js/decompiler/**` を変更する PR は変更した JS 経路を実行する既存の登録済み `pr-fast` / `pr-full` テストを実行し、変更内容に対応した出力テストを必ず追加または更新・登録して実行すること。出力不具合の修正では修正前に失敗し修正後に通る出力回帰テストを実行・登録する。出力を維持するリファクタリング・性能改善では、同一の入力・設定で基準版と候補版の出力が一致することを比較テストで示し、そのテストを実行・登録する。機能追加・仕様変更など意図的に出力を変える場合は、新しい期待出力を明示したテストを実行・登録し、基準版からの差分が意図した範囲に収まることも検証する。複数種類の変更を含む場合はそれぞれの条件を満たすこと（例: `node --test tests/decompiler/ida-expr.test.mjs tests/decompiler/ida-pointers.test.mjs tests/decompiler/ida-structure.test.mjs`）。対象の出力を比較し、exact HEAD のコマンド・結果を PR に記録する。既知失敗・スキップやネイティブのみの成功はこの証拠に代用しない。
- `golden-snapshot --verify` と `tests/decompiler/ir-shadow-gate.test.mjs` を、WO-2 のテスト登録表 `tests/registry/wo1.json` に入れる。

### 4.5 Q 段の受け入れ

- 5,000 関数のコーパスで、旧経路（R 段の後の main）の数字が台帳にある（run ID 付き）。
- G-GOLDEN、G-RECOMPILE が PR の前に走り、わざと悪くした PR（テスト用）で失敗することを確かめた記録がある。

---

## 5. F 段: SSA → 型 → C を直す（R の後、Q と並列）

ここで直すのは影の経路（IR v2）。本番は R 段の旧経路のまま。

### 5.1 設計の決定

1. **入口は `decompile_arm64_ir_v2` の 1 つにする**。250 行の `try_emit_arm64_ir_pipeline`（型なし）は、F 段の終わりに消す。影の経路も v2 を呼ぶ。
2. **SSA から出る前に、検証器を通す**。新しい `cpp/src/decompiler/ir/ir_c_validate.{hpp,cpp}`: C AST を 1 回たどって、(a) 宣言のない名前、(b) 扱っていない op（`default` に落ちたもの）、(c) 代入の無い PHI 変数、(d) `void` の関数の `return 値`、(e) 整数への `*` / `->`、(f) 切り捨てられた印字、を数える。1 つでもあれば `IRV2_VALIDATE`（新しい段 id）で失敗し、**壊れた出力を出さない**。これは S 段と C 段の安全装置になる。
3. **G9（事実を作らない）**: プロトタイプが分からない呼び出しの引数は「分からない」と出す（`/* arguments unknown */` と損失フラグ）。x0〜x2 を当てずっぽうで並べない。

### 5.2 直すもの（レーンごと）

| レーン | 直すもの | 中身 | テスト（最低限） |
|---|---|---|---|
| F-a | E1 PHI | SSA から出す（out-of-SSA）: 先行ブロックの終わりに並列コピー（parallel copy）を置く。critical edge は分割する。ループの PHI は「ループの前の初期化」と「ループの末尾の更新」になる。コピーの循環（swap）は一時変数で切る | `sum_to`、`conditional_value`、swap ループ、入れ子のループ、`switch` の合流。`test_ir_c_backend_native.cpp` に PHI のテストを 10 件以上 |
| F-b | E2 SELECT、E4 FP 即値 | operand の並びを SSA に合わせる（C 出力側を直す）。`OP_FP_MOV` の即値を浮動小数点の定数として出す（ビット列から決定的に 10 進文字列へ。ホストの浮動小数点演算を使わない） | `cset`、`csinc`、`csinv`、`csneg`、`cneg`、`fcsel`、`fmov d0,#1.0` |
| F-c | E3 op の網羅 | ROR、BFM（ubfx / sbfx / bfi）、CLZ、RBIT、REV、EXTR、FP_ABS / MADD / MSUB / SQRT / NEG、SMULH / UMULH、MSUB / MADD、SMULL / UMULL、CCMP / CCMN、アトミック RMW / CAS（`__atomic_*` の形で）、NEON / SYS / PAC は `__hex_neon_*` などの決まった名前の組み込み関数として出す。`default` は**検証器で失敗**にする | 監査で見つかった失敗の多い命令（ccmp 48 件、msub 21、dup 17、smull / smaddl 16、umaddl 14、fmadd 13、ushll 12…）ごとに 1 件以上 |
| F-d | E5 呼び出し | SSA の呼び出しは x0〜x2 を持つのをやめ、**常に W2a のスナップショット + 呼び出しの ABI 表**（`materialize_ssa_call_sites`）から引数を取る。プロトタイプが無ければ引数は「分からない」。v0〜v7、x8（sret）、戻り値の v0 / v1 を扱う。`call_arg_roots` は本番でも渡す | 5 引数、double 引数、HFA、sret、可変長（Darwin はスタック）、プロトタイプなし |
| F-e | E6 E12 引数とフレーム | 引数は ABI の番号で `a1..a8`（x0..x7）と `fa1..`（v0..v7）にする。sp と、callee-saved の退避（x19〜x30 の `stp` / `ldp`）は引数にも文にも出さない。sp 相対の読み書きを**スタックの局所変数**（`local_<offset>`、型は幅から）にする（新しい `ir_stack_slots.{hpp,cpp}`: sp / x29 の相対オフセットを SSA の上で追い、アドレスが外に出ない枠だけを変数にする。外に出る枠は配列として残す） | `greet`、`call5`、`loop_for_fixed`、`apply_damage`、`main`（frame_multicall） |
| F-f | E7 型 | `propagate_ssa_types` の結果を本番の C 出力で使う（W3b の `types` 入力）。整数の幅と符号は命令から（`sdiv` / `udiv`、`asr` / `lsr`、`b.lt` / `b.lo`）。32 ビットの演算は 32 ビットの型で出す。整数を参照するときは `*(T *)` のキャストを付ける。戻り値の型は、プロトタイプ → user_context → 命令（x0 / w0 / v0 / d0 / s0 の定義）の順で決め、`void` の関数が値を返さないようにする | `sdiv` と `udiv` が違う出力、`lsr w` が 32 ビット、`fadd d0` が `double` |
| F-g | E9 E10 容量 | SSA のメモリの見積もりを入力の大きさから出し、足りなければ `HEX_ERR_RESOURCE_LIMIT` と理由（OOM を UNSUPPORTED に変えない）。作業領域の上限を 8192 語で通るように決める（WASM のメモリ上限 64 MiB の範囲で。iPad の制約は WO-5 と相談）。`printed.truncated` と linemap の上限を見て、切れたら `partial` | 8192 語の直線、if の連続、呼び出しの多い 2048 語 |
| F-h | E11 名前と ObjC と rodata | JS が BL の行き先を先に解決して、`addr → name / prototype` の表を WASM に渡す新しい export（`hex_engine_decompile_set_callee_table(ptr, count)`）。TIL（`hex_til_lookup_symbol`）からもプロトタイプを引く。ObjC: `sel_table` を渡し、`-[Class sel]` の形で出す。rodata の slice を switch 表の復元に使う | `strcmp` の名前と引数、`-[Foo count]`、jump table |
| F-i | E13〜E16 | Swift x20〜x22 を根に入れる、型の予算を効かせる、`user_ctx_applied` を「AST に入れたら真」にする、W3d の G14 を作り直す（呼び出しの後の命令が、前に定義した caller-saved の値を直接使っていないことを確かめる。clobber の種類は `reg_class` で読む） | 各 1 件以上 |
| F-j | E17 JS 側と `loss_flags` | `emitter_id == 1` のとき、JS の後処理（`liftReexecutableLines`、`extractInferredParamStructs`、`idaStyleLines`、`formatCleanViewLines`）を**当てない**（P6-2）。`loss_flags` を正直にする（E8）。`classifyUnsupportedArm64Insn` の古い判定を消す | `emitter_id` で後処理が飛ぶテスト |

### 5.3 落とし穴

- PHI の並列コピーは、順番を間違えると値が壊れる（`a, b = b, a`）。必ず swap のテストを入れる。
- スタックの局所変数は、アドレスが外に出る枠（`add x0, sp, #16; bl f`）を変数にしてはいけない。外に出る枠は配列（`uint8_t local_buf_10[N]`）のまま。
- 決定性: 同じ入力で 2 回走らせてバイト一致。ハッシュ表の順番、ポインタの値で並べない。
- ホストの浮動小数点を使わない（freestanding、決定性）。

### 5.4 F 段の受け入れ（影の経路で、5,000 関数のコーパス）

- 検証器（§5.1-2）の失敗以外で、IR v2 の出力に E1〜E7 の誤りが 0 件（監査の再現ケースすべて + コーパス）。
- `clang -fsyntax-only` の通過率が 95% 以上（成功した関数の中で）。
- 成功率（検証器を通った割合）: 1〜512 語で 98% 以上、513〜8192 語で 90% 以上。
- 2 回走らせてバイト一致。
- native テストは追加だけ。既存の確認を減らしていない（G-STRENGTH）。

---

## 6. S 段: 影で毎回比べる

### 6.1 中身

1. `HEX_EMIT_FLAG_IR_SHADOW` のとき、採用が決まった後に IR v2 を最後まで走らせる（検証器を含む）。結果は新しい構造体 `HexIrShadowStatsV2`（先頭に `magic, version, size`）と export `hex_engine_ir_shadow_stats_v2` で返す。v1 の構造体と export は意味を変えずに残す。
2. 段 id: DECODE、CFG、SSA、CALL_ABI、TYPES、STACK、STRUCTURE、VALIDATE、PRINT、BUDGET、OOM。段ごとの失敗の数を、採用した tier ごとに持つ。
3. **成功の定義**: 検証器を通った C が出た。かつ到達可能なブロックがすべて AST にある。型や ABI の `partial` は成功に数えるが、件数を別に記録する。
4. 比べる: 同じ関数について、採用出力と IR v2 の出力の指標（§4.2）を並べ、「IR v2 のほうが悪い」関数を一覧にする。`tools/decompiler/ir-quality-compare.mjs`（W5b で作った）を、この形に合わせて直す。
5. 差分テスト（differential）: re-exec のベンチマーク（§4.3）で、採用出力と IR v2 の出力を両方動かし、結果が違う関数を一覧にする。

### 6.2 レーン

S-a: shadow v2 の構造体と export。S-b: 比較ツール。S-c: CI のワークフロー（WO-2 経由で追加）。S-d: 差分テスト。残りは F 段のレーンを続ける。

### 6.3 S 段の受け入れ

- コーパス 5,000 関数で、shadow v2 のレポートが exact SHA の CI の artifact として毎回出る。run ID を台帳に書く。
- 「IR v2 が悪い」関数の一覧が、1 件ずつ原因の分類（F のどのレーンか）付きで出る。

---

## 7. C 段: 切り替えと退役

**#10308 再確認:** 製品の単一 WASM 経路（MASTER 不変条件 12）と、C 段の受け入れ完了は別の事実である。`app.engineOnly` の設定、製品経路の拒否テスト、旧 API が外部埋め込みだけに残ること、一般の CI 成功は、いずれも G15 の代わりにならない。台帳の WO1-C は `pending` / `in_progress` を維持し、現行の製品拒否・検証器・品質ゲートを緩めない。`checkPhaseStatusConsistency` は、信頼できる G15 証拠の生成・検証経路が統合されるまでは WO1-C の `done` を拒否する（`REG-WO1-C-G15`）。

G15 証拠の未統合を解消するため、同一の固定コーパス、関数 ID・種類・分母、製品フラグ、コンパイラと active WASM の識別子、独立再実行の比較、失敗理由一覧を各 run の artifact に保存する。異なる exact SHA 2 回の artifact を台帳の実在 run ID と照合し、§7.2 の種類ごとの基準と §7.3 の退役条件を検査する。欠損、異なるコーパス／測定方法、同一 SHA の再試行、未比較の関数を成功に数えない。旧経路が採用された関数が 0 件であっても、分母や不明件数が欠損なら証拠ではない。単に `conclusion: success` を記入した行だけでは完了を承認しない。将来の信頼済み生成・検証経路の統合は、否定テスト付きで上記の fail-closed ブロッカーを置換する。 `public-benchmark` と `reexec` の製品測定入口は、ブラウザ起動時と同じ `engineOnly` を実際に設定した `openEngineOnlyProduct` を使う。旧 `openProduct` の互換モードによる測定や `productEngineOnly: true` のない記録は、出力が一致していても製品フラグの証拠に数えない。失敗理由を残して未検証に区分し、fresh receipt は異なるモードから再利用しない。これだけで G15 の種類別比較・連続2回の条件を満たしたとはみなさない。

### 7.1 切り替えの仕組み

- `engine_runtime.cpp` の採用の順番の**先頭**に IR v2 を置く。ただし次の両方が真のときだけ IR v2 の出力を採用する:
  1. 検証器を通った（その関数の出力に、誤りの印が 1 つも無い）。
  2. その関数の「種類」が切り替え済みの一覧にある。種類は、今その関数を採用している旧経路の tier（T0、kPasses[0..11]、legacy ir_pipeline、general）で分ける。
- どちらかが偽なら、今までどおり旧経路を使う。`loss_flags` に `IR_FALLBACK` と段 id を立てる。
- `emitter_id` を返し、JS は `emitter_id == 1` のとき後処理を当てない（F-j）。

### 7.2 種類ごとの基準（G15: 実バイナリのコーパス、本番のフラグ、exact SHA で測る）

その種類を切り替えてよいのは、**2 回続けて**（別の exact SHA で）次がすべて真のとき:
- その種類の関数で、IR v2 の成功率 ≥ 99%。
- IR v2 の出力が旧出力より悪くない関数（`clang` 通過、宣言のない名前、re-exec 一致、空の本体、引数の分からない呼び出し）が 99% 以上。悪くなる関数は 1 件ずつ理由を台帳に書く。
- re-exec の一致率が旧経路以上。

### 7.3 退役

- ある旧経路（例: `arm64_simple_emit`）を消してよいのは、その経路が**採用された関数が 2 回続けて 0 件**（コーパスで）のとき。消すときは、そのテストのベクタを IR v2 のテストに**移す**（`MIGRATED-FROM:` の印。G3、G-STRENGTH）。
- 最後に general emitter を消し、ARM64 の JS への切り替え（P6-6、ロードマップ D-2）を消す。JS への切り替えを消すときは、`decompile.js` で ARM64 の失敗を `status: 'unsupported'` と理由コードで返す。UI に理由を出す。
- `JS_PARITY` は ARM64 では意味が無いので、JS の呼び出し側（`hex-engine-bridge.js:6068`）からも ARM64 では外す。x86_64 は変えない（ロードマップ D-7）。

### 7.4 C 段の受け入れ

- ARM64 の採用が、コーパスの 99% 以上で IR v2（`emitter_id == 1`）。
- 旧 ARM64 の emitter が全部消え、そのテストは移されている。
- ARM64 で `engine: 'js'` になる関数が 0（コーパスで）。UI に `unsupported` の理由が出る。
- WASM のサイズを台帳に書き、上限の範囲内。

---

## 8. 共通の守ること（サブエージェントに渡すヘッダ）

```text
あなたは hex-ida の ARM64 デコンパイラの実装者です。リードから 1 つのレーンだけを受け取ります。
- 触ってよいファイルはリードが指定したものだけ。生成物（wasm/*, js/core/hex-engine-wasm.js, userscript/*, MANIFEST.json）は触らない。
- golden の記録（tests/fixtures/decomp-golden/manifest.json）を書き換えない。書き換えが必要だと思ったら、
  変更前と変更後の指標（tools/decompiler/quality/measure.mjs の出力）を付けてリードに報告する。
- テストの確認を消さない・弱めない・skip しない。テストを移すときは MIGRATED-FROM: <元のファイル>:<行> を書く。
- C++ は freestanding（ヒープ / std:: コンテナ / 例外 / ホストの浮動小数点演算なし、メモリは hex::Arena）。
  名前空間の外に可変のグローバル変数を足さない（tools/validation/no-mutable-globals.mjs）。
- 決定性: 時間で止めない。作業量で止める。2 回走らせてバイト一致。
- 事実を作らない（G9）: 分からない引数・型は「分からない」と出し、損失フラグを立てる。
- 呼び出しをまたいで caller-saved（x0-x17, x30, v0-v7, v16-v31, NZCV）の値を使い回さない（G14）。
- 新しいテストは tests/registry/wo1.json に登録する（WO-2 の登録表）。
- テスト: node scripts/run-cpp-native-tests.mjs --filter <名前>、最後に全体。JS は node --test <file>。
  大きいものは node scripts/run-quiet-command.mjs --label <名前> -- <コマンド>。
- 報告: コミット SHA、変更したファイル、走らせたコマンドと結果、仕様と違う所と理由、わかっている不足。
```

---

## 9. D-1 = F（戻さない）を選んだ場合

- R 段を飛ばす。代わりに、最初の 2 日で次だけを入れる:
  1. 検証器（§5.1-2）を今の本番の経路に入れ、誤りの印が 1 つでもあれば `HEX_ERR_UNSUPPORTED` と段 id を返す（壊れた出力を出さない）。
  2. `loss_flags` を正直にする（E8）。
  3. JS の `decompile.js` で、WASM が理由付きで断った ARM64 の関数は JS のデコンパイラで出し、結果に `engine: 'js'` と理由を付け、UI に表示する（決定 A の完全な実施は C 段まで待つ）。
- 影響: 監査のコーパスでは、検証器を入れると今の本番の成功した 828 関数のうち約 800 関数が JS に回る（`clang` 通過は 29 関数）。JS のデコンパイラも完全ではない（ループで `__asm` を出す、32 ビットの扱いの誤りがある）。
- その後は F → S → C を同じように進める。
