# Hex アーキテクチャ統合 — 詳細設計 v2（コード照合済みの改訂版）

Status: **design**（この文書はコード変更を含まない）
Base: `main` @ `6c62486`（2026-12-03。この SHA のコードを直接読み、ローカルで実行して確認した）。P8b / P9b / P9c の行だけ `6ab8cfd` で再確認
前版: `docs/HEX_ARCH_CONSOLIDATION_IMPLEMENTATION_PROMPT.md`（branch `claude/hex-ida-architecture-design-ev9u1w` @ `f486286`、以下 **v1**）
対象: v1 の残りの作業（P5 の配線、P6、P8b / P9b / P9c の配線）。完了したフェーズの仕様は v1 のまま有効。この文書と v1 が食い違う場合は、この文書が優先する。

---

## §0. v2 で変わったこと（要約）

1. **IR が 1 つになっていない。** P2〜P5 の部品は 2 つの別々の IR の上にある。型推論（P4）と呼び出し ABI（P3）は Resident IR（`hex::ir`）の上にあり、構造化・C 出力（P5）は SSA IR（`hex::decompiler::ir`）の上にある。v2 は **SSA IR を唯一のデコンパイラ IR** と決め、P3/P4 の部品をそこへ載せ替える（§3）。
2. **新しい部品は本番から呼ばれていない。** `ir_types`、`ir_call_abi`、`ir_c_backend`（および構造化・式簡約・命名・ObjC/Swift・C プリンタ）はビルドされるが、どの export からも届かない。`--gc-sections` で WASM から消える。v2 は配線フェーズ **P5W** を P6 の前に入れる（§4）。
3. **shadow の「成功」が弱すぎる。** 今の shadow はデコードと CFG だけを試す。golden 45 関数で「成功率 97.8%」と出るが、実際に IR が C を出したのは 4 関数。v2 は成功の定義を「IR 経路が C を出した」に変える（§4 W5）。
4. **新 SSA に意味のバグがある。** 関数呼び出しのあと、呼び出し側保存レジスタ（x1〜x17、v0〜v7、v16〜v31、NZCV）を壊れたものとして扱わない。嘘の C を作る（§2 D4、再現手順つき）。配線の前に直す（§4 W1）。
5. **計測が本番の経路と違う。** 本番の ARM64 呼び出しの一部は `HEX_EMIT_FLAG_JS_PARITY` を付けるので、IR パイプラインが止まる。golden もほとんどの関数でこのフラグを付ける。v2 は計測を本番と同じフラグで行う（§4 W6）。
6. 不変条件に G13〜G15 を追加（§6）。v1 の閾値（95% / 80% / 99%）は新しい成功定義で測り直す。

---

## §1. 実装状況（main @ 6c62486 で確認）

| Phase | v1 の目的 | 実際に入ったもの | 足りないもの | 根拠 |
|---|---|---|---|---|
| P0 | 計測・安全網 | `hex_engine_decompile_last_tier`、golden 45 関数、`--sanitize`、tier telemetry、ABI ベクタ 166、emu ベクタ | 台帳 §7 が「P0 IN_PROGRESS」のまま（古い） | `docs/ARCH_CONSOLIDATION_LEDGER.md` §7 |
| P1 | DecompSession | `decomp_session.hpp`、既定セッション、`try_emit_arm64_ir_pipeline_session` | セッションの `uctx` / `til` / `abi` / `budget` を誰も読まない。`TilView` が 2 つある（`decomp_session.hpp:14` は中身なしの仮置き、`til_engine.hpp:16` が本物） | `engine_runtime.cpp:74`、`arm64_ir_pipeline.cpp:4515-4538` |
| P2 | IR 被覆 + shadow | `ir/arm64_decode`、`ir_core.hpp`（OP_CALL / ATOMIC / FP / NEON / PAC / TRAP / SWITCH まで）、`ir_ssa`（8192 語、非可約 CFG を記録）、`ir_shadow` | 本番の `try_emit_arm64_ir_pipeline` は**古い専用デコーダ**（`arm64_ir_pipeline.cpp:92-147`、BL / ADRP / FP / 非スタックメモリなし）をまだ使う。新 SSA は非可約かどうかを調べるためだけに組み立てて捨てる（`:4335-4345`）。そのあと古い SSA をもう一度組む（`:4359-4361`） | 同左 |
| P3 | Apple ABI | C++ 分類器 `cpp/src/abi/arm64_abi_classifier.cpp`（ネイティブで 166/166）、`hex_infer_arm64_abi_v2`（`truncated` を明示）、JS が v2 を読む | `ir_call_abi` は Resident IR 向け（`ir_call_abi.hpp:10`、名前空間 `hex::decomp::ir`）。SSA IR の `OP_CALL` には届かない。分類器の WASM export が無いので「WASM === JS」テストは WASM 比較を飛ばす（`tests/abi/arm64-abi-wasm-js-conformance.test.mjs:256`） | 同左 |
| P4 | TIL / user_context → 型、行数ゲート撤廃 | `til_engine.hpp` 内部 API、`ir_type_env`、`ir_types`（制約伝播）、行数ゲート撤廃（`ida_style_common.hpp:217` の作業予算へ） | `propagate_ir_types` は `const hex::ir::IrFunction&`（Resident IR）を受け取る（`ir_types.hpp:9,173`）。SSA IR には使えない。user_context の容量は固定のまま（`user_context.hpp:19-24`）。user_context はまだテキスト後置き換え（`engine_runtime.cpp:76-92`） | 同左 |
| P5 | C AST 出力 | `c_ast.hpp`、`ir_structurer`、`ir_expr_simplify`、`ir_naming`、`ir_objc_swift`、`c_printer`、`ir_c_backend` | **どこからも呼ばれない**。テストは手で組んだ IR を入れるだけで、「命令語 → SSA → 型 → C」の一気通貫テストが 0 本。`IrCBackendInput` に型の入力が無い（`ret_type` だけ） | `grep run_ir_c_backend cpp/src` = 定義のみ |
| P6 | 切替・退役 | 未着手 | — | `engine_runtime.cpp:113-128` に 14 段が残る |
| P7 | エミュ FP/SIMD | `HexArm64EmuStateV2`（0x1350）、`*_v2` export、`arm64_softfloat`、ベクタ 91、WASM/JS 一致テスト | v2 の `static_assert` がヘッダに無い（テストだけ: `test_mini_arm64_emu_native.cpp:26`）。JS の WASM 経路は v1 状態サイズのまま（`mini-arm64-emu.js:2795`） | `hex_deobf.hpp:185,250` |
| P8a | JS Page Broker | `js/core/wasm-page-broker.js`、lint `wasm-memory-access.mjs`。broker 以外の `memory.grow(` は 0 | — | `npm run check` に接続済み |
| P8b | C++ 衛生・上限緩和 | （main `6ab8cfd`）`cpp/src/core/page_broker.{hpp,cpp}`、`engine_ctx.hpp`、`tools/validation/no-mutable-globals.mjs` + baseline（136 個 / 30 ファイル、PASS）、`test_page_broker_native.cpp` | `page_broker.hpp` / `engine_ctx.hpp` を include する本番コードが 0（`--gc-sections` で消える）。ラチェットは `package.json` にも CI にも入っていない。上限緩和（8192 語、64 MiB、hexsig）は未着手 | `grep -rln page_broker.hpp cpp/src` |
| P9a | 型検査ラチェット | `tsconfig.check.json`、`typecheck-ratchet.mjs`（CI で 5987/6138） | — | CI job 143885091513 のログ |
| P9b/P9c | wasm ローダ / ESM バンドル | （main `6ab8cfd`）`scripts/build-web.mjs`、`tests/build-web-bundle.test.mjs`、`tests/wasm-loader-init-order.test.mjs` | `js/core/hex-engine-wasm.js` はまだ base64 埋め込み（3,945,062 B）。新しい 2 つのテストと `build-web.mjs` はどの npm script にも CI にも入っていない。`getHexEngineExports` の import 元は 33 ファイル | `grep build-web package.json` = 0 |

**生成物の今の数値**（Node で計測）: `wasm/hex_engine.wasm` raw 2,951,806 B / gzip-9 1,012,759 B / 299 exports（1 memory + 298 関数）/ 0 imports / 初期 189 ページ・最大 1024 ページ。`docs/HEX_MASTER_ARCHITECTURE.md:46`（293 exports、2,787,988 B）と `PROGRESS.md`（232 exports、1.28 MiB）は古い。

**main の CI**（run 46998635028、SHA 6c62486）: `check-analysis-proof` 失敗（`userscript-generated-template-out-of-sync`、`semantic-v2` レーン）、`check-repo-regression` 失敗（`liftReexecutableText` 系 3 件、not ok 57–59）、`invariant-gates` 失敗。`cpp-native-tests` は成功。

---

## §2. 見つけた設計上の欠陥

各項目: 事実 → なぜ問題か → 直し方（どのステップで直すか）。

### D1. デコンパイラ IR が 4 系統ある
- 事実: (a) Resident IR `hex::ir`（`semantics/resident_ir.hpp`。T0、`ir_types`、`ir_call_abi` が使う）、(b) `decompiler/ir_optimizer.hpp:95-` の同名フォールバック定義（`HEX_DECOMP_HAS_RESIDENT_IR` が偽のときだけ）、(c) 古い IR パイプライン専用の `PipelineCtx` と専用デコーダ（`arm64_ir_pipeline.cpp:92-147`）、(d) SSA IR `hex::decompiler::ir`（`ir_core.hpp`、`ir_ssa`、P5 の全部品）。名前空間も 3 つある（`hex::ir`、`hex::decomp::ir`、`hex::decompiler::ir`）。
- 問題: v1 の目標「単一 IR 主経路」と EP 原則 1「One semantic truth」に反する。P6 で T0 を ARM64 から外すと、Resident IR 上の型推論と呼び出し ABI は ARM64 デコンパイルで使われなくなる。
- 直し方: §3 の決定。W2 で載せ替え、P6-5 で (c) を消す。

### D2. P3〜P5 の部品が本番から届かない
- 事実: `ir_call_abi.hpp`、`ir_types.hpp`、`ir_c_backend.hpp` を include する本番コードは 0。`scripts/build-wasm.mjs:95-106` はこれらの TU をリンクするが、`-Wl,--gc-sections`（`:536`）で消える。
- 問題: 「Phase 4 完了」「Phase 5 完了」は、ネイティブ単体テストが通ったという意味でしかない。サイズ予算（G2）にもまだ入っていない。配線したときに初めて raw / gzip が増える。
- 直し方: W3 で配線し、W7 でサイズを計る。

### D3. shadow の成功定義が弱い
- 事実: `run_ir_shadow_probe`（`ir_shadow.cpp`）はデコード、ブロック分割、`hex_cfg_analyze_arena`（`:362`）までで `HEX_OK` を返す（`:390-`）。SSA、型、構造化、C 出力は試さない。ブロック上限は 512（`ir_shadow.hpp:70`）で、パイプラインの 4096（`arm64_ir_pipeline.cpp:19`）と合わない。
- ローカル実行: `node tools/decompiler/golden-snapshot.mjs --verify --shadow-report …` → 全体 44/45（97.8%）成功。実際に IR パイプラインが採用されたのは tier 13 の 4 関数だけ。
- 問題: v1 の P2 / P5 完了条件（95% / 80% / 99%）を、この定義で満たしたと誤って判断できてしまう。
- 直し方: W5。

### D4. 新 SSA が呼び出しで壊れるレジスタを表さない（意味のバグ）
- 事実: `ir_ssa.cpp:1813-1843` の `DEC_BL` / `DEC_BLR` は、x0..x2 を引数として読み、x0 とメモリトークンだけを書き換える。x1〜x17、v0〜v7、v16〜v31、v8〜v15 の上位 64 bit、NZCV は呼び出しの前の値のまま残る。`grep -i clobber cpp/src/decompiler/ir/ir_ssa.cpp` = 0 件。
- 再現（ローカルでビルドして実行）: `mov x1,#5 ; bl ext ; add x0,x0,x1 ; ret` を `build_and_optimize_arm64_ssa` に通すと、`%68 = ADD(%67 /*CALL*/, %66 /*CONST 5*/)` になる。正しくは、呼び出しの後の x1 は不明な値。
- 問題: G9（根拠のない事実を作らない）違反。配線したら、呼び出しをまたぐ定数畳み込みとコピー伝播で嘘の C を出す。引数も x0..x2 の 3 個しか取らない。
- 直し方: W1。

### D5. 本番フラグで IR パイプラインが止まる経路がある
- 事実: `js/core/hex-engine-bridge.js:5517` は `allowGeneralObjcWasm` が偽なら `HEX_EMIT_FLAG_JS_PARITY` を付ける。`engine_runtime.cpp:135-139` はこのとき IR パイプラインを飛ばす（Swift ABI を除く）。`js/analysis/query/app-adapter.js:2261,2408` は `true` を渡すが、`js/decompile.js:444` は既定で偽。golden manifest の多くの関数も `JS_PARITY`（`golden-snapshot.mjs:118-183`）。
- 問題: 計測（golden / shadow）と本番の採用経路が、呼び出し元によって違う。
- 直し方: W6 で計測を本番フラグに合わせる。P6-1 で ARM64 呼び出しからこのフラグを外す。

### D6. DecompSession が中身の無い入れ物
- 事実: `DecompSession::uctx / til / abi / budget` を読むコードが無い。`hex::decompiler::TilView`（`decomp_session.hpp:14`、`opaque` と `mounted_slot_mask` だけ）と `hex::til::TilView`（`til_engine.hpp:16`）が別物。
- 直し方: W4。

### D7. ABI の「WASM === JS」テストが WASM を比べていない
- 事実: 分類器の WASM export が無いので、テストはスキャナ v1 の確認だけして通る（`arm64-abi-wasm-js-conformance.test.mjs:254-260`）。C++ とベクタの一致はネイティブテストで確認済み。
- 直し方: P6-8（正規分類器を WASM に切り替えるとき）に export `hex_arm64_abi_classify_vector` を足し、このテストで WASM 比較を**必須**にする（export が無ければ失敗）。それまではテスト名から「WASM ===」を外し、「ネイティブ C++ = ベクタ」と書く。

### D8. エミュ v2 の小さな穴
- `HexArm64EmuStateV2` の `static_assert(sizeof == 0x1350)` をヘッダ（`hex_deobf.hpp`）に移す（v1 と同じ扱い、G4）。
- JS の WASM 経路（`mini-arm64-emu.js:2795`）は v1 状態を使う。WASM の FP/SIMD を JS から使うなら v2 に切り替える。v1 のままにするなら、その理由（v1 の fault 位置を変えない、など）をコメントと台帳に 1 文で書く。

### D9. golden コーパスが小さく、作り物
- 事実: 45 関数はすべてネイティブテストの入力語列か `synthetic:*`。IR パイプラインが勝つのは 4 関数、general は 6 関数。
- 問題: 「95% / 99%」は 4〜6 件では意味が無い。実バイナリ（BattleCats / TsumTsum / YWP）は CI の `cross-binary-accuracy.yml` でしか取れない。
- 直し方: W6。

### D10. 記録の古さ
- 台帳 §3 / §5 / §7、`HEX_MASTER_ARCHITECTURE.md:46`、`PROGRESS.md` の数値が古い。
- `cpp/include/hex_ida_style.hpp:43` のコメントがまだ「> 600」と言う。`engine_runtime.cpp:129` のコメント「jump straight to general」は誤り（index 12 は IR パイプライン）。
- 直し方: W0 でまとめて直す（挙動は変えない）。

### D11. main が赤い
- §1 の CI 3 件。v1 / EP の規則（exact SHA で全部緑）により、P6 の統合はここが緑になるまで進めない。
- 直し方: W0。

### D12. user_context の後置き
- 事実: どの tier の出力にも `maybe_apply_user_ctx_to_arm64_output()` がテキスト置き換えをする（`engine_runtime.cpp:76-92,157,1231`）。容量は固定 64/64/64/128/32/64。
- 直し方: W3 / W4（IR v2 経路では AST に直接入れる。後置き換えは呼ばない）。容量は W4 でセッション所有に。

---

## §3. 決定: 唯一のデコンパイラ IR は SSA IR（`hex::decompiler::ir`）

理由: P5 の全部品（構造化・式簡約・命名・ObjC/Swift・C プリンタ・C バックエンド）、FP / SIMD / 原子操作 / PAC / switch の命令、8192 語、非可約 CFG がすでにこの IR にある。Resident IR に寄せると P5 を作り直すことになる。

規則:
1. ARM64 デコンパイルの意味（命令の効果、呼び出し、型、名前）は `SsaFunction`（`ir_ssa.hpp:51`）の上だけで決める。
2. Resident IR（`hex::ir`）は `hex_ir_*` export と T0 のために残す。P6-4 で T0 を ARM64 から外したら、ARM64 デコンパイルからは使わない。
3. 名前空間を `hex::decompiler::ir` に揃える。`hex::decomp::ir`（`ir_call_abi`）は W2 で移す。
4. 型の格子と優先順位（user_context > DWARF > TIL > ABI > 使用からの推論）は P4 のものをそのまま使う。変えるのは入力の IR だけ。
5. `TilView` は `hex::til::TilView` 1 つにする。`decomp_session.hpp` の仮の型は消す。

---

## §4. 新フェーズ P5W — 配線（P5 の後、P6 の前）

P5W が終わるまで P6 の経路反転をしない。各ステップは別 PR。各 PR で G1–G15。

### W0. main を緑に戻し、記録を直す（挙動変更なし）
- `check-analysis-proof`: userscript 生成物を正規ビルドで同期（親だけがコミット、G7）、`semantic-v2` レーンの最初の失敗を直す。
- `check-repo-regression`: `liftReexecutableText` / `liftReexecutableLines` の 3 件（not ok 57–59）の最初の決定的な乖離を直す。テストを弱めない。
- 台帳 §3 / §5 / §7、`HEX_MASTER_ARCHITECTURE.md`、`PROGRESS.md` の数値を §1 の値に更新。D10 のコメント 2 か所を直す。
- 完了条件: main の exact SHA で `check-analysis-proof`、`check-repo-regression`、`invariant-gates`、`cpp-native-tests` が緑。

### W1. 呼び出しの効果を SSA で正しく表す（D4）
**対象**: `ir_core.hpp`、`ir_ssa.cpp`、`ir_ssa.hpp`、新規 `cpp/tests/test_ir_call_effects_native.cpp`。

**仕様**
1. 新しい op `OP_CALL_CLOBBER`（結果 = 「この呼び出しで壊れた値」。`src0` = 呼び出し命令の id、`imm` = 壊れたレジスタ番号、`pc` = 呼び出しの pc）。定数畳み込み・コピー伝播・CSE はこの値を不明として扱う。DCE は使われなければ消してよい。
2. `OP_CALL` / `OP_ICALL` の直後に、次のスロットへ新しい値を定義する:
   - GPR: x0〜x17（x0 / x1 は戻り値の規則 4 で上書き）。x30（LR）。
   - x18: AAPCS64 では壊れたものとする。Darwin（`AbiProfile::target_kind == 1`）では「プラットフォーム予約で、ユーザーコードは触らない」ので保存されたものとする。
   - SIMD: v0〜v7 と v16〜v31 は 128 bit 全部。v8〜v15 は**上位 64 bit だけ**（d8〜d15 は callee 保存）。サブビュー（s / d / q）を持つ実装なら、q ビューは壊れ、d ビューは保存。
   - NZCV。
   - Swift（`swiftcc`）の呼び出し: x21（error）は呼び出しの結果として定義する。x20（self）と x22（async context）は callee 保存として扱う。
   - x19〜x29、sp は保存。sp は呼び出しの前後で同じ値（`OP_CALL` は sp を変えない）。
3. 引数: プロトタイプがある呼び出し（TIL / user_context / ObjC selector）では、W2 の `ir_call_abi` が決めた場所（x0〜x7、v0〜v7、スタック）から読む。プロトタイプが無い呼び出しでは、x0〜x7 のうち「呼び出しの前に同じ基本ブロック内か支配する経路で定義されたもの」を候補引数とし、呼び出しに `partial` 印を付ける。今の「x0..x2 固定」はやめる。引数の数を推測で決めたら G9 違反。決められなければ `partial`。
4. 戻り値: 戻りクラス（`CallReturnKind`）が分かれば、x0 / x0+x1 / v0..v3 / void を結果として定義する。分からなければ x0 を結果、x1 と v0〜v3 を `OP_CALL_CLOBBER` にする。
5. テール呼び出し（`OP_TAILCALL`）と `BR` は関数の終わりなので clobber 不要。

**受け入れ**
```sh
npm run test:cpp-native -- --filter "ir_call_effects|arm64_ir_ssa"
```
必須ベクタ（すべて `test_ir_call_effects_native.cpp` に入れる）:
- `mov x1,#5 ; bl ext ; add x0,x0,x1 ; ret` → `ADD` の第 2 オペランドが `OP_CALL_CLOBBER`。`CONST 5` ではない。
- `fmov d8,#1.0 ; bl ext ; fadd d0,d0,d8 ; ret` → d8 は保存（`CONST`）。同じ形で d16 → clobber。
- `mov x19,#7 ; bl ext ; add x0,x0,x19 ; ret` → x19 は保存。
- Darwin と AAPCS64 で x18 の扱いが違うこと。
- 2 回実行でバイト一致（G5）。

**完了条件**: 上のベクタ全部、既存の `test_arm64_ir_ssa_native` 全緑、sanitize 緑。

### W2. 型推論と呼び出し ABI を SSA IR に載せ替える（D1）
**対象**: `ir_types.{hpp,cpp}`、`ir_call_abi.{hpp,cpp}`、`ir_type_env.*`（必要な分だけ）、テスト `test_ir_types_native.cpp`、`test_ir_type_env_native.cpp`、新規 `test_ir_ssa_types_native.cpp`。

**仕様**
1. 新 API `propagate_ssa_types(const SsaFunction&, TypeEnv&, hex::Arena& result, hex::Arena& scratch, SsaTypeMap* out, const TypePropConfig*, TypePropStats*)`。結果は SSA 値 id ごと。格子・`join_ir_types`・衝突記録・作業予算はそのまま使う。
2. 制約の出どころ: `OP_MEM_LOAD/STORE`（幅・符号・ポインタ）、`OP_ADDR_GLOBAL`（TIL のグローバル型）、`OP_CALL`（TIL / ABI のプロトタイプ → 引数と戻り値）、`OP_FP_*`（float / double）、`OP_SEXT/ZEXT`、比較の符号、`OP_PARAM`（関数自身のプロトタイプ）、user_context の変数型（seed）。
3. `ir_call_abi` を `hex::decompiler::ir` に移し、`SsaFunction` の `OP_CALL` に対して引数・戻り値の場所を決める。W1 の規則 3 / 4 はこの結果を使う。
4. Resident IR 版 `propagate_ir_types` は T0 が使う間だけ残す。新しいコードから呼ばない。P6-4 の後で消す（テストは SSA 版に付け替え、G3）。

**完了条件**: 既存の型テストの入力ベクタを SSA 版でも通す（同じ型が出る）。TIL 既知関数（`printf`、`memcpy`、`objc_msgSend`、`CFStringCreateWithCString` など各分類 1 つ以上）の呼び出しで、引数の型と数が SSA 版で出る。根拠が無い値は `UNKNOWN`（G9）。

### W3. IR v2 経路をつなぐ
> 実装用の作業書（W3a〜W3d、W4a〜c、W5b、D8 ほか。W1/W2 で分かった落とし穴入り）は `docs/HEX_P5W_WORK_ORDERS.md`。食い違ったら作業書が優先。

**対象**: 新規 `cpp/src/decompiler/ir/ir_decompile.{hpp,cpp}`、`ir_c_backend.{hpp,cpp}`、新規 `cpp/tests/test_ir_decompile_e2e_native.cpp`、`engine_runtime.cpp`（親）。

**仕様**
1. 入口 `HexStatus decompile_arm64_ir_v2(DecompSession&, const uint32_t* words, uint32_t n, uint64_t base, const char* name, uint32_t name_len)`。
2. 段: `build_and_optimize_arm64_ssa`（W1 込み）→ `ir_call_abi`（W2）→ `propagate_ssa_types`（W2）→ `run_ir_c_backend` → 結果。各段の失敗は理由コード（§4 W5 の段 id）で返す。テキストの後処理（`ida_style_pipeline`）は通さない。
3. `IrCBackendInput` に `const SsaTypeMap* types` を足す。宣言・キャスト・フィールドアクセスはこの型で決める。`ret_type` は関数自身のプロトタイプから。
4. user_context: 変数改名は `ir_naming`、変数型は W2 の seed、構造体フィールドは型、関数名・戻り型・コメントは AST に入れる。この経路の出力に `maybe_apply_user_ctx_to_arm64_output()` を**呼ばない**（二重適用 0）。`user_ctx_applied` は AST に入れたら真。
5. linemap は AST ノードから作る（テキストを数えない）。
6. 新しい export `hex_engine_decompile_get_emitter_id()` → `0` = 従来、`1` = `arm64-ir-v2`。JS はこの値で後処理を飛ばすか決める（テキストの見た目で推測しない）。
7. この段階では `engine_runtime.cpp` の採用経路は変えない。`decompile_arm64_ir_v2` は shadow（W5）とテストからだけ呼ぶ。

**受け入れ**
```sh
npm run test:cpp-native -- --filter "ir_decompile_e2e|ir_c_backend|ir_structurer|c_printer"
node scripts/run-cpp-native-tests.mjs --sanitize      # CI（ローカルに ASan ランタイムが無い環境では CI で確認）
node scripts/build-wasm.mjs
node tools/decompiler/golden-snapshot.mjs --verify    # 採用出力のバイト一致（経路は変えていない）
```
e2e テストは golden 45 関数の語列をすべて入力にし、(a) 成功または理由付き失敗、(b) 2 回実行でバイト一致、(c) 出力に D4 型の誤り（呼び出しをまたぐ caller-saved の値の使い回し）が無いことを確かめる。

**完了条件**: golden 45 関数すべてで e2e が決定的、採用出力はバイト不変、WASM に新しい部品が実際に入る（W7 で計測）。

### W4. DecompSession を本物にする（D6、D12）
- `decomp_session.hpp` の仮の `TilView` を消し、`const hex::til::TilView* til` にする。`AbiProfile` に `CallingConv`（AAPCS64 / Darwin / Swift）を持たせる。
- `WorkBudget` を W3 の全段で使う。予算切れは `HEX_ERR_RESOURCE_LIMIT` と段 id。黙って打ち切らない（G6）。
- user_context の保存先をセッション所有の可変領域にする（arena から確保）。v1 export の引数と戻り値は変えない。識別子の長さ上限（64 / 128 / 96 / 192）は残す。容量超過は今と同じく明示エラー。
- 既定セッション（`g_default_decomp_session`）は残す。結果ポインタの寿命の契約（次の decompile 呼び出しまで）は変えない。

### W5. shadow v2（D3）
**対象**: `ir_shadow.{hpp,cpp}`、`golden-snapshot.mjs`（S10）。

**仕様**
1. shadow は W3 の `decompile_arm64_ir_v2` を**最後まで**走らせる（scratch の `ArenaScope` 内、採用出力・linemap・loss flags・last tier に触れない。G8 は今と同じ）。
2. 新しい構造体 `HexIrShadowStatsV2`（先頭 `magic, version, size`）と export `hex_engine_ir_shadow_stats_v2`。v1 の構造体（168 B、`static_assert` 済み）と export は意味を変えずに残す（既存の `test_ir_shadow_native.cpp` を壊さない）。閾値の判定には v2 だけを使う。
3. 段 id と理由: `DECODE`、`CFG`、`SSA`、`CALL_ABI`、`TYPES`、`STRUCTURE`、`PRINT`、`BUDGET`、`OOM`。段ごとの失敗回数を tier 別に持つ。
4. **成功の定義**: C テキストが出た、かつ (a) 到達可能なブロックがすべて AST に入った、(b) `__asm` / 未知命令のフォールバック行が 0、(c) 構造化が完了（非可約は goto で可）。型・ABI の `partial` は成功に数えるが、件数を別に記録する。
5. 品質指標（関数ごと）: goto 数、キャスト数、行数、`partial` 呼び出し数、`UNKNOWN` 型の数。採用出力についても同じ指標をとり、差を出す（新規 `tools/decompiler/ir-quality-compare.mjs`、製品コードではない）。
6. ブロック上限を IR パイプラインと同じ値（4096）にそろえ、両方とも 1 つの定数を参照する。

### W6. 計測コーパスと本番フラグ（D5、D9）
1. フラグ: shadow と golden の計測は、本番の採用経路と同じフラグで行う。P6-1 の前は「`app-adapter.js` 経由（フラグ 0）」と「`decompile.js` 既定（`JS_PARITY`）」の 2 系統を別々に記録する。
2. コーパス:
   - ローカル: golden 45 関数（決定性と回帰の確認用。閾値の判定には使わない）。
   - 判定用: `cross-binary-accuracy.yml` の BattleCats / TsumTsum / YWP から、各バイナリの関数を決定的に抽出（アドレス順で先頭 N、N は台帳で固定）。CI の exact SHA で `shadow-report` を artifact として出す（`rhgrive3/actions` の `hex-lane-quality.yml` か専用 workflow。並列数は EP-014 の範囲）。run ID と artifact を台帳に記録（G11）。
3. 閾値（新しい成功定義、判定用コーパス、本番フラグで測る）:
   - P5W 完了: tier 1〜12（`kPasses[0..11]`）が採用した関数で IR v2 成功 ≥ 95%、general が採用した関数で ≥ 80%。
   - P6-1（経路反転）の前: それぞれ 100% / ≥ 99%。かつ品質指標が採用出力より悪くない関数が ≥ 99%、悪くなる関数は 1 件ずつ理由を台帳に書く。

### W7. サイズ
- W3 のあと `node scripts/build-wasm.mjs` で raw / gzip を計り、台帳の収支表に書く。gzip が 1.40 MiB を超えたら P6-3 / P6-7 の削除を前倒しする（v1 §7 と同じ）。
- 配線前の今は、新しい部品は `--gc-sections` で消えているので 0 B。配線で初めて増える、と台帳に明記する。

---

## §5. P6 の更新（v1 §4 Phase 6 との差分）

v1 の手順 1〜8 に次を加える / 変える。

- **前提**: P5W の完了条件と W6 の P6-1 前の閾値が、同じ exact SHA で真。
- **P6-0（新）フラグの統一**: `hex-engine-bridge.js:5517` で ARM64 呼び出しに `JS_PARITY` を付けない。`decompile.js:444` の既定もそろえる。この PR では経路は変えない（`HEX_EMIT_FLAG_DISABLE_IR_PIPELINE` で今の採用経路を保つ）ので、golden はバイト一致のまま。
- **P6-1 経路反転**: ARM64 は全語数でまず `decompile_arm64_ir_v2`。失敗したら general。`loss_flags` に `IR_FALLBACK` と W5 の段 id。v1 の「`arm64_ir_pipeline` を核に」は「`decompile_arm64_ir_v2` を核に」と読み替える。
- **P6-2 出所マーカー**: W3-6 の `emitter_id` を JS が読み、`idaStyleLines` / `formatCleanViewLines` を飛ばす。
- **P6-5（変更）古い IR パイプラインの退役**: `try_emit_arm64_ir_pipeline`、専用デコーダ（`arm64_ir_pipeline.cpp:92-147`）、古い SSA / `infer_ssa_types`、二重の SSA 構築（`:4335-4345`）を消す。`test_decomp_session_native.cpp` と golden の tier 13 は IR v2 に付け替え（G3）。
- **P6-6（追加）JS のフォールバック（2026-12-03 決定: A）**: ARM64 では、WASM が結果を出せないときに JS のデコンパイラ（`js/decompile.js` の `baseDecompile`）へ切り替えない。代わりに `status: 'unsupported'`、`reason: '<理由コード>'`（例: `wasm_unavailable`、`missing_arm64_words`、`too_large`、`engine_unsupported`）、`engine: 'wasm'` を持つ結果を返し、UI はその理由を表示する。ブラウザ版とユーザースクリプト版の両方に同じ規則を当てる（ユーザースクリプトも `hex_engine.wasm` を同梱して、本体と Worker に渡している: `js/userscript/protected-workers.js:40-46`）。x86_64 は今回は変えない。
  - 先に満たす条件（これを満たす前に JS フォールバックを外さない）: (1) エンジンの読み込み前に呼ばれたときは `unsupported` にせず、読み込みを待つ（または `reason: 'engine_loading'` で再試行できる形にする）。(2) W6 の実バイナリコーパスで、ARM64 の `decompile_result:js` の割合を測り、台帳に書く。(3) `HEX_ENGINE=js` は開発用の明示的な切り替えとしてだけ残し、本番の既定の経路からは JS デコンパイラに届かないことをテストで固定する。
- **P6-8（追加）**: D7 のとおり分類器 export と必須の WASM 比較。
- それ以外（経路反転と削除を別 PR、x86_64 と JS_PARITY のテストを変えない、生成物は親だけ）は v1 のまま。

---

## §6. 不変条件の追加

| ID | 不変条件 | 機械的な確認 |
|---|---|---|
| G13 | ARM64 デコンパイルの意味は `SsaFunction` 上だけで決める。新しいコードが Resident IR の型・ABI 結果を ARM64 出力に使わない | `ir_types` / `ir_call_abi` の include 元の棚卸し（W2 以降、Resident IR 版を include するのは T0 だけ） |
| G14 | 呼び出しをまたいで caller-saved レジスタの値を使い回さない | W1 のベクタ + W3 の e2e |
| G15 | 閾値の判定は W5 の成功定義・W6 の判定用コーパス・本番フラグでだけ行う。golden 45 関数の数字で判定しない | 台帳の記録形式（コーパス名、フラグ、run ID） |

G1〜G12 は v1 のまま。

---

## §7. レーン（v1 §5.1 との差分）

| レーン | P5W での担当 |
|---|---|
| S1 | W1（`ir_core.hpp` の op 追加、`ir_ssa.cpp` の呼び出し効果） |
| S2 | W2 の `propagate_ssa_types` |
| S3 | W2 の `ir_call_abi` 移設、P6-8 の分類器 export |
| S4 | W3 の `ir_c_backend` 型入力と `ir_decompile` |
| S5 | W4 の user_context 可変化、W3-4 の AST 適用 |
| S6 / S7 | D8（エミュ v2 の `static_assert` と JS の v2 経路） |
| S8 | W4 の `DecompSession` / `TilView` 統一 |
| S9 | W0 の生成物同期と CI、W6 の CI workflow |
| S10 | W5 の `golden-snapshot.mjs` / `ir-quality-compare.mjs`、W3 の e2e ベクタ、反例探し |

親（統合オーナー）: `engine_runtime.cpp`、`scripts/build-wasm.mjs`、生成物、台帳。W1 と W2 は `ir_core.hpp` を両方触るので、W1 を先にマージしてから W2。

---

## §8. 投入用プロンプト（v2。v1 §9 を置き換える）

```text
<role>
あなたは rhgrive3/hex-ida の実装リード（統合オーナー）です。
</role>

<must_read_first>
1. docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md（この設計。v1 との差分と残りの仕様）
2. v1: docs/HEX_ARCH_CONSOLIDATION_IMPLEMENTATION_PROMPT.md（完了済みフェーズの仕様。v2 と食い違えば v2 が優先）
3. docs/HEX_COMPLETION_GOAL.md、docs/ENGINEERING_PROCESS_GUARDRAILS.md（MUST/MUST NOT はマージブロック）
</must_read_first>

<goal>
1. W0: main の exact SHA を緑にし、台帳と文書の数値を直す。
2. W1〜W7: SSA IR（hex::decompiler::ir）を唯一のデコンパイラ IR にし、
   呼び出し効果・型・ABI・C 出力を一気通貫でつなぐ。shadow v2 で、本番フラグと実バイナリで測る。
3. P6: フラグ統一 → 経路反転 → 出所マーカー → 古い経路の退役（v2 §5）。
4. その後 P8b、P9b、P9c（v1 のまま）。
</goal>

<order>
W0 → W1 → W2 → W3 → (W4, W5 並列) → W6 → W7 → P6-0 → P6-1 → … → P6-8 → P8b
D8 は W0 と並列。P9b → P9c は W0 の後いつでも（ファイル所有が重ならない）。
前のステップの完了条件が exact SHA で真になるまで、次を main に統合しない。
</order>

<invariants>
v1 の G1–G12 と v2 の G13–G15。特に:
- 呼び出しをまたいで caller-saved の値を使い回さない（G14）。
- 閾値は shadow v2 の成功定義・判定用コーパス・本番フラグでだけ判定する（G15）。
- 採用出力は P6-1 まで golden でバイト一致。
- 生成物は親だけがコミット。テスト・検証器・分母を弱めない。
</invariants>

<verification>
ローカル（軽いもの）:
  npm run test:cpp-native
  node tools/decompiler/golden-snapshot.mjs --verify
  node scripts/build-wasm.mjs
  node scripts/run-quiet-command.mjs --label check -- npm run check
CI（exact SHA、run ID と artifact を台帳へ）:
  cpp-native-tests（sanitize 込み）、cross-binary-accuracy（shadow-report artifact）、品質・実ゲーム・性能スイート
</verification>

<done_definition>
各ステップは「実装 + テスト + 統合 + 生成物同期 + exact-head 検証」が全部真のときだけ DONE。
本当に塞がれたものだけ、他を全部終えてから、具体的なブロッカーを 1 文で書く。
既知の範囲外ブロッカー（v1 と同じ）: x86_64 の IR 化が無い限り、JS_PARITY ビットと ida_*.cpp を完全には消せない。
</done_definition>
```

---

## §9. この改訂で実行した確認（main @ 6c62486）

| 確認 | 結果 |
|---|---|
| `node scripts/run-cpp-native-tests.mjs` | 49/49 PASS（17.1 s） |
| `node scripts/run-cpp-native-tests.mjs --sanitize` | この作業環境には `libclang_rt.asan` が無く、リンクで止まる（環境の問題）。CI の `cpp-native-tests`（SHA 6c62486、push）は success |
| `node tools/decompiler/golden-snapshot.mjs --verify` | 45/45 PASS、2 回実行でバイト一致 45/45。tier 13（IR パイプライン）4、tier 14（general）6 |
| `… --shadow-report` | 全体 44/45 「成功」（decode + CFG だけの定義。D3） |
| D4 の再現（`ir_ssa.cpp` + `arm64_decode.cpp` + `cfg_engine.cpp` + `loop_engine.cpp` を clang++ -std=c++20 でビルド） | `%68 = ADD(%67 CALL, %66 CONST 5)`。呼び出しの後も x1 = 5 と扱う |
| WASM 計測（Node） | raw 2,951,806 B / gzip-9 1,012,759 B / 299 exports / 0 imports / 189–1024 pages |
| include 元の棚卸し | `ir_call_abi.hpp`、`ir_types.hpp`、`ir_c_backend.hpp` を include する本番コード 0 |
| main CI（run 46998635028） | `check-analysis-proof`、`check-repo-regression`、`invariant-gates` が failure |
