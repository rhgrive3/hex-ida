# HEX-IDA 独立検証済み修正レポート (`fix/semantic-audit-verified`)

- **対象ベースライン**: `origin/main` = `277b4631499e5b87c3d8e2a9e0a25563ef5b97c3`
- **修正ブランチ**: `origin/fix/semantic-audit-verified` (`78cba3b9634d818cd06c8853b44620bfc814fef7`)
- **日付**: 2026-12-10
- **方針**: 安全・低リスクな修正から5バッチに分割し、各バッチごとに「修正前FAIL確認 → 全12正規ネイティブテストスイート → 5,000関数コーパスの関数単位差分（個別悪化 0件）」を検証して積み上げ。`main`・既存PRブランチ（`#10016`, `#10024`, `#9993`）・train専用生成物（WASM/userscript）には一切非接触。

---

## 1. バッチ別コミットと 5,000関数コーパス個別差分結果

| Batch | Commit SHA | 修正対象 ID・内容 | 5,000関数コーパス個別差分 (vs `277b46314`) | ネイティブ 12スイート |
| :--- | :--- | :--- | :--- | :--- |
| **Baseline** | `277b46314` | 未修正ベースライン | `status==0`: **3,163/5,000**, `clang_ok`: **3,161/5,000** (`fail=2`: `idx=4627`, `4889`) | 12/12 PASS |
| **Batch 1** | `c71c290c4` | **HEX-AUD-001/002/003/006/007**: `c_printer.cpp` のFP非結合性括弧保持、NEON `FCVTZ` (`trunc`) / `SSHR` (符号拡張) / `TBX` (上位64bitゼロ化) / `FMAX` (sNaN quiet化) | `status==0`: ±0 (悪化 **0**) / `clang_ok`: ±0 (悪化 **0**) / `loss` 悪化 **0** / C変化 12関数（全件Clang OK） | 12/12 PASS |
| **Batch 2** | `3ab9baaeb` | **HEX-AUD-010/011/012/014/015**: `ir_expr_simplify.cpp` の32bit GP `OP_COPY`→`OP_ZEXT`保持・32bitスケール添字ラップ保護・符号付き剰余負除数正規化・Case E 2冪除算全幅一致、`ir_ssa_types.cpp` の具体64bit生成アーム幅下限保護 | `status==0`: ±0 (悪化 **0**) / `clang_ok`: ±0 (悪化 **0**) / `loss` 悪化 **0** / C変化 86関数（全件Clang OK） | 12/12 PASS |
| **Batch 3** | `8cf519732` | **HEX-AUD-004/005/008/009/010/013/014/016/017/024/026**: `ir_c_backend.cpp` のスカラーS↔Dビットキャスト・NEON `vec_u128_operand`・32bit符号付き命令のW上位ゼロ化・`OP_SELECT` 32bitマスク・21箇所の `res.arena_oom = true` 伝播、`ir_ssa.cpp` の `SQDMULH` 要素ブロードキャスト・`0.0f`/`v0` パススルーFP戻り値復元 | `status==0`: ±0 (悪化 **0**) / `clang_ok`: **+2 (`3,161 → 3,163`, fail=0, 100.00% PASS)** / 悪化 **0** / C変化 175関数（`4627`, `4889` 改善） | 12/12 PASS |
| **Batch 4a** | `5f0ef9443` | **HEX-AUD-025**: `ir_naming.cpp` のデフォルト `v1..vN` $O(V^2)\to O(V)$ 衝突検査高速化および `find_var_by_inst` / `find_call_by_inst` 二分探索化 | **Batch 3 と 3,163/3,163 全関数バイト完全一致 (`--require-byte-identical`, 変更 0件)**（実体化4,000ローカル関数: `760.16ms → 668.06ms`） | 12/12 PASS |
| **Batch 4b** | `78cba3b96` | **HEX-AUD-022**: `ir_c_backend.cpp` の SP 負オフセット `stack_frame + N + 0xFFFFFFFFFFFFFFxx` を `build_sp_const_expr` で正規化し C pointer-overflow UB を解消 | `status==0`: ±0 (悪化 **0**) / `clang_ok`: **3,163/3,163 (100.00% PASS)** / `loss` 悪化 **0** / 516実コーパス関数のUB式を正規化（全691変化関数Clang OK） | 12/12 PASS |

---

## 2. 最終独立検証エビデンス (`78cba3b96`)

1. **Unicorn 2.1.4 独立差分実行（元ARM64 vs 再コンパイル生成C）**:
   - 全 **32/32 ケース**（監査29バリアント + `AUD-016-C21`, `AUD-017-C22k`, `AUD-022-SP`）× `flags=0/512` × `-O0/-O2` = **128/128 実行 100% 一致 PASS**。
2. **Z3 SMT 網羅形式証明**:
   - `HEX-AUD-003` (`SSHR`): 全 `esize ∈ {8,16,32,64}` × 全 `1 <= imm < esize` = **116/116 UNSAT**。
   - `HEX-AUD-015` (Case E): 全 `w ∈ {32,64}` × 全 `1 <= k < w-1` = **92/92 UNSAT**（幅不一致の負対照は SAT 確認済み）。
3. **ASan + UBSan (`-fsanitize=address,undefined -fno-sanitize-recover=all`)**:
   - 全6修正C++ファイル＋主要5ネイティブテストスイート（`test_c_printer_native`, `test_ir_c_semantics_native`, `test_ir_c_backend_native` 373 checks, `test_ir_ssa_types_native` 50 checks, `test_ir_decompile_native` 407 checks）**5/5 PASS**。
4. **Clang pointer-overflow trap 検証 (`-fsanitize=pointer-overflow -fsanitize-trap=pointer-overflow`)**:
   - `aud022_sp_neg`: 修正前は `stack_frame + 32 + 0xFFFFFFFFFFFFFFE0` により `SIGILL (rc=132)` でトラップ、Batch 4b 修正後は `v1 = stack_frame;` 出力となり `rc=0` PASS。
5. **全12正規ネイティブテストスイート**:
   - `test_c_printer_native`, `test_ir_c_semantics_native`, `test_ir_c_backend_native` (373), `test_ir_call_args_native` (235), `test_ir_ssa_call_abi_native` (830), `test_ir_structurer_native`, `test_arm64_abi_classifier_native` (166), `test_ir_decompile_native` (407), `test_ir_type_env_native`, `test_ir_ssa_types_native` (50), `test_arm64_vec128_neon_movi_native`, `test_arm64_semantic_diff_exec_native` (31/31 emu-only) — **12/12 PASS**。
6. **修正前FAIL確認（全バッチ実施済み）**:
   - Batch 1: `aud001_fadd(1.0f, 1e20f, -1e20f) == 1.0f` FAIL
   - Batch 2: `aud010_dblnot(0x1234567800000005ULL, 1ULL) == 6ULL` FAIL
   - Batch 3: `aud016_c21`/`aud017_c22k` が `void` 化＋`test_backend_oom_never_misclassified_as_structure` で `err == HEX_ERR_OOM` FAIL（`IRV2_STRUCTURE` 誤分類を再現）
   - Batch 4b: `clang -fsanitize=pointer-overflow -fsanitize-trap=pointer-overflow` で `SIGILL (rc=132)` 再現

---

## 3. 変更ファイル一覧（計8ファイル・生成物混入なし）

- `cpp/src/decompiler/ir/c_printer.cpp` (+27/-10 相当)
- `cpp/src/decompiler/ir/ir_expr_simplify.cpp`
- `cpp/src/decompiler/ir/ir_ssa_types.cpp`
- `cpp/src/decompiler/ir/ir_c_backend.cpp`
- `cpp/src/decompiler/ir/ir_ssa.cpp`
- `cpp/src/decompiler/ir/ir_naming.cpp`
- `cpp/tests/test_ir_c_semantics_native.cpp`（Batch 1〜4b の実行時回帰テスト追加）
- `cpp/tests/test_ir_decompile_native.cpp`（48点アリーナOOM分類掃引テスト追加）

合計: `8 files changed, 758 insertions(+), 136 deletions(-)`。`trail check` 競合なし。

---

## 4. 個別悪化・既存契約との競合を避けるため意図的に見送った設計課題

1. **既知 `S2` (`f_loop_phi_2` の未型付け `OP_PARAM` PHI狭小化)**:
   - Batch 2 の正規テスト検証で `cpp/tests/test_ir_ssa_types_native.cpp:540`（`test_phi_join_and_bidirectional_propagation` Case A: `int32 + UNKNOWN OP_PARAM -> PHI int32`）の既存単体契約と直接衝突することを確認。
   - 既存テストを弱めず、`OP_ADD`/`OP_MEM_LOAD` 等の具体的な64bit生成アームのみ幅下限保護する実装（`HEX-AUD-012` 完全修正＋既存50/50 PASS維持）とした。`S2` 解消には当該ユニットテスト契約の明示的見直しが必要。
2. **アーキテクチャ変更を伴う Recompile/ABI 課題 (`HEX-AUD-018/019/020/021`)**:
   - 多レジスタ戻り値 (`x0:x1`, HFA `v0..v3`)、非ABI引数 (`in_sp`/`in_x8`/`swift_self`)、動的VLA、`x0` ループ併用FP戻り値、ヒープ strict-aliasing (`memcpy`化) は、単純な fail-closed では既存5,000関数コーパスの `status==0` 件数が低下し、かつ進行中PR（`#10016`/`#10024`）と干渉するため、別設計PRとして切り離した。
