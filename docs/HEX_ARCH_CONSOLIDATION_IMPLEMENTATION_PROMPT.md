# Hex アーキテクチャ統合 — 実装役エージェント向け完全設計プロンプト

Status: **design / implementation prompt**（この文書はコード変更を含まない）
Base: `main` @ `6ec8109`（2026-12-02 時点で直接読んだ実装に基づく）
Scope: (A) デコンパイラ主経路の一本化 / (B) Apple ARM64 ABI とエミュレータ完全化 / (C) スケーラビリティとエンジン衛生

この文書の最後の「§9 投入用プロンプト」をそのまま実装役エージェントに渡す。§1〜§8 はその根拠と詳細仕様であり、実装役は全文を読むこと。

---

## §1. 現行実装の確認済み事実（main @ 6ec8109）

実装役は Phase 0 でこれらを再確認し、ずれがあれば台帳（`docs/ARCH_CONSOLIDATION_LEDGER.md`）に記録してから進める。

### 1.1 ARM64 デコンパイル経路は「3 系統 + テキスト後処理」

| # | 経路 | 場所 | 条件 |
|---|---|---|---|
| T0 | Resident IR → `c_emitter` の strict primary 経路 | `cpp/src/engine_runtime.cpp:856-` (`hex_engine_decompile_arm64`) | `word_count <= kMaxParityWords (=16)`（`engine_runtime.cpp:45`）かつ全命令が `is_runtime_arm64_word_supported(w, js_parity_mode)` |
| T1 | 14 段の特化パス表 `kPasses[]` | `cpp/src/engine_runtime.cpp:113-128` | 語数レンジで先勝ち。`word_count > 64` なら index 12 から開始 |
| T1-12 | うち `try_emit_arm64_ir_pipeline` | `cpp/src/decompiler/passes/arm64_ir_pipeline.cpp:4071` | 1〜512 語。`HEX_EMIT_FLAG_JS_PARITY`（Swift ABI 以外）で拒否（同 `:4089-4092`, `engine_runtime.cpp:134-139`） |
| T1-13 | `try_emit_arm64_general`（16,886 行） | `cpp/src/decompiler/passes/arm64_general_emit.cpp` | 最終 fallback、最大 8,192 語 |
| P | C テキスト後処理（IDA-style） | `cpp/src/decompiler/ida_style_pipeline.cpp`（`hex_ida_style_core`）+ `ida_*.cpp` 群、JS 側 `js/decompiler/ida-style.js` / `ida-style-wasm-bridge.js` | 出力テキストを行レコードに分解して多段で書き換える |
| U | user_context の適用 | `engine_runtime.cpp:76-90` `maybe_apply_user_ctx_to_arm64_output()` → `apply_user_context_to_text()`（`user_context_apply.hpp`） | **出力テキストへの後置き書き換え**。IR/型推論に入っていない |

`kPasses[]` の 14 段: simple(1-64) / memory(1-64) / branch_loop(6-9) / fp_atomic(2-6) / calls(5-64) / frame_bl(7-11) / frame_vcall(8-10) / frame_branch_bl(20) / frame_multicall(22-64) / objc(8-14) / udf_tail(3-64) / global_thunk(2-64) / ir_pipeline(1-512) / general(1-8192)。

### 1.2 `arm64_ir_pipeline.cpp` の現状（単一主経路化の出発点）

- 上限: `kMaxWords=512`, `kMaxBlocks=512`, `kMaxStackSlots=64`, `kMaxInsts=4096`, `kMaxPhiArgs=4096`, `kMaxTextBytes=256KiB`, `kMaxLineMap=2048`（`:16-28`）。
- デコーダ `DecKind`（`:89-124`）は整数 ALU / MOVx / CSEL 系 / B, B.cond, CBZ, TBZ / RET / スタック STP/LDP / スカラ LDR/STR のみ。**BL/BLR/BR、ADR/ADRP、グローバルメモリ、FP/SIMD、アトミック、PAC 命令は無い。**
- `is_cfg_reducible()` 失敗で即 `HEX_ERR_UNSUPPORTED`（`:4234`）。
- 型推論 `infer_ssa_types()`（`:2716`）は整数幅/符号のビットマスクのみ。TIL・user_context・ABI 分類器への接続なし。
- 非リエントラントな `g_ir_scratch_arena`（`:14`）を外部から差し込む方式。

### 1.3 行数ゲート（450/600 行打ち切り）

- 600 行ゲート: `ida_style_pipeline.cpp:1804,1808,1884`（annotateNames / POST_NAMES / polishLayout）。JS 側の同一ゲート: `js/decompiler/ida-style.js:5734,5834`、`js/decompiler/ida-style-wasm-bridge.js:882`、`js/decompiler/ida-names.js:1713`。`ida_style_pipeline.cpp:1315` のコメントが「>600 行で VOLATILE_B OOM」を理由に挙げる。
- 他の行数ゲート: structure_loops `<= 2000`、pointers_rewrite `<= 1500`（`ida_style_pipeline.cpp:1706,1767`）。
- **「450 行」は main @ 6ec8109 の `cpp/src` と `js/decompiler` に数値として存在しない**（`\b450\b` で行数ゲートは 0 件）。Phase 0 で UI / worker / userscript を含めて再探索し、見つからなければ「存在しない」と台帳に明記する。推測で消さない。

### 1.4 ABI

- `cpp/src/analysis/abi_param_scanner.cpp` `hex_infer_arm64_abi`: Pass A は入口 128 命令、Pass B は ret 直前 8 命令の lookback。出力 24 バイト固定（gp/fp マスク、`ret_kind` 0..4 = void/i32/i64/f32/f64、flags bit0 frame / bit1 this / bit2 x8 sret、frame bytes、insn 数）。
- **可変長引数・Darwin の stack packing・HFA（d0..d3 / s0..s3）・複数レジスタ戻り値・Swift 多値戻りは表現できない。**
- `kMaxFuncInsns=4096` で **無言で切り詰める**（`:39-42`）。`HEX_COMPLETION_GOAL.md` §1.1「無言のスキップ 0」に反する。
- 正規 ABI 分類器は JS 側にある: `js/targets/abi/{aapcs64-core,aapcs64,darwin-arm64,aggregate-layout,registry}.js`（`specs/002-abi-aggregate-prototype-unification/` が「唯一の真実」と規定）。C++ 側に第二の分類器を黙って作ると EP 原則 1「One semantic truth」に違反する。

### 1.5 エミュレータ

- C++: `cpp/src/analysis/mini_arm64_emu.cpp`（1,262 行）。状態 `HexArm64EmuState`（`cpp/include/hex_deobf.hpp:166-180`）は x0..x30 / sp / pc / nzcv / 固定スタックのみ。**V レジスタ・FPCR・FPSR が無い**。`static_assert(sizeof == 0x1138)` で ABI 固定。JS は `stateSize = 0x1138` をハードコード（`mini-arm64-emu.js:1413`）。
- JS: `js/targets/architecture/arm64/mini-arm64-emu.js`（1,505 行）。`vec`（32×16B）、`vecInitMask`、4 KiB ページ + init/dirty ビットマップを持ち、NEON は ADD.16B / DUP.16B / EOR / SIMD&FP LDR/STR 系のみ（`:1146-1295`）。
- `docs/HEX_COMPLETION_GOAL.md` §1.4 は「JS 重複再実装や 0-diff パリティ制約は課さない、WASM が唯一の正規エンジン」と定める。**ユーザー要求の「JS 版との完全パリティ」はこれと衝突する**。本設計では「完全パリティ = 共有コンフォーマンスベクタに対し両実装が bit 一致。正規は WASM。JS はベクタ検証付きの oracle/fallback」と定義して両立させる（§4 Phase 7）。

### 1.6 エンジン衛生 / スケール

- `g_*` の可変グローバル定義は `cpp/src` で約 315 個（多い順: `engine_runtime.cpp` 43、`targets/x86_64_decomp.cpp` 32、`core/identity_engine.cpp` 26、`decompiler/c_emitter.cpp` 23 …）。`g_last_text` などの「直前結果ポインタ」は次の呼び出しで無効化される。
- 線形メモリ: `--max-memory=67108864`（64 MiB, `build-wasm.mjs:519`）、`stack-size=1MiB`、`--stack-first`。
- 上限: `HEX_ENGINE_MAX_DECOMP_WORDS = 8192`（`engine_runtime.hpp:28`）、`kMaxGeneralWords = 8192`（`arm64_general_emit.cpp:49`）、`HEX_MOBILE_MAX_SIG_NODES 8192` / Desktop 65536（`hex_runtime_profile.hpp:31,40`）、`hexsig_engine.cpp:8-12`（pack 224 KiB、index 4096、batch 256、struct insns 4096）、user_context 容量 64/128/32 固定（`user_context.hpp`）、共有出力バッファ 256 KiB（`user_context_apply.hpp`）。
- JS 側で `memory.grow` を各ブリッジが個別に呼ぶ（`wasm-callgraph-metrics.js`、`wasm-func-fingerprint.js`、`wasm-const-table-scanner.js`、`wasm-jumptable-scanner.js`、`wasm-abi-scanner.js`、`wasm-behavior-classifier.js`、`wasm-x86-64-rmw-scanner.js` ほか）。中央管理者が無い。
- サイズ予算: raw ≤ 4 MiB、gzip ≤ 1.5 MiB（`build-wasm.mjs:541-549`）。現状 raw 2,787,853 B / gzip 956,072 B。0-import 検査は `build-wasm.mjs:537-539`。
- 二重同梱: `wasm/hex_engine.wasm`（2.79 MB）と `js/core/hex-engine-wasm.js`（3.73 MB、`HEX_ENGINE_WASM_BASE64` 埋め込み）の両方をコミット。userscript ビルドは既に base64 を剥がして注入している（`scripts/build-userscript.mjs:87-93,220-221`）。`getHexEngineExports()` は**同期 API** で 33 ファイルが import している。
- JS 型検査は無い（`tsconfig`/`jsconfig`/`typescript` 依存なし、`@ts-check` 0 件）。`esbuild 0.28.2` は既に devDependency。Web アプリは `index.html:163-164` で未バンドル ESM（`js/` 配下 1,171 ファイル）を直接読む。

### 1.7 テスト基盤

- C++ ネイティブテスト: `cpp/tests/*_native.cpp` が **37 本**（+ fuzz 1 本 `test_hex_core_fuzz.cpp`）。ランナー `scripts/run-cpp-native-tests.mjs`（`npm run test:cpp-native`）は `-std=c++20 -O1` のみ。**ASan/UBSan はどのワークフローにも無い**（`fsanitize` 0 件）。`HEX_COMPLETION_GOAL.md` §1.4 の「ASan/UBSan 0-UB」主張に検証手段が無い。
- `ida_*.cpp` と `*_wasm.cpp` はネイティブランナーから除外（32-bit WASM の alignas(4) ABI 前提）。**新しい IR コードはこの命名を避け、ネイティブでテスト可能にする。**
- JS_PARITY を参照するテスト: `tests/decompiler/x86_64-wasm-coverage.test.mjs`、`tests/performance/wave7-expanded-parity.test.mjs`、`cpp/tests/test_x86_64_decomp_native.cpp`（x86_64 経路）。

---

## §2. 全フェーズ共通の不変条件（違反 = マージブロック）

| ID | 不変条件 | 機械的な確認方法 |
|---|---|---|
| G1 | `hex_engine.wasm` の import は 0 個。libm / WASI / JS glue を呼ばない。FP は `__builtin_*` で WASM 命令に落ちるもの、または整数ビット演算で実装する（`fma` 等は WASM に命令が無いのでソフト実装） | `node scripts/build-wasm.mjs`（`:537-539` が throw） |
| G2 | raw ≤ 4 MiB、gzip ≤ 1.5 MiB。各 PR は差分を台帳の「サイズ収支表」に記録。Phase 2〜5 の増分は Phase 6 の削除で回収し、**Phase 6 完了時点で Phase 0 比 net ≤ 0** を目標とする | `build-wasm.mjs:541-549` + 台帳 |
| G3 | `cpp/tests/*_native.cpp` は 37 本以上で全 pass。**削除しない。移行する。**（特化パス削除時はテストを IR 経由に付け替え、同じ入力ベクタと意味的アサーションを残す）。ランナーの自動発見を壊さない（EP-005） | `npm run test:cpp-native` の件数出力 |
| G4 | `static_assert` 済みの公開構造体レイアウト（`HexArm64EmuState`、`HexRuntimeProfile`、ABI scanner の 24 B 出力など）を変えない。拡張は `_v2` 構造体 + `_v2` export を追加し、v1 は v2 の薄いラッパとして残す | 既存 static_assert + 新 static_assert |
| G5 | 決定性: 同一入力 → バイト一致出力。エンジン内で時刻・乱数・アドレス依存の順序を使わない | 同一入力 2 回実行の byte 比較テスト |
| G6 | Fail-closed: 未対応は `HEX_ERR_UNSUPPORTED` / `partial` / `unknown` / 構造化理由コード。**無言の切り詰め禁止**（`abi_param_scanner` の 4096 切り詰めは Phase 3 で `truncated` 明示に直す） | 境界テスト |
| G7 | 生成物（`wasm/hex_engine.wasm`、`js/core/hex-engine-wasm.js`、`userscript/hex.user.template.js`、`userscript/release-version.json`）は統合オーナー（親）だけがコミットする。コンポーネントレーンは一時ビルドでテストし、コミットしない（EP-003/EP-009、Guardrails §6） | 変更ファイル棚卸し vs レーン許可リスト（EP-002） |
| G8 | One semantic truth: shadow 実行は**計測のみ**で、結果を黙って差し替える fallback にしない。ABI 分類器は移行期間中も「正規はどちらか 1 つ」を常に明示する | レビュー + ベクタテスト |
| G9 | 根拠のない名前・型を作らない。TIL / user_context / DWARF / ABI は証拠。衝突は優先順位で解決し、診断に残す | 型衝突テスト |
| G10 | iPad Safari 制約: SharedArrayBuffer / threads / memory64 / relaxed-simd を前提にしない。メモリ上限を上げる変更は iPadOS 実機の instantiate + grow 証拠が必須（EP-022） | 実機ログ |
| G11 | Exact-head 証拠のみ有効。重いスイートは `rhgrive3/actions` の `hex-suite-runner.yml` / `hex-lane-{quality,realgames,perf}.yml` を exact SHA で並列実行し、run ID・結論・検証済み artifact を記録 | 台帳 |
| G12 | 能力主張は計測と一致させる（`js/platform/capability-maturity.js`、`docs/SUPPORT_MATRIX.md`） | `tests/phase6/foundation/capability-truth.test.mjs` |

---

## §3. 依存関係とトラック

```
Track A (デコンパイラ):  P0 ─▶ P1 ─▶ P2 ─▶ P3 ─▶ P4 ─▶ P5 ─▶ P6 ─▶ P8b
Track B (エミュレータ):  P0 ─▶ P7（P1 以降と並列。ファイル所有が重ならない）
Track C (JS 配信/衛生):  P0 ─▶ P9a(型検査) ─▶ P9b(wasm ローダ) ─▶ P9c(ESM バンドル)
                         P0 ─▶ P8a(JS Page Broker)  ※C++ 側 P8b は P6 後
```

優先度: **P0 > P1–P6（主目的）> P7 > P9a > P8 > P9b/P9c**。P9a は安く効果が大きいので P0 直後から並列で走らせる。P8b（C++ の g_* 文脈化・Page Broker・上限緩和）は `engine_runtime.cpp` を P6 と奪い合うため P6 の後に置く。

---

## §4. フェーズ詳細

各フェーズは「対象ファイル / 不変条件・落とし穴 / 移行戦略 / 受け入れテスト・検証コマンド / 完了条件」を持つ。完了条件をすべて exact SHA で満たすまで次フェーズの**統合**に進まない（実装の先行着手は可、統合は不可）。

### Phase 0 — ベースライン・計測・安全網（挙動変更ゼロ）

**対象ファイル**
- `cpp/src/engine_runtime.cpp`: どの経路（T0 / kPasses[i] / 失敗）が出力したかを返す `hex_engine_decompile_last_tier()` を追加（出力バイトは不変）。
- `scripts/run-cpp-native-tests.mjs`: `--sanitize`（`-fsanitize=address,undefined -fno-omit-frame-pointer -O1`）モードを追加。
- `.github/workflows/cpp-native-tests.yml`: sanitize ジョブを追加（既存ジョブはそのまま）。
- 新規 `tools/decompiler/golden-snapshot.mjs` と `tests/fixtures/decomp-golden/manifest.json`（関数バイト列の digest、base、名前、期待 tier、出力 digest）。コーパス本体は既存 fixtures / large fixtures から選び、ライセンス上コミット可能なものだけ置く。
- 新規 `docs/ARCH_CONSOLIDATION_LEDGER.md`: §1 の事実再確認、上限一覧（定数・ファイル・行・理由）、サイズ収支表、tier 分布、450 行ゲートの探索結果。
- 新規 `tests/decompiler/tier-telemetry.test.mjs`。

**不変条件・落とし穴**
- export が 1 つ増える → `docs/HEX_MASTER_ARCHITECTURE.md` の export 数を更新する（生成物ではないが記述の真実性）。
- golden は「現行出力の固定」であり品質の正解ではない。Phase 5 以降は**意味的同値 + 品質指標**で比較し、テキスト一致を強制しない。
- sanitize ジョブで既存の UB が出たら、それは Phase 0 のバグ修正対象（最初の決定的乖離を直す）。sanitize を外して緑にしない。

**移行戦略**: 追加のみ。既存のコードパスは変えない。

**受け入れ**
```sh
npm run test:cpp-native
node scripts/run-cpp-native-tests.mjs --sanitize
node scripts/build-wasm.mjs        # 0-import / サイズ予算（親のみコミット）
node --test tests/decompiler/tier-telemetry.test.mjs
node tools/decompiler/golden-snapshot.mjs --verify
node scripts/run-quiet-command.mjs --label check -- npm run check
```
**完了条件**: 37 本 + sanitize 全緑、golden の tier 分布が台帳にある、450 行ゲートの有無が台帳で確定。

---

### Phase 1 — DecompSession: デコンパイル経路の最小コンテキスト化

**目的**: 以降のフェーズが TIL / user_context / ABI / 予算を IR に渡せるよう、グローバルではなく明示的なセッション構造体で運ぶ。

**対象ファイル**
- 新規 `cpp/src/decompiler/decomp_session.hpp`: `struct DecompSession { hex::Arena* emit; hex::Arena* scratch; const UserDecompileContext* uctx; const TilView* til; const AbiProfile* abi; uint32_t emit_flags; WorkBudget budget; DecompResult result; }`。
- `cpp/src/engine_runtime.cpp`: `g_last_text / g_last_text_len / g_last_linemap / g_last_linemap_count / g_last_loss_flags / g_last_user_ctx_applied` を `DecompSession::result` に移す。既存 export は「既定セッション」（1 個の静的インスタンス）を読むアダプタとして残す。
- `cpp/src/decompiler/passes/arm64_ir_pipeline.{hpp,cpp}`: `try_emit_arm64_ir_pipeline_session(DecompSession&, words, n, base, name)` を追加。旧シグネチャはアダプタ。`g_ir_scratch_arena` の差し込みは `session.scratch` に置き換え（旧 setter はアダプタとして残す）。
- 新規 `cpp/tests/test_decomp_session_native.cpp`。

**不変条件・落とし穴**
- `kPasses[]` の `PassFn` シグネチャは 14 本すべてで共有。今は**変えない**（アダプタで包む）。Phase 6 で削除される関数のために大改修しない。
- `g_emit_arena.reset()` が各パス前に走る（`engine_runtime.cpp:141`）。結果ポインタの寿命は「次の decompile 呼び出しまで」。この契約をドキュメント化し、テストで固定する。
- ネイティブテストは既存 export 経由でも通ること。

**移行戦略**: Strangler。新 API を追加 → 既存 export をアダプタ化 → 既存テスト無変更で緑を確認。

**受け入れ**
```sh
npm run test:cpp-native -- --filter decomp_session
npm run test:cpp-native
node scripts/run-cpp-native-tests.mjs --sanitize
node tools/decompiler/golden-snapshot.mjs --verify   # 出力 byte 一致
```
**完了条件**: golden 全関数で出力 byte 一致、tier 分布不変。

---

### Phase 2 — IR 被覆の拡張と shadow モード

**目的**: `arm64_ir_pipeline` が `kPasses[]` の全段と general の対象を扱えるだけの命令・CFG・規模を持つ。結果はまだ採用しない（計測のみ）。

**対象ファイル**（ファイルが 4,390 行あるので分割する。`ida_` 接頭辞・`_wasm` 接尾辞は使わない）
- 新規 `cpp/src/decompiler/ir/arm64_decode.{hpp,cpp}`（`decode_arm64_word` を移設・拡張）
- 新規 `cpp/src/decompiler/ir/ir_core.hpp`（`IrOp`、`IrInst`、`PipelineCtx` を移設）
- 新規 `cpp/src/decompiler/ir/ir_ssa.cpp`（`build_ssa` / `optimize_ssa`）
- `cpp/src/decompiler/passes/arm64_ir_pipeline.cpp`（オーケストレーションのみ残す）
- `scripts/build-wasm.mjs` の TU リスト（親が更新）
- 新規ネイティブテスト `cpp/tests/test_arm64_ir_decode_native.cpp`、`test_arm64_ir_ssa_native.cpp`

**追加する IR 能力**
1. 命令: `BL`/`BLR`/`BR`/末尾 `B`（`OP_CALL`、`OP_TAILCALL`、`OP_ICALL`）、`ADR`/`ADRP`+`ADD`/`LDR literal`（`OP_ADDR_GLOBAL`）、非スタックの LDR/STR/LDP/STP（**メモリトークン**による順序付け。エイリアス不明は保守的に直列化）、`LDXR/STXR/LDADD/CAS/SWP` 系（`OP_ATOMIC_*` intrinsic）、FP スカラ（`FADD/FSUB/FMUL/FDIV/FMADD/FNEG/FABS/FSQRT/FCVT*/SCVTF/UCVTF/FCVTZS/FCVTZU/FMOV/FCMP/FCSEL`）、SIMD は型付きベクタ値として SSA 追跡し `__neon_*` intrinsic で表す、`CLZ/RBIT/REV*/EXTR/BFM`、`MRS/MSR`（intrinsic）、PAC（`PACIASP/AUTIASP/RETAA/BRAA/BLRAA/XPACI` は意味を保った intrinsic、arm64e 用）、`BRK/UDF`（trap）、jump table（`cpp/src/analysis/jumptable_scanner.cpp` の結果を受けて `OP_SWITCH`）。
2. レジスタ空間: x0..x30, sp, flags に加え **v0..v31（128 bit、s/d/q サブビュー）**、FPCR/FPSR は intrinsic 経由。
3. CFG: 非可約 CFG を `HEX_ERR_UNSUPPORTED` にせず、構造化段（Phase 5）で goto を使う前提で SSA までは通す。
4. 規模: `kMaxWords` などの固定上限を「`word_count` から導いた容量をセッション arena から確保」に置き換え、上限は `HEX_ENGINE_MAX_DECOMP_WORDS`（8192）に揃える。8192 超は Phase 8 の後。
5. shadow モード: 新フラグ `HEX_EMIT_FLAG_IR_SHADOW`。採用出力が確定した**後**に別の scratch スコープで IR を走らせ、成否・理由コード・ノード数・所要ワークを `hex_engine_ir_shadow_stats()` で返す。採用出力・linemap・loss flags には一切触れない。

**不変条件・落とし穴**
- shadow 実行は `g_emit_arena` を再利用してはいけない（採用済み出力ポインタを壊す）。`session.scratch` の `ArenaScope` 内で完結させる。
- メモリトークンなしでロード/ストアを並べ替えると誤った C を出す。グローバルストアと関数呼び出しはすべてトークンを進める。
- FP 定数畳み込みは**整数ビット演算で IEEE-754 を再現**する（WASM の NaN ビットは非決定的なので host float に任せない）。丸めは RNE、`FPCR` が不明な関数では畳み込まない。
- サイズ予算: このフェーズは純増。台帳に記録し、gzip が 1.40 MiB を超えたら Phase 6 の削除を前倒しする。

**移行戦略**: 機能ごとに `IR_FEATURE_*` ビットを持ち、shadow 統計で「その特化パスが勝っている関数のうち IR が成功した割合」を tier 別に出す。採用切替はしない。

**受け入れ**
```sh
npm run test:cpp-native -- --filter arm64_ir
node scripts/run-cpp-native-tests.mjs --sanitize
node scripts/build-wasm.mjs
node tools/decompiler/golden-snapshot.mjs --verify --shadow-report reports/ir-shadow.json
```
**完了条件**: golden 出力 byte 一致（採用経路不変）、shadow 成功率が tier 別に台帳へ記録、`kPasses[0..11]` が勝つ関数で IR 成功率 ≥ 95%、general が勝つ関数で ≥ 80%（P5 で 99% に引き上げ）。

---

### Phase 3 — Apple ARM64 ABI（可変長・`<8B` パック・HFA 多レジスタ戻り値）

**目的**: 呼び出し規約の事実を IR の `OP_CALL` と関数シグネチャに正しく載せる。**分類器は 1 つだけ**。

**対象ファイル**
- 新規 `cpp/src/abi/arm64_abi_classifier.{hpp,cpp}`: `js/targets/abi/aapcs64-core.js`・`darwin-arm64.js`・`aggregate-layout.js` の規則を移植（新しい規則を発明しない）。
- 新規 `tools/abi/gen-abi-vectors.mjs` → `tests/fixtures/abi-vectors/arm64-{aapcs64,darwin}.json`（JS 正規分類器から生成したコンフォーマンスベクタ）。
- 新規 `cpp/tests/test_arm64_abi_classifier_native.cpp`（ベクタ全件一致）、`tests/abi/arm64-abi-wasm-js-conformance.test.mjs`（WASM と JS が全件一致）。
- `cpp/src/analysis/abi_param_scanner.cpp`: `hex_infer_arm64_abi_v2` を追加（v1 の 24 B 出力は不変）。
- `js/analysis/wasm-abi-scanner.js`: v2 を読む経路を追加（v1 互換維持）。
- IR: `cpp/src/decompiler/ir/ir_call_abi.cpp`（呼び出し点の引数/戻り値のマテリアライズ）。
- `specs/002-abi-aggregate-prototype-unification/contracts/` に「WASM 分類器は JS 正規分類器のベクタ一致で検証される。正規の切替は Phase 6」を追記。

**実装する規則**（出典: Apple「Writing ARM64 code for Apple platforms」+ AAPCS64。実装前に原文で再確認し、出典 URL と版を台帳に残す）
1. **Darwin 可変長引数**: 名前付き引数は通常規則。**無名（可変）引数はすべてスタック**に、各 8 バイト境界のスロットで置く（x0–x7 / v0–v7 を使わない）。`va_list` は `char*`。呼び出し側の判定は TIL のプロトタイプ（`printf`、`NSLog`、`os_log` 系など）で行い、プロトタイプが無ければ `partial`。`objc_msgSend` は ABI 上可変長ではない（キャストされた型で呼ぶ）点に注意。
2. **`<8B` のスタック引数パッキング**: Darwin はスタック渡しの引数を **8 バイトに切り上げず、型の自然境界で詰める**（`char` は 1 B、`short` は 2 B）。可変長引数は例外で 8 B スロット。レジスタ渡しの 32 bit 未満の引数は**呼び出し側が 32 bit へ符号/ゼロ拡張する**（callee 側の型推論で拡張命令が無いことを根拠に幅を決めてよい）。
3. **HFA/HVA**: 同一 FP 型（half/float/double/短ベクタ）のメンバ 1–4 個の集約は `s0..s3` / `d0..d3` / `q0..q3` で渡す・返す。レジスタが足りなければ**全体をスタック**に置き、NSRN を 8 にする（分割しない）。戻り値: HFA → v0..v3、非 HFA で 16 B 以下 → x0/x1、16 B 超 → x8 経由の間接返却（sret）。
4. **Swift**: self = x20、error = x21、async context = x22、間接戻り = x8。swiftcc の多値戻りは x0..x3 + v0..v3。既存 `HEX_EMIT_FLAG_SWIFT_ABI` と整合させる。
5. Darwin 固有: x18 予約、`long double == double`、`char` は signed、`wchar_t` は 32 bit signed。

**`hex_infer_arm64_abi_v2` 出力**（先頭に `magic, version, size`）: 引数ごとの {クラス GPR/FPR/STACK, 幅, 拡張種別, スタックオフセット}、`variadic_evidence`、`stack_arg_bytes`（パック済み）、`ret_class`（VOID/GPR1/GPR2/HFA{n, elem}/HVA/SRET/SWIFT_MULTI）、`fp_ret_mask`（ret 前に書かれた v0..v3 と s/d/q 幅）、`completeness`（exact/partial/truncated/unknown）。Pass B の lookback は「ret から逆向きに基本ブロック内で v0..v3/x0..x3 の最後の書き込み」を追う形に直す。4096 命令超は `truncated` を返す。

**不変条件・落とし穴**
- 移行期間の正規は **JS 分類器**。WASM 側がベクタと 1 件でも違えば WASM 側のバグ。JS 側の規則を「直す」場合は spec 002 の手続き（レビュー + 回帰）を通す。
- HFA の判定は**再帰的に平坦化した後**の同型性で行う（入れ子構造体・配列を含む）。`float` と `double` の混在は HFA ではない。
- 呼び出し点で戻り値が使われない場合でも、HFA なら v0..v3 全部を clobber 済みとして扱う。
- callee 側推論（スキャナ）と caller 側の事実（TIL）が食い違う場合、TIL > スキャナ。食い違いは診断に残す。

**移行戦略**: ベクタ生成 → C++ 実装 → ベクタ一致 → IR が分類結果を消費（shadow のまま）→ shadow 統計で呼び出し点の引数数一致率を計測。

**受け入れ**
```sh
node tools/abi/gen-abi-vectors.mjs --check
npm run test:cpp-native -- --filter abi
node --test tests/abi/arm64-abi-wasm-js-conformance.test.mjs tests/wasm-abi-scanner.test.mjs
node scripts/run-cpp-native-tests.mjs --sanitize
node scripts/build-wasm.mjs
```
**完了条件**: ベクタ全件一致（可変長・パッキング・HFA s/d/q × 1–4・HFA 溢れ・sret・Swift 多値を含む）、v1 出力 byte 不変、`truncated` が明示される。

---

### Phase 4 — TIL / user_context を IR 型伝播に直結、行数ゲート撤廃

**対象ファイル**
- 新規 `cpp/src/analysis/til_engine.hpp`: `til_engine.cpp` の export（`hex_til_lookup_symbol` / `hex_til_lookup_type` / `hex_til_get_type` ほか）の内部 C++ API を公開する（export を経由しない）。
- 新規 `cpp/src/decompiler/ir/ir_type_env.{hpp,cpp}`: `TypeEnv`（TIL ビュー + `UserDecompileContext` + DWARF + ABI 分類結果）。
- 新規 `cpp/src/decompiler/ir/ir_types.cpp`: 制約ベースの型伝播（`infer_ssa_types` を置換）。格子 = {unknown, intN/uintN, ptr<T>, struct<S>+off, float/double/vec, func}。
- `cpp/src/decompiler/user_context.cpp`: 固定容量（64/128/32）を `DecompSession` 所有の可変ストレージへ。v1 export の引数・戻り値は不変。容量超過は既存どおり明示エラー。
- `cpp/src/decompiler/ida_style_pipeline.cpp`、`js/decompiler/ida-style.js`、`ida-style-wasm-bridge.js`、`ida-names.js`: 600 / 1500 / 2000 行ゲートを決定的ワーク予算（`ctx.over_budget`）に一本化。
- `docs/DECOMPILER_BUDGETS.md` の更新。
- 新規 `cpp/tests/test_ir_type_env_native.cpp`、`tests/decompiler/ir-til-user-ctx.test.mjs`。

**型の優先順位**（高い順）: user_context（明示指定）> DWARF > 呼び出し先/呼び出し元の TIL プロトタイプ > ABI 分類器 > 使用からの推論（幅・符号・逆参照）。低い側と衝突したら高い側を採用し、衝突を診断に残す。根拠が無ければ `unknown`（G9）。

**user_context の適用位置**
- 変数改名: SSA 変数の命名時（名前表）に適用。テキスト置換はしない。
- 変数型: 型伝播の固定制約（seed）として投入。
- 構造体フィールド: `base + off` のメモリアクセスを `p->field` に下げる制約。
- 関数名・戻り型・コメント: 出力 AST の宣言とコメントノードに付与。
- IR 経路が出力した場合は `maybe_apply_user_ctx_to_arm64_output()` を**スキップ**する（二重適用防止）。IR 以外の生産者（x86_64 等）には従来のテキスト適用を残す。

**行数ゲート撤廃の方針**
- IR 経路の出力は Phase 5 でテキスト後処理を通らなくなるため、IR 経路では行数ゲート自体が消える。
- 残るテキスト後処理（非 IR 生産者向け）は「行数で段を飛ばす」をやめ、`ctx.over_budget()` の決定的ワーク予算だけで止める。止めたら `partial` と理由コードを出す。VOLATILE_B の OOM は `compact_doc_if_needed`（`:1316`）を全段の前に呼ぶことで防ぐ。
- C++ と JS のゲートは**同じ PR で**揃える（片側だけ変えると現行テストが割れる）。

**不変条件・落とし穴**
- TIL のパック（slot 0–4）がマウントされていない状態でも IR は動くこと（TypeEnv は空ビューで縮退）。
- 改名後の名前が C の予約語・既存名と衝突したら `_1` サフィックスで解決し、決定的にする。
- user_context の識別子長上限（64/128/96/192）はセキュリティ境界でもある。容量は増やしても長さ検証は残す。

**受け入れ**
```sh
npm run test:cpp-native -- --filter "ir_type_env|user_context"
node --test tests/decompiler/ir-til-user-ctx.test.mjs
node tests/decompiler/run.mjs
node scripts/run-cpp-native-tests.mjs --sanitize
node scripts/build-wasm.mjs
```
**完了条件**: TIL 既知関数（libc / Foundation / UIKit の代表）で引数型・戻り型が shadow 出力に出る、user_context の 6 種すべてが IR 出力に反映され二重適用 0、600/1500/2000 行ゲートが C++/JS から消え予算化、2,000 行超の関数で `partial` 理由が出るか完走する。

---

### Phase 5 — IR から直接 IDA-style C を出す（C AST 出力器）

**目的**: 特化パスとテキスト後処理がやっていた見た目の改善を、IR / AST 上の正しい変換として持つ。

**対象ファイル**（新規 `cpp/src/decompiler/ir/`）
- `c_ast.hpp`（arena ノード: 宣言・文・式・コメント・ラベル）
- `ir_structurer.cpp`（領域ベース構造化: if/else、while、do-while、for、switch、break/continue。非可約は goto + ラベル）
- `ir_expr_simplify.cpp`（NZCV → 比較式の畳み込み、ポインタ算術 → 配列/フィールド、定数除算の復元、`mba_simplifier.cpp` の利用）
- `ir_naming.cpp`（IDA 風の `v1`/`a1` 命名、TIL/user 名の適用）
- `c_printer.cpp`（宣言ブロック、インデント、括弧、最小キャスト、linemap 生成）
- `ir_objc_swift.cpp`（`arm64_objc_emit.cpp` の selector 解決ロジックを IR の `OP_CALL` 上へ移植、`objc_swift_metadata_scanner.cpp` を利用）
- 新規ネイティブテスト `test_ir_structurer_native.cpp`、`test_c_printer_native.cpp`

**kPasses → IR 機能の対応表**（各行が Phase 6 の削除単位）

| kPasses | IR 側で置き換える機能 |
|---|---|
| simple | IR 基本（ALU / MOV / RET） |
| memory | メモリトークン + 型付きロード/ストア |
| branch_loop | ir_structurer |
| fp_atomic | FP スカラ + `OP_ATOMIC_*` |
| calls | `OP_CALL` + ABI 分類器 |
| frame_bl / frame_branch_bl / frame_multicall | フレーム解析 + 呼び出し + 構造化 |
| frame_vcall | `BLR` 経由の vtable 呼び出し → `(*(*obj + off))(obj, …)`、RTTI/vtable スキャナ結果があれば名前付き |
| objc | ir_objc_swift |
| udf_tail | `OP_TRAP` |
| global_thunk | `ADRP+LDR+BR` thunk 認識 |
| ir_pipeline | （本体） |
| general | 全機能の和。最後に退役 |

`ida_style_pipeline` の段（one-liner 展開、宣言分割、NEON 書き換え、state machine / loop 構造化、stack protector 除去、スタックスロット昇格、フラグ畳み込み、webs/コピー/定数伝播/死コード除去/改名、式整形、ポインタ書き換え、後整形、名前注釈、レイアウト）も同じ表に「IR 側の担当」を書いて台帳に置く。

**不変条件・落とし穴**
- テキストの見た目一致を目標にしない。比較は (1) 意味的同値（再実行ハーネス / エミュレータでの差分実行が可能な関数）、(2) 品質指標（goto 数、キャスト数、行数、未知命令数、`ida-supremacy-bench`）で**悪化なし**。
- linemap は AST ノードから生成する（テキストを後から数えない）。
- 構造化は再帰深さとノード数をワーク予算で制限し、超えたら goto 版に縮退（失敗にしない）。

**受け入れ**
```sh
npm run test:cpp-native -- --filter "ir_|c_printer"
node tests/decompiler/run.mjs
node scripts/run-cpp-native-tests.mjs --sanitize
node scripts/build-wasm.mjs
# 重いもの（exact SHA、rhgrive3/actions 上で並列）
#   hex-lane-quality.yml / hex-lane-realgames.yml / hex-lane-perf.yml / ida-supremacy-bench.yml
```
**完了条件**: shadow で general が勝つ関数の IR 成功率 ≥ 99%、kPasses[0..11] 対象で 100%、品質指標が全カテゴリで現行以上、real-games レーン緑。

---

### Phase 6 — 切替と退役（JS_PARITY・14 段・テキスト後処理・T0）

**対象ファイル**: `cpp/src/engine_runtime.cpp`、`cpp/src/decompiler/passes/*`、`cpp/src/decompiler/c_emitter.hpp`、`js/decompiler/ida-style*.js`、`js/decompiler/ida-names.js`、`scripts/build-wasm.mjs`、`cpp/tests/test_arm64_*_native.cpp`、関連 JS テスト、`docs/*`。

**手順**（各段は別 PR、各 PR で G1–G12）
1. **経路反転**: ARM64 は IR を全語数で最初に試す。失敗時のみ general（`loss_flags` に `IR_FALLBACK` 理由を付ける）。特化パスは呼ばれなくなる。
2. **出力の出所マーカー**: 結果メタに `emitter: "arm64-ir-v1"` を付け、JS の `idaStyleLines` / `formatCleanViewLines` は**このメタで**スキップ判定する（テキストの見た目で推測しない）。
3. **特化パス削除**: 対応表の 1 行ごとに削除。対応するネイティブテストは `test_arm64_ir_<feature>_native.cpp` に**付け替え**、同じ入力語列・意味的アサーションを保つ（G3: 37 本以上を維持）。
4. **T0（Resident IR → c_emitter, ≤16 語）**: ARM64 デコンパイルでは使わない。`hex::ir` ストアと `hex_ir_*` export は他用途があるので残す。`kMaxParityWords` と `is_runtime_arm64_word_supported(…, js_parity)` の二重モードは ARM64 経路から削除。
5. **`HEX_EMIT_FLAG_JS_PARITY`**: ARM64 では無視（ビットは予約として残し、`c_emitter.hpp` に「ARM64 では no-op」と明記）。x86_64 経路とそのテスト（`test_x86_64_decomp_native.cpp`、`x86_64-wasm-coverage.test.mjs`、`wave7-expanded-parity.test.mjs`）は**変えない**。x86_64 の IR 化は本設計の範囲外で、完全削除の唯一のブロッカーとして台帳に 1 行で記録する。
6. **テキスト後処理**: ARM64 IR 出力には適用しない。`ida_*.cpp` は非 IR 生産者がいる限り残す（範囲外の後続）。
7. **general の退役**: real-games と ida-supremacy で IR が general 以上を 2 回連続の exact SHA で示したら削除（16,886 行。ここでサイズ収支を回収）。
8. 正規 ABI 分類器を WASM 側へ切替: JS `js/targets/abi/*` は WASM を呼ぶ薄いアダプタになり、ベクタテストは「アダプタ = WASM」の確認に変わる。spec 002 を更新。

**落とし穴**
- 経路反転と削除を同じ PR にしない（回帰の原因が切り分けられなくなる）。
- JS 側に残る `ida-style.js` の 600 行ゲート系テストは Phase 4 で予算化済みであること。
- 生成物の再生成とコミットは親だけ（G7）。マージ直後に canonical rebuild の差分 0 を確認（EP-009）。

**受け入れ**
```sh
npm run test:cpp-native                     # 件数 >= 37
node scripts/run-cpp-native-tests.mjs --sanitize
node scripts/build-wasm.mjs                 # サイズが Phase 0 比 net <= 0
node --test tests/decompiler/x86_64-wasm-coverage.test.mjs tests/performance/wave7-expanded-parity.test.mjs
node tests/decompiler/run.mjs
NODE_OPTIONS=--experimental-global-webcrypto node --test \
  tests/phase6/foundation/capability-truth.test.mjs tests/phase9/foundation/preflight.test.mjs
node scripts/run-quiet-command.mjs --label check -- npm run check
# rhgrive3/actions: hex-suite-runner.yml + hex-lane-{quality,realgames,perf}.yml を exact SHA で
```
**完了条件**: ARM64 デコンパイルの採用経路が IR（+ 明示理由付き fallback）だけ、`kPasses[0..11]` と T0 の ARM64 利用が 0、JS_PARITY が ARM64 で no-op、テキスト後処理が ARM64 IR 出力に適用されない、サイズ net ≤ 0、全ゲート緑。

---

### Phase 7 — エミュレータ FP/SIMD 実装と JS パリティ（Track B、P0 後に並列）

**対象ファイル**
- `cpp/include/hex_deobf.hpp`: 新規 `HexArm64EmuStateV2`（v1 の全フィールド + `uint8_t v[32][16]`、`uint32_t fpcr, fpsr`、`uint32_t v_init_mask`、`version/size`）。v1 構造体と `static_assert(0x1138)` は不変。
- `cpp/src/analysis/mini_arm64_emu.cpp`: `hex_arm64_emu_init_v2/step_v2/run_v2` を追加。v1 export は v2 を内部で使い、V レジスタを捨てるラッパ。
- 新規 `cpp/src/analysis/arm64_softfloat.{hpp,cpp}`: IEEE-754 binary16/32/64 の加減乗除・FMA・sqrt・変換・比較を**整数演算で**実装（FPCR の RMode / FZ / DN / AHP を尊重）。
- `js/targets/architecture/arm64/mini-arm64-emu.js`: 同じ命令集合を実装。FP は `DataView` + BigInt でビット正確に（`Math.fround` だけに頼らない、FMA はソフト実装）。`stateSize = 0x1138` のハードコードを v2 サイズ定数の import に置換。
- 新規 `tests/fixtures/emu-vectors/arm64-fp-simd.jsonl`（コンフォーマンスベクタ: 命令語、初期状態、期待状態、期待 fault）。
- 新規 `cpp/tests/test_mini_arm64_emu_native.cpp`（ベクタ全件）、`tests/arm64-emu-wasm-js-conformance.test.mjs`（WASM と JS がベクタ全件で bit 一致）。

**命令集合**（段階的。各段でベクタを先に作る）
1. スカラ FP: FMOV（全形式）、FADD/FSUB/FMUL/FDIV/FNMUL、FMADD/FMSUB/FNMADD/FNMSUB、FABS/FNEG/FSQRT、FMIN/FMAX/FMINNM/FMAXNM、FRINT*、FCVT（h/s/d 相互）、SCVTF/UCVTF/FCVTZS/FCVTZU/FCVTNS 等（飽和）、FCMP/FCMPE/FCCMP（NZCV）、FCSEL。
2. SIMD 整数: ADD/SUB/MUL/MLA、AND/ORR/EOR/BIC/BIF/BIT/BSL、CMEQ/CMGT/CMHI 等、SHL/USHR/SSHR/SHRN、DUP/INS/UMOV/SMOV、MOVI/MVNI、EXT/ZIP/UZP/TRN/TBL/TBX、ADDV/UMAXV 等の reduction、LD1–LD4/ST1–ST4（多レジスタ・post-index）。
3. SIMD FP: FADD/FMUL/FMLA/FDIV（ベクタ）、FCVTZS/SCVTF（ベクタ）、FADDP 等。
4. 暗号/CRC は既存 deobf 用途で必要なものだけ（AESE/AESMC、CRC32）。不要なら `UNSUPPORTED_INSN` のまま明示。

**不変条件・落とし穴**
- NaN: ARM の規則（DN=0 なら最初の SNaN → quiet 化、無ければ最初の QNaN を伝播。DN=1 なら default NaN）を整数で再現。WASM/JS の host float に NaN ビットを任せない。
- FZ（flush-to-zero）と入力/出力 denormal の扱い、FPSR の累積例外ビット（IOC/DZC/OFC/UFC/IXC/IDC）までベクタに含める。
- 0-import: libm 不可（G1）。
- 未実装命令は従来どおり `HEX_ARM64_FAULT_UNSUPPORTED_INSN`。v1 呼び出し側の挙動（どの命令で fault するか）は**FP/SIMD 命令が新たに実行可能になる以外は変えない**。既存テスト（`tests/v6-mini-arm64-emu-fp-simd.test.mjs`、`tests/v6-track05-deobf-emu.test.mjs`、`tests/wave3-arm64-emu-effects-deobf.test.mjs`、`tests/audit-swarm-emu-deobf.test.mjs`）で fault 位置が変わる場合は期待値の変更理由を PR に書く。
- 「完全パリティ」の定義は §1.5 のとおり: 正規は WASM。JS はベクタ一致を条件にした fallback / oracle。

**受け入れ**
```sh
npm run test:cpp-native -- --filter mini_arm64_emu
node scripts/run-cpp-native-tests.mjs --sanitize
node --test tests/arm64-emu-wasm-js-conformance.test.mjs tests/v6-mini-arm64-emu-fp-simd.test.mjs \
  tests/v6-track05-deobf-emu.test.mjs tests/wave3-arm64-emu-effects-deobf.test.mjs tests/audit-swarm-emu-deobf.test.mjs
node scripts/build-wasm.mjs
```
**完了条件**: ベクタ（各命令 × 境界値 × NaN/Inf/denormal/飽和 × FPCR 組み合わせ）で WASM = JS = 期待値、v1 の既存テスト全緑、0-import、サイズ予算内。

---

### Phase 8 — エンジン衛生: Page Broker、`g_*` 文脈化、上限緩和

**P8a（JS 側、P0 後に並列可）**
- 新規 `js/core/wasm-page-broker.js`: `memory.grow` と `memory.buffer` 再取得の唯一の窓口。リース（`acquire(bytes, tag) → {ptr, len, release}`）、grow 後のビュー再生成、上限（プロファイル別ソフト上限）、grow 失敗時の明示エラー。
- `.memory.grow(` を直接呼ぶ JS ブリッジ（§1.6 の 7 ファイル以上）を移行。
- 新規 lint `tools/validation/wasm-memory-access.mjs`: broker 以外での `memory.grow(` を禁止（`npm run check` に接続、EP-008 の回帰）。

**P8b（C++ 側、P6 の後）**
- 新規 `cpp/src/core/page_broker.{hpp,cpp}`: heap base より上の線形メモリの唯一の所有者。64 KiB ページ単位、領域 = FIXED（TIL slot 0–4）/ PROFILE（type arena、slot5a/b、VOLATILE_A/B）/ LEASE（呼び出しごとの scratch）。`__builtin_wasm_memory_grow` は WASM 命令なので 0-import を保つ。
- 新規 `cpp/src/core/engine_ctx.hpp`: `HexEngineCtx`。§1.6 の約 315 個の `g_*` を 4 種に分類して台帳に載せる: (a) 不変テーブル → `constexpr` 化、(b) 呼び出しごとの状態 → `DecompSession` / 各 API のセッション、(c) エンジン寿命のキャッシュ → `HexEngineCtx`、(d) BSS バッファ → broker リース。
- 新規 lint `tools/validation/no-mutable-globals.mjs` + `tools/validation/mutable-globals-baseline.json`: 可変グローバル数は**減る方向にだけ**動けるラチェット。
- リエントラント化: 「直前結果ポインタ」を返す export は結果ハンドル（`hex_engine_result_*`）を追加し、JS の await 跨ぎで別呼び出しに上書きされないようにする。旧 export は既定セッションを読むアダプタとして残す。
- 上限緩和（プロファイル連動、`HexRuntimeProfile` は**末尾追加**で拡張し version/size を持たせる）:
  - `HEX_ENGINE_MAX_DECOMP_WORDS` 8192 → プロファイル値（Mobile 8192 / Desktop 65536）。
  - `--max-memory` 64 MiB → 宣言上限を引き上げ（候補 1 GiB）、実際の使用はプロファイル別ソフト上限で broker が制御。**iPadOS Safari 実機で instantiate と Mobile 上限までの grow を証明してから**マージ（G10）。証明できなければ宣言上限は据え置き、その事実を 1 文で台帳に書く。
  - `hexsig_engine.cpp` の pack 224 KiB / index 4096 / batch 256 / struct insns 4096 → broker 領域・プロファイル値へ。batch は API 互換のまま内部分割。
  - `user_context` の容量、`user_context_apply` の 256 KiB 共有バッファ → セッション所有の可変バッファ。

**落とし穴**
- `x86_64_decomp.cpp`（32 個）・`identity_engine.cpp`（26 個）など範囲外サブシステムも文脈化の対象になるが、**挙動は変えない**。1 PR 1 サブシステム。
- grow で `memory.buffer` は detach される。broker 以外が保持する TypedArray は grow 後に無効。JS テストで detach 後アクセスを検出する。
- `--stack-first` と 1 MiB スタックの前提を壊さない（broker 領域はスタックの上）。

**受け入れ**
```sh
node tools/validation/wasm-memory-access.mjs
node tools/validation/no-mutable-globals.mjs
npm run test:cpp-native
node scripts/run-cpp-native-tests.mjs --sanitize
node scripts/build-wasm.mjs
node scripts/run-quiet-command.mjs --label check -- npm run check
# rhgrive3/actions: hex-lane-perf.yml（メモリ/時間の退行なし）、iPad 実機証拠
```
**完了条件**: broker 外の `memory.grow` 0、可変グローバル数がベースライン以下で単調減少、Desktop で 8192 語超の関数が完走、Mobile は従来上限で同等以上、iPad 実機証拠あり。

---

### Phase 9 — JS 配信と型検査（Track C）

**P9a 型検査（P0 直後から並列）**
- `package.json`: `typescript` を exact 版で devDependency に追加、`typecheck:test` スクリプトを追加し `npm run check` に接続。
- 新規 `tsconfig.check.json`: `allowJs`, `checkJs`, `noEmit`, `skipLibCheck`, `strict: false`（開始時）、`target/lib` は Safari 17.4 相当。除外: `js/core/hex-engine-wasm.js`、`third_party/`、`capstone.js`。
- 新規 `tools/validation/typecheck-ratchet.mjs` + `typecheck-baseline.json`: ファイルごとのエラー数は**増やせない**。新規ファイルは `// @ts-check` 必須でエラー 0。
- 実行: `npx tsc -p tsconfig.check.json --noEmit` の結果をラチェットで評価（quiet runner 経由）。

**P9b wasm ローダ（base64 二重同梱の解消）**
- `scripts/build-wasm.mjs` の `js/core/hex-engine-wasm.js` 生成を変更: base64 を埋め込まず、ローダ + `HEX_ENGINE_WASM_SHA256` + サイズだけを出す。
  - ブラウザ: `WebAssembly.compileStreaming(fetch(new URL('../../wasm/hex_engine.wasm', import.meta.url)))`。MIME が `application/wasm` でない場合は `arrayBuffer()` + `WebAssembly.compile` に落とす。
  - Node: `fs.readFile(new URL(…, import.meta.url))`。
  - userscript / worker: 既存の `globalThis.__HEX_ENGINE_WASM_BYTES__` 注入を維持。
  - 取得したバイトの SHA-256 を検証し、不一致は fail-closed（EP-017/EP-019）。
- **落とし穴**: `getHexEngineExports()` は同期 API で 33 ファイルが使う。非同期 fetch に変えると壊れる。ブートストラップで `await initHexEngine()` を必ず先に呼び、未初期化の同期呼び出しは `null` ではなく構造化エラー `HEX_ENGINE_NOT_INITIALIZED` を返す。全 33 呼び出し元の初期化順をテストで固定する。
- 小さい 4 ターゲット（find_one ほか、`build-wasm.mjs:42-79`）は同じ方式にするか据え置くかを台帳で決める（サイズ小のため据え置き可）。
- `docs/ENGINEERING_PROCESS_GUARDRAILS.md` §6 の生成物契約を更新（`hex-engine-wasm.js` は生成物のまま、中身がローダになる。zero-diff 検証は継続）。

**P9c ESM バンドル**
- 新規 `scripts/build-web.mjs`: esbuild で `js/app.js`・`js/ux.js` を `dist/` に code-split ESM としてバンドル（`target: safari17.4`、userscript ビルドと同じ）。`index.html` は `dist/` を読む版を生成。
- ソースは未バンドルのまま開発可能に残す。`tests/module-boundaries.mjs` はソースに対して実行を継続。
- 配信設定（`wrangler.jsonc` の `assets`）を `dist/` に向けるかは、デプロイ経路を確認してから決める。

**受け入れ**
```sh
npx tsc -p tsconfig.check.json --noEmit | node tools/validation/typecheck-ratchet.mjs
node scripts/build-wasm.mjs && git diff --stat js/core/hex-engine-wasm.js   # 親のみ
node scripts/build-userscript.mjs && node tests/userscript-importscripts-literals.mjs
node scripts/build-web.mjs
node scripts/run-quiet-command.mjs --label check -- npm run check
```
**完了条件**: リポジトリ内の wasm 実体は 1 つ（base64 二重同梱 0）、全呼び出し元が初期化済みで動く、SHA 検証あり、型エラー数がベースライン以下、web/userscript の両ビルドが緑。

---

## §5. 10 スワーム・ループ改善プロトコル（常時適用）

### 5.1 方式（`AGENTS.md`「Subagent delegation」に従う）
- 組み込みサブエージェント（Sonnet/Opus spawn 等）は**使わない**。
- 既定: `opencode --auto "<task prompt>"`（Gemini 3.8 Flash High: `proxlane/gemini-3.8-flash-high`）。
- 使えない場合: `./cline-<N>`（1–8、DeepSeek v4.1 Flash xhigh → Muse Spark 1.3 Contributor xhigh → MiMo 2.6 Flash）または `./freebuff-<N>`（1–12、残高 ~10 以下では DeepSeek を使わない）。ユーザーが方式を指定したらそれに従う。
- 待機はリアクティブ通知のみ。短間隔ポーリング禁止。

### 5.2 常設 10 レーン（ファイル所有は重ならない）

| レーン | 担当 | 所有パス（例） |
|---|---|---|
| S1 | ARM64 デコード / IR コア | `cpp/src/decompiler/ir/arm64_decode.*`, `ir_core.hpp` |
| S2 | SSA / 最適化 / 型伝播 | `ir_ssa.cpp`, `ir_types.cpp`, `ir_type_env.*` |
| S3 | ABI 分類器 / スキャナ v2 | `cpp/src/abi/**`, `abi_param_scanner.cpp`, `tools/abi/**`, `tests/fixtures/abi-vectors/**` |
| S4 | 構造化 / C AST / プリンタ | `ir_structurer.cpp`, `c_ast.hpp`, `c_printer.cpp`, `ir_expr_simplify.cpp`, `ir_naming.cpp` |
| S5 | TIL / user_context 接続、行数ゲート撤廃 | `til_engine.hpp`, `user_context*.cpp`, `ida_style_pipeline.cpp`, `js/decompiler/ida-*.js` |
| S6 | C++ エミュレータ / softfloat | `mini_arm64_emu.cpp`, `arm64_softfloat.*`, `hex_deobf.hpp` |
| S7 | JS エミュレータ / エミュベクタ | `mini-arm64-emu.js`, `tests/fixtures/emu-vectors/**` |
| S8 | セッション / Page Broker / グローバル衛生 | `decomp_session.hpp`, `engine_ctx.hpp`, `page_broker.*`, `js/core/wasm-page-broker.js`, `tools/validation/no-mutable-globals.mjs` |
| S9 | JS 配信 / 型検査 / バンドル | `tsconfig.check.json`, `tools/validation/typecheck-*`, `scripts/build-web.mjs` |
| S10 | 独立検証（製品コードを所有しない） | `tools/decompiler/golden-snapshot.mjs`, `tests/fixtures/decomp-golden/**`, 差分・反例・ベンチ |

- 親（統合オーナー）が所有: `engine_runtime.cpp` の経路表、`scripts/build-wasm.mjs`、生成物、`package.json`、`.github/workflows/**`、台帳、`docs/ENGINEERING_PROCESS_GUARDRAILS.md`。
- 現フェーズで仕事が無いレーンは、そのフェーズの**敵対的レビュー・反例探索・ベクタ追加・ベンチ分析**に回る（10 レーンは常に稼働）。

### 5.3 1 イテレーションの手順
1. 親: フェーズの凍結契約（不変条件、所有パス、完了条件、ベースライン SHA）を各レーンに配る。
2. 実装レーン: 自分の worktree で所有パスだけ変更 → 自分の追加テストを単独で緑にする（EP-031）→ 変更ファイル一覧・テスト結果・SHA を返す。
3. S10 + 手の空いたレーン: 反例（入力ベクタ）・意味的差分・境界値・sanitize を当てる。見つけた不具合は**最小再現ベクタ**として返す。
4. 親: 候補マージツリーで focused gate → 生成物を一時ビルド → 重いスイートを `rhgrive3/actions` に exact SHA で並列投入（同時ジョブ数は EP-014 の範囲）。
5. 失敗: 最初の決定的乖離を特定し、担当レーンへハンドオフ（`TASK / DONE / REMAINING / CHANGED FILES / TEST STATUS / IMPORTANT FINDINGS`）。
6. 2〜5 をループ。

### 5.4 ループの終了条件（「完璧」の機械的定義）
- そのフェーズの完了条件と G1–G12 が**同じ exact SHA で**すべて真。
- S10 の直近 1 ラウンドで新しい反例が 0。
- golden/ベクタの決定性確認（同一 SHA で 2 回実行して byte 一致）。
- 進捗の無いラウンドが 3 回続いたら（EP-028: 進捗の無い時間で測る）、そのブロッカーを 1 文で台帳に書き、残りのレーンは他の項目を続ける。

---

## §6. PR 分割とブランチ

- 1 フェーズ = 複数 PR。1 PR = 1 レーンの所有パス（+ 親の配線）。経路反転と削除は別 PR。
- 生成物は親の統合 PR だけがコミット。マージ後すぐ canonical rebuild の差分 0 を確認（EP-009）。
- 長期作業は 1 本の統合ブランチで `main` を取り込む（EP-010/EP-013）。置き換え PR の連鎖を作らない。

## §7. リスク一覧

| リスク | 対策 |
|---|---|
| IR 拡張でサイズ予算超過 | 台帳の収支表、gzip 1.40 MiB で警報、Phase 6 削除の前倒し |
| 経路反転で品質退行 | shadow 統計 + 品質指標 + real-games を切替前に満たす |
| ABI 規則の誤実装 | JS 正規分類器からのベクタ、出典の原文確認 |
| FP の非決定性 | softfloat を整数で実装、NaN/denormal ベクタ |
| iPad のメモリ上限 | 実機証拠なしで宣言上限を上げない |
| 同期 API 破壊（wasm ローダ） | 初期化順テスト、未初期化は構造化エラー |
| x86_64 経路の巻き添え | JS_PARITY は ARM64 だけ no-op、x86_64 テスト無変更 |

## §8. 範囲外（明示）

- x86_64 / RISC-V の IR 化（JS_PARITY と `ida_*.cpp` の完全削除はこれ待ち。台帳に唯一のブロッカーとして記録）。
- WASM threads / memory64。

---

## §9. 投入用プロンプト（そのまま実装役へ渡す）

```text
<role>
あなたは rhgrive3/hex-ida の実装リード（統合オーナー）です。10 レーンのサブエージェントを常時稼働させ、
ループ改善で各フェーズを「完了条件が exact SHA で全部真」になるまで仕上げます。
</role>

<must_read_first>
1. docs/HEX_ARCH_CONSOLIDATION_IMPLEMENTATION_PROMPT.md（この設計。§1〜§8 が仕様）
2. docs/HEX_COMPLETION_GOAL.md
3. docs/ENGINEERING_PROCESS_GUARDRAILS.md（MUST/MUST NOT はマージブロック。§10 チェックリスト）
4. AGENTS.md（Subagent delegation / Low-token test execution / Parent supervision）
5. CLAUDE.md
</must_read_first>

<goal>
A. ARM64 デコンパイルを cpp/src/decompiler/passes/arm64_ir_pipeline.cpp を核とする単一 IR 主経路にする。
   HEX_EMIT_FLAG_JS_PARITY（ARM64）、engine_runtime.cpp の kPasses[] 14 段、T0（≤16 語の Resident IR 経路）、
   ida_style_pipeline.cpp のテキスト後処理を ARM64 経路から段階的に退役させる。
   til_engine と user_context を IR の型伝播・命名に直結し、600/1500/2000 行ゲートを撤廃する
   （450 行ゲートは Phase 0 で存在確認。無ければ台帳に「無い」と書く）。
B. Darwin 可変長引数・<8B スタックパッキング・HFA(s0..s3/d0..d3/q0..q3) 多レジスタ戻り値・Swift 多値を
   IR と abi_param_scanner（v2 export）で扱う。mini_arm64_emu.cpp に FP/SIMD を実装し、
   共有ベクタで JS 版と bit 一致させる（正規は WASM）。
C. Page Broker、g_* の文脈化、上限緩和（8192 語 / 64 MiB / hexsig）、wasm の base64 二重同梱解消、
   ESM バンドル、tsc --noEmit ラチェットを優先度順に入れる。
</goal>

<phases>
設計書 §3 の依存順で実行する:
  Track A: P0 → P1 → P2 → P3 → P4 → P5 → P6 → P8b
  Track B: P0 → P7（並列）
  Track C: P0 → P9a → P9b → P9c、P0 → P8a（並列）
各フェーズの対象ファイル・不変条件・移行戦略・受け入れコマンド・完了条件は設計書 §4 に従う。
前フェーズの完了条件が exact SHA で真になるまで、次フェーズを main に統合しない（先行実装は可）。
</phases>

<invariants>
設計書 §2 の G1–G12 を全 PR で守る。特に:
- hex_engine.wasm の import 0（libm/WASI 不可。FP はソフト実装）。
- raw ≤ 4 MiB / gzip ≤ 1.5 MiB。Phase 6 完了時に Phase 0 比 net ≤ 0。
- cpp/tests/*_native.cpp は 37 本以上で全緑。削除せず IR 経由に付け替える。
- static_assert 済みレイアウトは不変。拡張は _v2。
- 決定性、fail-closed、無言の切り詰め禁止、根拠のない名前・型の生成禁止。
- 生成物（wasm/hex_engine.wasm, js/core/hex-engine-wasm.js, userscript/*）は親だけがコミット。
- iPad Safari 前提（SAB/threads/memory64 不可）。メモリ上限引き上げは実機証拠必須。
</invariants>

<swarm_protocol>
常に 10 レーン（S1–S10、設計書 §5.2）を稼働させる。
- 方式: 組み込みサブエージェント禁止。既定は `opencode --auto "<task>"`（Gemini 3.8 Flash High）。
  使えなければ ./cline-<N> または ./freebuff-<N>（AGENTS.md の規則どおり）。ユーザー指定があればそれに従う。
- 各レーンへの指示には: 目的 / 所有パス / 禁止事項 / 必須テスト / 完了条件 を必ず書く。
- 仕事の無いレーンは現フェーズの敵対的レビュー・反例ベクタ・ベンチ分析を担当する。
- ループ: 実装 → 単独テスト → S10 反例 → 親が候補マージツリーで検証 → 最初の決定的乖離を担当へ返す → 繰り返す。
- 終了: 完了条件 + G1–G12 が同一 exact SHA で真、直近ラウンドの新規反例 0、2 回実行で byte 一致。
- 停止したレーンは再起動せず、TASK/DONE/REMAINING/CHANGED FILES/TEST STATUS/IMPORTANT FINDINGS で引き継ぐ。
- 待機はリアクティブ通知のみ。ポーリング禁止。
- サブエージェントの「できた」は信じない。git diff / テスト / CI / ベンチで親が確認する。
</swarm_protocol>

<verification>
ローカル（軽いもの）:
  npm run test:cpp-native
  node scripts/run-cpp-native-tests.mjs --sanitize        # P0 で追加
  node scripts/build-wasm.mjs                              # 0-import + サイズ予算
  node tools/decompiler/golden-snapshot.mjs --verify       # P0 で追加
  node tests/decompiler/run.mjs
  NODE_OPTIONS=--experimental-global-webcrypto node --test \
    tests/phase6/foundation/capability-truth.test.mjs tests/phase9/foundation/preflight.test.mjs
  node scripts/run-quiet-command.mjs --label check -- npm run check
重いもの（exact SHA、rhgrive3/actions、並列、run ID と artifact を記録）:
  hex-suite-runner.yml, hex-lane-quality.yml, hex-lane-realgames.yml, hex-lane-perf.yml, ida-supremacy-bench.yml
失敗時は bounded tail を見て、最小の失敗コマンドだけ HEX_TEST_OUTPUT=verbose で再実行。
テスト・検証器・分母・exact-head 判定を弱めない、スキップしない。
</verification>

<ledger>
docs/ARCH_CONSOLIDATION_LEDGER.md を唯一の進捗記録にする:
事実再確認、上限一覧、サイズ収支、tier 分布、shadow 成功率、ベクタ件数、
各フェーズの exact SHA / run ID / 結論 / ブロッカー（1 文）。
外部に見える節目ごとにチェックポイントを書く（EP-030）。
</ledger>

<done_definition>
5 つ頼まれたら 5 つ届ける。各フェーズは「実装 + テスト + 統合 + 生成物同期 + exact-head 検証」が
すべて真のときだけ DONE。どれかが本当に塞がれていたら、他を全部終えてから、具体的なブロッカーを 1 文で書く。
既知の唯一の範囲外ブロッカー: x86_64 の IR 化が無い限り、JS_PARITY ビットと ida_*.cpp を完全削除できない。
</done_definition>

<first_actions>
1. 必読文書を読む。main を fetch し、設計書 §1 の事実を再確認して台帳を作る。
2. P0 を 10 レーンで開始（S10: golden、S8: tier telemetry、S9: P9a tsc ラチェット、S6/S7: emu ベクタ雛形、
   S3: ABI ベクタ生成器、残りレーン: 450 行ゲート探索・sanitize 初回実行・サイズ収支・反例準備）。
3. P0 完了条件を exact SHA で満たしたら P1 と P7、P9a を並列で進める。
</first_actions>
```
