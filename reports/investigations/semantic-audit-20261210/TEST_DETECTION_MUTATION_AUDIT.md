# 既存テストの検出能力監査およびMutation Testing結果レポート (`277b46314`)

- **監査対象コミット**: `277b4631499e5b87c3d8e2a9e0a25563ef5b97c3`
- **隔離実施**: 意図的な誤実装（ミュータント12種）のコンパイルおよびテスト実行はすべて専用隔離ディレクトリ `/tmp/hex-ida-audit-mut/mutants/` で実施し、製品ブランチおよび `/mnt/workspace/hex-ida`・`/tmp/hex-ida-audit` の追跡ファイルは一切変更していない。
- **監査対象テスト基盤（計10スイート）**:
  1. [measure.mjs](../../../tools/decompiler/quality/measure.mjs)（G-RECOMPILE 5,000関数ゲート）
  2. [arm64-runtime.mjs](../../../tools/validation/arm64-runtime-oracle/arm64-runtime.mjs)（QEMU vs ホスト実行オラクル）
  3. [test_arm64_semantic_diff_exec_native.cpp](../../../cpp/tests/test_arm64_semantic_diff_exec_native.cpp)（49ケース差分実行ハーネス）
  4. [test_ir_c_semantics_native.cpp](../../../cpp/tests/test_ir_c_semantics_native.cpp)（C生成・コンパイル・実行回帰テスト）
  5. [test_ir_c_backend_native.cpp](../../../cpp/tests/test_ir_c_backend_native.cpp)（373チェック）
  6. [test_ir_call_args_native.cpp](../../../cpp/tests/test_ir_call_args_native.cpp)（235チェック）
  7. [test_ir_ssa_call_abi_native.cpp](../../../cpp/tests/test_ir_ssa_call_abi_native.cpp)（830チェック）
  8. [test_ir_structurer_native.cpp](../../../cpp/tests/test_ir_structurer_native.cpp)
  9. [test_arm64_abi_classifier_native.cpp](../../../cpp/tests/test_arm64_abi_classifier_native.cpp)（166チェック）
  10. [test_ir_decompile_native.cpp](../../../cpp/tests/test_ir_decompile_native.cpp)（342チェック）

---

## 1. テスト基盤別の静的構造・盲点監査

| テストスイート | 行数 | 部分文字列検査 (`strstr`/`contains`) | 生成Cを実実行? | 構造的な検出盲点 |
|---|---:|---:|:---:|---|
| [test_ir_c_backend_native.cpp](../../../cpp/tests/test_ir_c_backend_native.cpp) | 3,302 | **93件** | **いいえ** | `strstr(text, "return ") != nullptr` や `strstr(text, "<") \|\| strstr(text, ">=")` 等の文字列含有チェックに依存。意味論・戻り値・分岐方向を検証不能。 |
| [test_ir_structurer_native.cpp](../../../cpp/tests/test_ir_structurer_native.cpp) | 696 | **41件** | **いいえ** | トークン存在チェック中心。制御フローの意味論的等価性を未検証。 |
| [test_ir_decompile_native.cpp](../../../cpp/tests/test_ir_decompile_native.cpp) | 1,292 | 6件 | **いいえ** | `status`/`loss_flags`＋少数 `strstr` のみ。実行検証ゼロ。 |
| [test_ir_c_semantics_native.cpp](../../../cpp/tests/test_ir_c_semantics_native.cpp) | 1,364 | 8件 | **はい** | `-std=c11 -O0/-O2 -fsanitize=undefined` で実実行する最強のネイティブテストだが、カバレッジが狭い（`UDIV32`、符号付き/なし `<`/`>` 分岐、シフト量≥32のレジスタシフト等が未網羅）。 |
| [test_arm64_semantic_diff_exec_native.cpp](../../../cpp/tests/test_arm64_semantic_diff_exec_native.cpp) | 909 | 0件 | **はい** | `qemu-aarch64` 不在環境では内蔵エミュレータが `LDADDAL`/`SMULL`/`UMULL`/`SMULH` 未対応で **18/49件 (36.7%) が `UNVERIFIABLE`**。さらに関数呼び出し・`CBZ`/`CBNZ`・`UDIV32`・シフト量≥32・負数 `CMP_SLT` が **0件**。 |
| [test_ir_call_args_native.cpp](../../../cpp/tests/test_ir_call_args_native.cpp) | 1,169 | 1件 | **いいえ** | SSA段の `fn.call_args[]` 順序のみ検証し、最終生成Cの引数順を未検証。 |
| [test_ir_ssa_call_abi_native.cpp](../../../cpp/tests/test_ir_ssa_call_abi_native.cpp) | 2,383 | 1件 | **いいえ** | SSAバインディングの検証は堅牢（830件）だが、生成Cの実行は無し。 |
| [test_arm64_abi_classifier_native.cpp](../../../cpp/tests/test_arm64_abi_classifier_native.cpp) | 967 | 2件 | **いいえ** | 分類器単体のテーブルテスト（IR loweringとは分離）。 |
| [measure.mjs](../../../tools/decompiler/quality/measure.mjs) | 1,418 | — | **構文のみ** | 全拒否や出力縮小に対するゲート（`successRate`, `clangPassCount`, `totalBytes` ≥15%低下, `compareFunctionEvidence`）は堅牢だが、**構文検査 (`clang -fsyntax-only -w`) 専用**のため、戻り値消失・引数入替・分岐反転を一切検出できない。 |
| [arm64-runtime.mjs](../../../tools/validation/arm64-runtime-oracle/arm64-runtime.mjs) | 419 | — | **はい (QEMU)** | ① **`HEX_ORACLE_REQUIRE_PASS=1` 未設定時は100%失敗しても終了コード `0`**（[L411-418](../../../tools/validation/arm64-runtime-oracle/arm64-runtime.mjs#L411-L418)）; ② `qemu-aarch64` と最新WASM再ビルドが必要; ③ **関数呼び出しケースが0件**。 |

---

## 2. 重点検証項目（セクション5チェックリスト）の判定結果

| 潜在的なテスト欠陥 | 既存テストを通過しうるか？ | 実証されたメカニズム |
|---|---|---|
| **引数が入れ替わってもPASSする** | **YES**（ネイティブ8スイート中6スイート＋`measure.mjs`＋`arm64-runtime.mjs`を通過） | `M1`（直接callの第1/第2引数を入替）は `test_arm64_semantic_diff_exec_native`・`test_ir_call_args_native`・`test_ir_decompile_native` を**素通り**。捕捉は `test_ir_c_semantics_native` と `test_ir_c_backend_native:733` (`strstr("f(a1, a2, a3, a4);")`) のみ。 |
| **ビット幅が間違ってもPASSする** | **YES**（**全ネイティブ実行スイートを100%素通り！**） | 非等価バグ `M3c`（32bit `UDIV W` を64bit除算に変更）および `M2b`（レジスタシフトの `& 31`/`& 63` マスク削除）は、**`test_ir_c_semantics_native` と `test_arm64_semantic_diff_exec_native` の両方をPASS**。脆弱な `strstr` 1箇所だけで偶然捕捉された。 |
| **戻り値が消失してもPASSする** | **YES**（`test_ir_c_backend_native` 373/373 PASS および `measure.mjs` PASS） | `M4`（非エントリブロック `b > 0` の `return expr` をすべて `return 0` に置換）が `test_ir_c_backend_native` 全373チェックを通過（`strstr("return ") != nullptr` のため）。実行系2スイートと `test_ir_decompile_native` で捕捉。 |
| **片方の分岐だけ正しくても / 条件反転でもPASSする** | **YES**（8スイート中7スイートを通過） | `M6`（`CBZ`/`CBNZ` 反転）は `test_arm64_semantic_diff_exec_native` (31/31)・`test_ir_c_backend_native` (373/373)・`test_ir_decompile_native` (342/342) を**すべてPASS**。`M5`（符号付き `<` を符号なし `<` に反転）は**実行系2スイート両方をPASS**。 |
| **生成Cに特定文字列が存在するだけでPASSする** | **YES**（合計 **140箇所** の `strstr`/`contains`） | `test_ir_c_backend_native` (93件), `test_ir_structurer_native` (41件), `test_ir_decompile_native` (6件)。`M4`, `M2b`, `M3c`, `M5` の結果が直接実証。 |
| **正常な入力をすべて拒否しても品質ゲートを通過する** | `measure.mjs --compare` とネイティブ5スイートは**阻止**。**ただし `arm64-runtime.mjs` に抜け穴あり** | `M10`（全関数 `HEX_ERR_UNSUPPORTED`）は `measure.mjs` の比較ゲートおよび5/8ネイティブテストで阻止。ただし `arm64-runtime.mjs` は `HEX_ORACLE_REQUIRE_PASS=1` が無いと全失敗でも exit `0` を返す。 |
| **一部の処理を無効化してもPASSする** | **YES**（8スイート中7スイート＋G-RECOMPILEを通過） | `M7`（MBA簡約無効化）・`M8`（Magic Division無効化）は `test_ir_c_backend_native` の統計カウンタ検査のみで検知され、他の7スイート・G-RECOMPILEでは完全に無検知。 |

---

## 3. 実測 Mutation Testing マトリクス（12ミュータント × 8ネイティブスイート = 96実行）

各ミュータントは `/tmp/hex-ida-audit-mut/mutants/` で対象 `.cpp` 1ファイルのみを改変・コンパイルし、残り68個の未改変オブジェクトとリンクして全8ネイティブテストを実行した（`test_arm64_semantic_diff_exec_native` は `CC=gcc` でベースライン `pass_emu_only = 31/31`、18件 `UNVERIFIABLE` のため `pass_emu_only < 31` で KILL 判定）。

| ミュータントID | 注入した誤実装（実コード位置） | `c_sem` (実行) | `diff_exec` (31実行) | `c_back` (`strstr`) | `call_args` | `ssa_abi` | `struct` | `abi_cls` | `decomp` | 検出数 (/8) | 実行系で検出? |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|---:|:---:|
| **M1** `swap_call_args` | 直接callの `arg_buf[0]`↔`arg_buf[1]` 入替 (`ir_c_backend.cpp:2009`) | **KILL** | pass | **KILL** | pass | pass | pass | pass | pass | 2 / 8 | はい (1/2) |
| **M2** `drop_shift_mask` | 全シフトの `& 31`/`& 63` マスク削除 (`ir_c_backend.cpp:2404`) | **pass** | **pass** | **KILL** | pass | pass | pass | pass | pass | **1 / 8** | **NO (0/2!)** |
| **M2b** `drop_reg_shift_mask` | レジスタシフト `LSLV`/`LSRV`/`ASRV` のみマスク削除 (`L2406`) | **pass** | **pass** | **KILL** | pass | pass | pass | pass | pass | **1 / 8** | **NO (0/2!)** |
| **M3** `wrong_w32_add_width`* | 32bit `OP_ADD` のAST型を `u64` 化（後段 `OP_ZEXT` で等価）* | pass | pass | pass | pass | pass | pass | pass | pass | *0/8 (等価)* | *等価* |
| **M3b** `drop_w32_add_wrap`* | 32bit `OP_ADD` を64bit化（後段 `OP_ZEXT` で等価）* | pass | pass | pass | pass | pass | pass | pass | pass | *0/8 (等価)* | *等価* |
| **M3c** `wrong_udiv32_width` | **非等価**: 32bit `UDIV W` を64bit `uint64_t` 除算に変更 (`L2358`) | **pass** | **pass** | **KILL**† | pass | pass | pass | pass | pass | **1 / 8** | **NO (0/2!)** |
| **M4** `drop_nonentry_ret_val` | 非エントリブロック `b > 0` の戻り値を `0` に置換 (`L6381`) | **KILL** | **KILL** (24/31) | **pass** | pass | pass | pass | pass | **KILL** | 3 / 8 | はい (2/2) |
| **M5** `flip_slt_unsigned` | 符号付き `CMP_SLT` (`<`) を符号なし `<` に反転 (`L903`) | **pass** | **pass** | **KILL** | pass | pass | pass | pass | pass | **1 / 8** | **NO (0/2!)** |
| **M6** `invert_cbz_cbnz` | `CBZ`/`CBNZ` 条件反転 (`CCMP_NE`↔`CCMP_EQ`, `L3529`) | **KILL** | **pass** | **pass** | pass | pass | pass | pass | **pass** | **1 / 8** | はい (1/2) |
| **M7** `disable_mba_pass` | MBA簡約パスを無効化 (`ir_expr_simplify.cpp:1830`) | pass | pass | **KILL** | pass | pass | pass | pass | pass | 1 / 8 | 対象外 |
| **M8** `disable_magic_div_pass` | Magic Division復元パスを無効化 (`ir_expr_simplify.cpp:1805`) | pass | pass | **KILL** | pass | pass | pass | pass | pass | 1 / 8 | 対象外 |
| **M9** `drop_last_unproto_arg` | 引数3個以上の未プロトタイプcallで最終引数を欠落 (`L1582`) | **pass** | **pass** | **KILL** | **KILL** | pass | pass | pass | pass | 2 / 8 | **NO (0/2!)** |
| **M10** `fail_closed_all` | 全入力を `HEX_ERR_UNSUPPORTED` で拒否 | **KILL** | **KILL** (0/31) | pass | **KILL** | **KILL** | pass | pass | **KILL** | 5 / 8 | はい (2/2) |
| **M11** `flip_sgt_unsigned` | 符号付き `CMP_SGT` (`>`) を符号なし `>` に反転 (`L907`) | **pass** | **KILL** (29/31) | **pass** | pass | pass | pass | pass | **pass** | **1 / 8** | はい (1/2) |

> - `*` `M3`/`M3b` は生成C確認により等価ミュータントと確定したため分母から除外。代わりに100%非等価なビット幅バグ `M3c`（例: `0x100000006ULL / 2` が `3` でなく `0x80000003` になる）を構築・検証した。
> - `†` `M3c` は実行オラクルではなく、`test_ir_c_backend_native:241` の `strstr(text, "/ 3")` に偶然引っかかって検出されたに過ぎない。

### 集計キル率と最重要強化提言
- **非等価な意味論バグ10種 (`M1, M2, M2b, M3c, M4, M5, M6, M9, M10, M11`) に対するキル率**:
  - 全8ネイティブスイート合計: **10 / 10 (100%)** — ただし **6 / 10 (`M2, M2b, M3c, M5, M6, M11`) はわずか1スイートのみでの単独検出（冗長性ゼロ）**。
  - **ネイティブ実行オラクル2スイート合計 (`test_ir_c_semantics_native` + `test_arm64_semantic_diff_exec_native`)**: **わずか 5 / 10 (50.0%)！**
  - `test_arm64_semantic_diff_exec_native` 単体: **3 / 10 (30%)**、`test_ir_c_semantics_native` 単体: **4 / 10 (40%)**。
- **優先強化事項**:
  1. `test_arm64_semantic_diff_exec_native.cpp` に①シフト量 `{0,31,32,33,63,64,255}` の `LSLV`/`LSRV`/`ASRV`、②上位32bitゴミ付き `UDIV W`、③負数含む全10条件コード (`lt,le,gt,ge,lo,ls,hi,hs,eq,ne`)、④`CBZ`/`CBNZ`（分岐成立・不成立の両経路）、⑤非可換多引数関数呼び出しを追加する。
  2. 内蔵エミュレータ `HexArm64EmuStateV2` に `SMULL`/`UMULL`/`SMULH`/`LDADDAL` を追加し、36.7% (`18/49`) の `UNVERIFIABLE` を解消する。
  3. `arm64-runtime.mjs` をデフォルト fail-closed（失敗時は常に非ゼロ終了）に改める。
  4. `tools/validation/independent-verify` (`python3 -m iv`) の差分実行＋Z3 SMT検証を PR / nightly の必須回帰ゲートへ昇格させる。
