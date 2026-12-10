# G-RECOMPILE 5,000関数コーパス失敗原因分類レポート (`277b46314`)

- **監査対象コミット**: `277b4631499e5b87c3d8e2a9e0a25563ef5b97c3` (`#10014`: Declare direct callees so recompiled C keeps X0 types)
- **コーパス**: `/mnt/workspace/hex-ida/tools/decompiler/corpus/corpus-v1.json`（5,000関数: iOS 4,898 / CodeFuse 57 / Golden 45）
- **実行条件**: 隔離worktree `/tmp/hex-ida-audit` 上の `audit-diag-runner`（`flags = 512` = `HEX_EMIT_FLAG_RECOMPILE_C = 1u << 9u`、`abi = darwin`）＋ `clang-18 -fsyntax-only -x c -std=gnu11 -w -Wno-implicit-function-declaration -`（`#include <stdint.h>\n` プレリュード付与、[measure.mjs](../../../tools/decompiler/quality/measure.mjs) および [native-decompile-runner.cpp](../../../tools/decompiler/quality/native-decompile-runner.cpp) と同一条件）
- **原因特定手法**: エラーメッセージだけの機械分類を行わず、全1,837件の `status != 0` 関数について、本番36 MiBスクラッチ / 4 MiB出力上限下での隔離行レベル計測ビルド（`ir_c_backend.cpp` / `ir_decompile.cpp` / `ir_ssa.cpp`）とCapstone ARM64逆アセンブルを組み合わせ、**1,839件すべての失敗を100%実コードのファイル名・行番号へ帰属**した（未分類0件）。

---

## 1. 実測サマリー（ベースライン `277b46314`）

| 指標 | 件数 | 割合 (/5,000) | 備考 |
|---|---:|---:|---|
| コーパス総関数数 | **5,000** | 100.00% | 固定コーパス `corpus-v1` |
| デコンパイル成功 (`status == 0`, `HEX_OK`) | **3,163** | **63.26%** | 全件 IR v2 (`tier = 13`) |
| デコンパイル拒否 (`status == 4`, `HEX_ERR_UNSUPPORTED`) | **1,837** | **36.74%** | OOM (`status=2`): 0 / Budget (`status=3`): 0 / Internal (`status=5`): 0 |
| **Clang-18構文合格** (`status == 0` かつ Clang OK) | **3,161** | **63.22%** | `#10014` 記録値は3,159（環境Clang差）; ホスト `clang-18` で3,161 |
| **Clang-18構文失敗** (`status == 0` だが Clang NG) | **2** | **0.04%** | `idx=4627`, `idx=4889`（共に `CEXPR_TERNARY` の `-Wint-conversion`） |
| **G-RECOMPILE失敗合計** | **1,839** | **36.78%** | 1,837件拒否 ＋ 2件Clang失敗 |

### 関数規模別（Stratum別）内訳（実測）

| Stratum（命令語数） | 総数 | `status == 0` | 成功率 | Clang PASS | Clang合格率 | 失敗件数 |
|---|---:|---:|---:|---:|---:|---:|
| `1-16` | 1,000 | 985 | 98.5% | 985 | 98.5% | 15 |
| `17-64` | 1,200 | 1,019 | 84.9% | 1,019 | 84.9% | 181 |
| `65-512` | 1,675 | 904 | 54.0% | 904 | 54.0% | 771 |
| `513-2048` | 900 | 206 | 22.9% | 205 | 22.8% | 695 |
| `2049-8192` | 225 | 49 | 21.8% | 48 | 21.3% | 177 |
| **合計** | **5,000** | **3,163** | **63.26%** | **3,161** | **63.22%** | **1,839** |

> [!IMPORTANT]
> 成功率が `1-16` 語の **98.5%** から `2049-8192` 語の **21.8%** まで急落する主因は、命令デコード失敗・CFG構造化失敗・OOMではなく、**関数が大きいほどプロトタイプ不明の関数呼び出し数が増え、`ir_c_backend.cpp:1563` / `L1595` の過剰に保守的な `unknown_arg_count` ガードにほぼ確実に引っかかる**ためである。

---

## 2. 失敗原因の分類表（全1,839件 — 排他的主因分類＋重複ヒット数）

複雑な関数は複数の拒否ガードを同時に踏むため、以下では（1）合計が厳密に **1,839** になる**排他的主因分類**（優先度: 真の未対応命令/データ > 未解決間接分岐 > 128bit SIMD > ABI多レジスタ戻り値 > 宣言衝突 > 過剰な未プロトタイプcallガード > Clangエラー）と、（2）**複数要因カウント（うち単独発火数 `solo`）** の両方を示す。

| 分類カテゴリ | 主因件数 | 失敗構成比 | 重複含む件数 (単独発火) | 妥当性評価（Sound vs 過剰fail-closed） |
|---|---:|---:|---:|---|
| **過剰なfail-closed判定**（未プロトタイプcallの引数・スタック引数ガード） | **1,229** | **66.83%** | 1,745 (単独 **813**) | **大半が過剰**（`L1563`: 1,048件/単独404、`L1595`: 1,028件/単独407） |
| **ABI推論失敗**（未プロトタイプcallの非X0/FP/複合戻り値 `OP_CALL_CLOBBER` 読み取り） | **310** | **16.86%** | 354 (単独 **35**) | プロトタイプ無しでは妥当なfail-closed；関数間ABI/TILで改善可能 |
| **CFG構造化失敗 / 未解決間接分岐**（自関数内コードを指す未解決 `BR Xn` ジャンプテーブル） | **156** | **8.48%** | 158 (単独 **5**) | `.rodata` 無し単体実行では**妥当なfail-closed**；構造化器失敗は **0件** |
| **命令未対応 — 128bit Vector/SIMD相互運用**（`vec128_wide` 消費者・Qストアガード） | **102** | **5.55%** | 113 (単独 **11**) | 混在: 約40%は妥当、約60%は64bit `v0.2s` NEONの誤タグ付け（過剰） |
| **命令未対応 — システム/特殊/排他命令**（`FPCR`/`FPSR`, LL/SC, `DMB`, `PAC`, `SVC`） | **25** | **1.36%** | 25 (単独 **16**) | **妥当なfail-closed**（移植可能なC意味論が存在しない） |
| **Cコード生成失敗**（`CPrinter` `declaration_conflict`） | **6** | **0.33%** | 12 (単独 0) | `#10014` の直接呼び出しextern宣言衝突 |
| **型推論失敗**（`FP_RINT` 戻り値型ガード `L561` = 3件 ＋ 未解決NZCVフラグ `L2058` = 3件） | **6** | **0.33%** | 6 (単独 **3**) | `L561` はFP戻り値型推論欠落、`L2058` はフラグABI生存期間 |
| **SSA構築失敗**（`IRV2_SSA` `DEC_INVALID`: OLLVM難読化関数内の埋込データ語） | **3** | **0.16%** | 3 (単独 **3**) | **妥当なfail-closed**（`idx=4278, 4285, 4872` は命令でなく生データ） |
| **Clangコンパイル失敗**（`status == 0` だが Clang NG） | **2** | **0.11%** | 2 (単独 **2**) | `#10014` の `CEXPR_TERNARY` ポインタ↔整数変換漏れバグ |
| **OOM**（本番36 MiB上限下での `IRV2_OOM`） | **0** | **0.00%** | 0 (16 MiB時 20) | 36 MiBでは0件。ただし **16 MiB時60件が `IRV2_STRUCTURE` に誤分類**（別紙バグ `HEX-AUD-023`） |
| **WorkBudget超過** (`IRV2_BUDGET`) | **0** | **0.00%** | 0 | 最大関数は8,192語 == `kMaxIrV2Words` |
| **その他** | **0** | **0.00%** | 0 | 未分類残差 **0件** |
| **合計** | **1,839** | **100.00%** | — | **3,161 PASS + 1,839 FAIL = 5,000** |

---

## 3. 実コード拒否箇所ヒストグラム（全21アクティブ箇所・100%帰属）

| 順位 | ステージ / カウンタ | 実コード位置 | 該当関数数 | 単独発火数 | 根本原因 |
|---:|---|---|---:|---:|---|
| 1 | `unknown_arg` | [ir_c_backend.cpp:1562-1564](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L1562-L1564) | **1,048** | **404** | `site->unprototyped_stack_args_unknown` ([ir_ssa_call_abi.cpp:1118-1119](../../../cpp/src/decompiler/ir/ir_ssa_call_abi.cpp#L1118-L1119)): プロローグのcallee-saved退避 `stp` に反応してスタック引数不明と誤判定 |
| 2 | `unknown_arg` | [ir_c_backend.cpp:1592-1596](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L1592-L1596) | **1,028** | **407** | 未プロトタイプcallの引数配列に `kNoVal` / `OP_CALL_CLOBBER` の「穴」がある（例: 先行 `bl` 後に `ldp x0, x2` → `x1` がclobber）→ `?` 出力 |
| 3 | `unknown_arg` | [ir_c_backend.cpp:1841-1844](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L1841-L1844) | **416** | 0 | `IR_CALL_ARG_UNPROTOTYPED_WIDE`（`hex_vec128_t` 非確定または他引数型不明） |
| 4 | `unhandled` + `undeclared` | [ir_c_backend.cpp:3464-3468](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3464-L3468) + [L711](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L711) | **354** | **35** | 未プロトタイプcall後の非X0 `OP_CALL_CLOBBER` 読み取り（`s0`/`s1`/`d0..d3`/`x1..x3` 等のFP/HFA/複合戻り値） |
| 5 | `unhandled` | [ir_c_backend.cpp:6227-6229](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6227-L6229) | **158** | **5** | 自関数コード領域を指す未解決 `BR Xn` ジャンプテーブル（`indirect_branch_targets_own_code`） |
| 6 | `unknown_arg` | [ir_c_backend.cpp:1846-1848](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L1846-L1848) | **143** | 0 | 未プロトタイプcallに `float`/`128-bit` 引数と型不明引数が混在 |
| 7 | `unhandled` | [ir_c_backend.cpp:5276-5280](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L5276-L5280) | **106** | **11** | `vec128_wide[id]` が非128bit命令または未プロトタイプcall引数で消費される |
| 8 | `unknown_arg` | [ir_c_backend.cpp:6891-6895](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6891-L6895) | **36** | **2** | 自己再帰呼び出しにおける `in_*` スナップショット欠落 |
| 9 | `unknown_arg` | [ir_c_backend.cpp:7353](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L7353) | **13** | 0 | 自己再帰呼び出しの引数個数不一致 (`self_arity != pi`) |
| 10 | `IRV2_VALIDATE` | [ir_decompile.cpp:960-967](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L960-L967) | **12** | 0 | `res.printed.declaration_conflict`（同一calleeへの矛盾するextern宣言） |
| 11 | `IRV2_VALIDATE` | [ir_decompile.cpp:574-581](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L574-L581) | **9** | **9** | `accesses_fp_environment`: 到達可能な `MRS`/`MSR FPCR`/`FPSR` |
| 12 | `unknown_arg` | [ir_c_backend.cpp:7207](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L7207) | **9** | 0 | 自己再帰呼び出しのFP引数幅不一致 |
| 13 | `unhandled` | [ir_c_backend.cpp:5836-5842](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L5836-L5842) | **7** | 0 | 非128bit/非ゼロ拡張確定のVレジスタに対する16B `STR Qt` |
| 14 | `unhandled` | [ir_c_backend.cpp:1265-1271](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L1265-L1271) | **7** | **1** | 非ペアLL/SC排他命令（`LDXR`/`LDAXR`/`STXR`/`STLXR`/`LDXP`/`STXP`） |
| 15 | `unhandled` | [ir_c_backend.cpp:5167-5169](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L5167-L5169) | **6** | **2** | メモリバリア（`DMB`/`DSB`/`ISB` → `IR_SYS_BARRIER`） |
| 16 | `unhandled` | [ir_c_backend.cpp:6028-6032](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6028-L6032) | **6** | 0 | `OP_EXCLUSIVE_CLEAR` (`CLREX`) |
| 17 | `IRV2_VALIDATE` | [ir_decompile.cpp:557-566](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L557-L566) | **3** | **3** | `OP_FP_RINT` かつ `!fn.ret_is_fp && fn.ret_v0_computed` |
| 18 | `unhandled` | [ir_c_backend.cpp:2055-2060](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2055-L2060) | **3** | 0 | 未解決NZCVフラグ入力（`OP_PARAM`/`OP_CALL_CLOBBER` 由来のフラグ） |
| 19 | `IRV2_SSA` | [ir_ssa.cpp:2398-2403](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L2398-L2403) | **3** | **3** | 到達可能ブロック内の `DEC_INVALID`（OLLVM埋込データ語3件） |
| 20 | `unhandled` | [ir_c_backend.cpp:6296-6301](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6296-L6301) | **2** | **2** | `OP_PAC_INTRINSIC` (`PACIASP`/`AUTIASP`) |
| 21 | `IRV2_VALIDATE` | [ir_decompile.cpp:542-552](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L542-L552) | **2** | **2** | `IR_SYS_SVC` (`SVC`) |

### 未対応ARM64命令ニーモニック実測集計（Capstone）
- 全5,000関数中、有効な汎用ARM64命令が `arm64_decode.cpp` でデコード失敗した件数は **0件**（`DEC_INVALID` の3件はすべてOLLVM難読化関数内のデータ語）。
- 移植不能なシステム/排他命令として妥当に拒否された内訳（計25関数）: `stlxr` (9), `mrs fpcr/fpsr` (9), `ldxr` (8), `clrex` (8), `dmb` (6), `ldaxr` (3), `stxr` (3), `paciasp`/`autiasp` (2), `svc` (2), `ldxp`/`stlxp`/`stxp` (各1)。
- `vec128_wide` 拒否 (`L5279`, 106関数) 内で頻出する `OP_NEON_INTRINSIC`: `IR_NEON_MOVI` (120), `IR_NEON_FP_ELEM` (84, 例: `fmul v0.2s, v1.2s, v0.s[0]`), `IR_NEON_LANE_UMOV` (62), `IR_NEON_UXTL` (55), `IR_NEON_UZP1` (20), `IR_NEON_DUP_GEN` (16)。

---

## 4. 代表例の処理経路・逆アセンブルトレース

1. **代表例A — プロローグ退避によるスタック引数誤拒否 (`L1563`, 単独404件)**: `idx=476` (`sub_10180ca94`, 13語, iOS)
   - `stp x22, x21, [sp, #-0x30]!; stp x20, x19, [sp, #0x10]; stp x29, x30, [sp, #0x20]; ... bl #0x10176be5c; ... b #0x10176be64`
   - 経路: `ir_ssa_call_abi.cpp:1118` がプロローグ退避 `stp` を `has_saved_stack_store == true` とみなして `unprototyped_stack_args_unknown = true` を設定 → `ir_c_backend.cpp:1563` で `unknown_arg_count++` → `IRV2_VALIDATE` 拒否。
2. **代表例B — 先行call後のレジスタ穴 (`L1595`, 単独407件)**: `idx=505` (`sub_101b93498`, 10語, iOS)
   - `bl #0x1026968a0; ldp x0, x2, [x19, #0x20]; ldp x29, x30, ...; b #0x10264f200`
   - 経路: 先行 `bl` で `x1` が `OP_CALL_CLOBBER` になり、後続 `ldp x0, x2` が `x0, x2` のみ設定したため、末尾呼び出し引数配列が `[x0, kNoVal, x2]` → `ir_c_backend.cpp:1595` が `?` を出力し拒否。
3. **代表例C — 未プロトタイプcallのHFA戻り値 (`L3466 + L711`, 単独35件)**: `idx=172` (`sub_10074a7ac`, 16語, iOS)
   - `blr x8; ldp s2, s3, [x19, #0x14]; fcmp s2, s0; fccmp s3, s1, #0, eq`
   - 経路: `s0, s1` が `OP_CALL_CLOBBER` のまま参照され `ir_c_backend.cpp:3466` + `L711` で拒否。
4. **代表例D — Clang失敗2件 (`idx=4627`, `idx=4889`)**:
   - `idx=4627` (`sub_1000f7de8`, 680語): `v460 = (uint32_t)(v457 - 7) < 2 ? (uint32_t)(uint64_t)v453 << 2 : v453;` → `error: incompatible pointer to integer conversion assigning to 'uint32_t' from 'void *' [-Wint-conversion]`（`#10014` の代入時ポインタ変換が三項演算子 `CEXPR_TERNARY` の片側枝に適用されていない）。

---

## 5. 改善可能件数の見込み（実測値と推定値の明確な区別）

| 改善グループ | 根本原因 | 単独発火（下限・実測） | 推定改善件数（他要因との組合せ含む） | 既存PRとの重複・関係 |
|---|---|---:|---:|---|
| **G1. プロローグ退避とoutgoingスタック引数の精密分離** | `ir_ssa_call_abi.cpp:1118` → `ir_c_backend.cpp:1563` | **404件**（実測） | **+400〜+700件**（G2と同時修正で最大+1,000件超） | **PR #10016** が一部（スタック退避印付け）を着手中（計-168件見込みの一部） |
| **G2. 未プロトタイプcall引数の保守的ギャップ判定の精緻化** | `ir_c_backend.cpp:1595`（`OP_CALL_CLOBBER` 穴） | **407件**（実測） | **+150〜+400件**（意味論的安全性を保てる範囲に限定必須） | **PR #10016** が部分的に重複；**安易な緩和は偽成功を招くため要注意** |
| **G3. 関数間/TILによるFP戻り値・複合戻り値ABI解決** | `ir_c_backend.cpp:3466`（非X0戻り値） | **35件**（実測） | **+80〜+250件**（G1/G2解消後の複合解消含む） | **PR #10016** が単一FP戻り値推論を追加中 |
| **G4. 64bit NEON (`v0.2s` 等) の `vec128_wide` 誤分類修正** | `ir_c_backend.cpp:5190, 5279` | **11件**（実測） | **+40〜+70件** | **PR #10016** の `keep_lo64` 緩和と重複（ただし `FINDINGS.md` S1 の無音 `void` 化を回避する厳格検証が必須） |
| **G5. `CEXPR_TERNARY` のポインタ↔整数キャスト補完** | `c_printer.cpp` / `ir_c_backend.cpp` (`#10014` 漏れ) | **2件**（実測） | **+2件**（実測確実） | **PR #10016** に類似キャスト追加あり；`#10014` 直後の残課題 |
| **G6. バイナリ統合時の `.rodata` `read_mem` 供給（ジャンプテーブル解決）** | `ir_c_backend.cpp:6229` | **5件**（実測） | **+50〜+156件**（実バイナリ `.rodata` 供給時のみ） | 単体関数コーパスでは `.rodata` 不在のため妥当なfail-closed |
| **G7. PR #10024（CFGループ構造化）** | `ir_structurer.cpp` | **0件**（実測） | **+0件**（36 MiB下で `IRV2_STRUCTURE` 失敗は0件） | G-RECOMPILE合格数ではなく `goto` 削減・可読性改善のPR |
| **変更不可（妥当なfail-closed）** | `FPCR`/`LL/SC`/`DMB`/`PAC`/`SVC` (25) + OLLVMデータ語 (3) | **28件**（実測） | **0件**（拒否を維持すべき） | 意味論的健全性のため緩和禁止 |

> [!WARNING]
> **実測値 vs 推定値の区別**: 上記「単独発火」欄の件数は21箇所の行レベル実測 instrumentation による**確定実測値**（そのガード1箇所だけを安全に解消した場合に確実に通過する下限）である。一方「推定改善件数」は複数ガード共起関数に対する**推定値**であり、特に G2（`L1595`）や G4（`L5279`）の緩和は、意味論的検証なしに行うと G-RECOMPILE 合格率だけを上げて「偽成功」を量産する危険がある。
