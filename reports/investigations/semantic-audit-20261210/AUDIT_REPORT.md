# HEX-IDA 独立意味論的正確性・潜在バグ徹底監査レポート

- **監査対象リポジトリ**: `rhgrive3/hex-ida`
- **対象コミットSHA**: `277b4631499e5b87c3d8e2a9e0a25563ef5b97c3`（最新 `origin/main`、`#10014` マージ時点；監査完了時点でも `origin/main` 同一SHAであることを GitHub API で再確認済み）
- **隔離作業環境**: detached worktree `/tmp/hex-ida-audit` および独立パッチ検証環境 `/tmp/hex-ida-audit-patchtest`（`/mnt/workspace/hex-ida`・既存PRブランチ・`main` は一切未変更・未push）
- **検証基盤**:
  - ネイティブ製品エンジン (`hex_engine_decompile_arm64` / `decompile_arm64_ir_v2`)、`flags=512` (`HEX_EMIT_FLAG_RECOMPILE_C`) および `flags=0` (Display) の両モード
  - `clang-18` (`--target=aarch64-linux-gnu -O0/-O1/-O2 -ffreestanding`) + `ld.lld-18` + `llvm-objdump-18`
  - **Unicorn 2.1.4** ARM64 差分実行オラクル（全GP `x0..x30`・SIMD `q0..q31`・NZCV・FPSR・SP・ヒープアリーナ・外部呼び出しスタブ記録・Poison A/B マスキング）
  - **Z3 SMT ソルバ**（ビットベクトル等価証明・反例探索）
  - **Node v22** + `wasm/hex_engine.wasm`（Native vs WASM 整合性検証）
- **関連別紙レポート**:
  - G-RECOMPILE 5,000関数失敗分類: [GRECOMPILE_FAILURE_CLASSIFICATION.md](./GRECOMPILE_FAILURE_CLASSIFICATION.md)
  - 既存テスト検出能力監査・Mutation Testing: [TEST_DETECTION_MUTATION_AUDIT.md](./TEST_DETECTION_MUTATION_AUDIT.md)
  - 検証済みパッチ群＆再現スクリプト一式: [deliverables/patches/hex-ida-audit-all-verified-fixes.patch](./patches/hex-ida-audit-all-verified-fixes.patch)

---

## 1. エグゼクティブサマリー

本監査では、既存レビュー・既存テスト（G-RECOMPILE含む）をすべて通過しているにもかかわらず、元のARM64命令列と再コンパイル後Cコードの意味論が乖離する**「偽成功 (`status == 0`, `loss == 0`, `clang -fsyntax-only` PASS, Unicorn差分不一致)」**を中心に全7領域（A〜G）を徹底調査し、**計26件の確定バグ**（うち **21件が無音偽成功 (`loss == 0`)**、**2件がUB依存無音偽成功 (`O2ub` で顕在化)**、**3件が安定性・性能・Native/WASM不整合**）を最小再現ケースと実測値付きで確定した。未確認仮説（3件）は確定バグと厳密に分離して記載している。

### 進行中PRおよび既知問題との重複確認（ゼロ重複）

| 対象 | 最新状態 (`2026-12-10`) | 本監査での扱い |
|---|---|---|
| **PR #10024** (`research/scoped-cfg-structuring`) | Open (Ready) — CFGループ構造化・支配木・`&&`/`||` 短絡畳み込み・`TERM_TRAP` | 差分照合済み。本監査の全26件は重複なし。 |
| **PR #10016** (`fix/grecompile-unsupported-rejections-v2`) | Open (Ready) — Darwin 16B NGRN整列、call側FP戻り値推論、NEON `keep_lo64`、outgoingスタック引数 | 差分照合済み。Darwin 16B整列バグ (`arm64_abi_classifier.cpp:1372`) は重複回避のため除外。全26件は別根本原因。 |
| **PR #9993** (`rescue/9966-abi-scalar-36583e86d`) | Open (Draft, Has conflicts) — `arm64_abi_classifier` 複合/HFA/HVA、demangler/TIL上限 | 差分照合済み。本監査の `HEX-AUD-019` (`TERM_RET` 単一値制限) 等は `ir_ssa.cpp` / `ir_decompile.cpp` 側の別問題。 |
| **既知 `FINDINGS.md` (`S1`–`S6`, `L1`–`L3`)** | **`S1`–`S6` の全9フィクスチャが `277b46314` でも依然未修正 (STILL_BUGGY)** であることを実測確認 | 既知事項として別枠記録。`HEX-AUD-012` のみ `S2` のより一般的な非ループ根本原因として関連明記の上、修正パッチで `S2` も同時解消を実証。 |

### ローカル検証済み修正候補パッチの実測結果

26件のうち、直ちに安全適用可能な **17件の確定バグ (`HEX-AUD-001`〜`017`、＋既知 `S2` および `#10014` 由来Clang失敗2件)** に対し、5ファイル（`c_printer.cpp`, `ir_ssa.cpp`, `ir_expr_simplify.cpp`, `ir_c_backend.cpp`, `ir_ssa_types.cpp`）の外科的修正パッチを作成・検証した結果：

| 検証項目 | ベースライン (`277b46314`) | パッチ適用後（隔離ビルド） | 結果 |
|---|---:|---:|---|
| 領域A/B/F 確定バグ再現テスト (`HEX-AUD-001`〜`015`, 29変種 × `flags=0/512` × `-O0/-O2`) | **29 / 29 乖離 (FAIL)** | **0 / 29 乖離 (29/29 EXACT MATCH)** | **100% 解消** |
| 領域C/D `float 0.0f` / `OP_PARAM(v0)` / `S2` (`C21`, `C21d`, `C22k`, `C22h`, `S2`) | **5 / 5 乖離 (FAIL)** | **5 / 5 EXACT MATCH** | **100% 解消** |
| 既存ネイティブC++テストスイート（全10スイート） | 10 / 10 PASS | **10 / 10 PASS** (`373/373`, `235/235`, `830/830`, `166/166`, `342/342`, `diff_exec 31/31`) | **リグレッション 0件** |
| Z3 SMT 形式等価証明 (`HEX-AUD-003` `SSHR`, `HEX-AUD-015` Case E) | 反例 SAT | **全ドメイン UNSAT (証明完了)** | **形式証明済み** |
| 5,000関数 G-RECOMPILE コーパス (`status == 0`) | 3,163 / 5,000 (63.26%) | **3,163 / 5,000 (63.26%, Δ = 0)** | **カバレッジ低下 0件** |
| 5,000関数 G-RECOMPILE **Clang-18 構文合格** | 3,161 / 5,000 (63.22%, fail=2) | **3,163 / 5,000 (63.26%, Δ = +2, fail = 0)** | **Clang失敗 2→0件へ改善** |

---

## 2. 確定バグ一覧（全26件）

| ID | 重要度 | 領域 | 状態 | パッチ検証 | 概要 | 主なファイル・行番号 |
|---|---|---|---|---|---|---|
| **HEX-AUD-001** | High | B / F | 確定（無音偽成功） | **検証済PASS** | 浮動小数点 `+`/`*` を結合的と誤認し右辺括弧を削除 | [c_printer.cpp:707-725](../../../cpp/src/decompiler/ir/c_printer.cpp#L707-L725) |
| **HEX-AUD-002** | **Critical** | B | 確定（無音偽成功） | **検証済PASS** | NEON `FCVTZS`/`FCVTZU` が `mode=3` (floor) を渡し負の端数が誤丸め | [c_printer.cpp:1132-1149](../../../cpp/src/decompiler/ir/c_printer.cpp#L1132-L1149) |
| **HEX-AUD-003** | **Critical** | B | 確定（無音偽成功） | **検証済PASS+Z3** | NEON `SSHR` 即値が負の8/16/32bitレーンを論理右シフト化 | [c_printer.cpp:972-975](../../../cpp/src/decompiler/ir/c_printer.cpp#L972-L975) |
| **HEX-AUD-004** | **Critical** | B | 確定（無音偽成功） | **検証済PASS** | スカラー S/D レジスタ重複でビット再解釈ではなく数値型変換を出力 | [ir_c_backend.cpp:2237-2243](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2237-L2243) |
| **HEX-AUD-005** | **Critical** | B / F | 確定（無音偽成功） | **検証済PASS** | NEON FP / スカラー `FMLA D,D,V.D[i]` / `ST1` が `float`/`double` を `(unsigned __int128)` 数値変換 | [ir_c_backend.cpp:3006-3114](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3006-L3114) |
| **HEX-AUD-006** | Med-High | B | 確定（無音偽成功） | **検証済PASS** | 64bit NEON `TBX Vd.8B` がQレジスタ上位64bitをゼロクリアしない | [c_printer.cpp:1238-1249](../../../cpp/src/decompiler/ir/c_printer.cpp#L1238-L1249) |
| **HEX-AUD-007** | Low-Med | B | 確定（無音偽成功） | **検証済PASS** | NEON `FMAX`/`FMIN` ヘルパが signaling NaN を quiet 化しない | [c_printer.cpp:1055-1076](../../../cpp/src/decompiler/ir/c_printer.cpp#L1055-L1076) |
| **HEX-AUD-008** | **Critical** | A | 確定（無音偽成功） | **検証済PASS** | 32bit符号付きW書込 (`SXTB`/`FCVTZS W`/符号付き`%`) が64bit消費者へ符号拡張される | [ir_c_backend.cpp:2464-2468](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2464-L2468) |
| **HEX-AUD-009** | **Critical** | A | 確定（無音偽成功） | **検証済PASS** | 32bit `OP_SELECT` (`CSEL W`) が64bitオペランドの上位32bitを漏洩 | [ir_c_backend.cpp:2666-2671](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2666-L2671) |
| **HEX-AUD-010** | **Critical** | A | 確定（無音偽成功） | **検証済PASS** | `ir_expr_simplify` が幅32 `OP_COPY(64bit)` を生成しWレジスタ上位32bitクリアを消失 | [ir_expr_simplify.cpp:103-114](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L103-L114) |
| **HEX-AUD-011** | **Critical** | A / F | 確定（無音偽成功） | **検証済PASS** | `extract_scaled_term` が32bit `LSL W`/`MUL W` の折返しを無視し `a1[a2]` でOOBクラッシュ | [ir_expr_simplify.cpp:727-770](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L727-L770) |
| **HEX-AUD-012** | **Critical** | A / C | 確定（無音偽成功） | **検証済PASS** | `propagate_phi` が非ループ含む64bit PHIと64bit入力命令を32bitへ狭小化（S2の一般根本原因） | [ir_ssa_types.cpp:659-720](../../../cpp/src/decompiler/ir/ir_ssa_types.cpp#L659-L720) |
| **HEX-AUD-013** | **Critical** | B | 確定（無音偽成功） | **検証済PASS** | NEON `SQDMULH Vd.T, Vn.T, Vm.Ts[idx]` が `IR_NEON_DUP_SCALAR` でレーン `1..N-1` を全ゼロ化 | [ir_ssa.cpp:4762-4779](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L4762-L4779) |
| **HEX-AUD-014** | **Critical** | A / F | 確定（無音偽成功） | **検証済PASS** | 32bit符号付き剰余 (`SDIV`+`MSUB`) の負定数除数 `-3` を正の `4294967293` として出力 | [ir_expr_simplify.cpp:1158-1176](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L1158-L1176) |
| **HEX-AUD-015** | **Critical** | A | 確定（無音偽成功） | **検証済PASS+Z3** | `match_magic_div_mod` Case E（2冪符号付き除算）が `ADD`/`LSR`/`SELECT`/`CMP` の幅検査欠落 | [ir_expr_simplify.cpp:1486-1545](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L1486-L1545) |
| **HEX-AUD-016** | **Critical** | C / D | 確定（無音偽成功） | **検証済PASS** | `0.0f` (`movi d0, #0`) を返す/初期化する標準C `float` 関数が丸ごと `void` 化 | [ir_ssa.cpp:4823-4834](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L4823-L4834), [L5666](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5666) |
| **HEX-AUD-017** | **Critical** | C / D | 確定（無音偽成功） | **検証済PASS** | 入力 `v0` (`OP_PARAM`) をいずれかの経路でそのまま返す `float`/`double` 関数が丸ごと `void` 化 | [ir_ssa.cpp:5638-5674](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5638-L5674) |
| **HEX-AUD-018** | High | C / D | 確定（無音偽成功） | 設計案提示 | `x0` ループカウンタ併用のFPループヘッダPHI戻り値が `non_flag_used` で拒否され `int64_t` 化 | [ir_ssa.cpp:5628-5633](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5628-L5633) |
| **HEX-AUD-019** | **Critical** | D | 確定（無音偽成功） | 設計案提示 | 多レジスタ戻り値 (`__uint128_t`, 9-16B構造体 `x0:x1`, 2-4要素HFA `v0..v3`) の副戻り値レジスタをDCE削除 | [ir_ssa.cpp:5260-5301](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5260-L5301), [ir_decompile.cpp:882-914](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L882-L914) |
| **HEX-AUD-020** | **Critical** | D | 確定（無音偽成功） | 設計案提示 | 非ABI合成引数 (`in_sp`, `in_x8`, `swift_self`, `in_x19`) を通常のC位置引数として出力し即セグフォ | [ir_c_backend.cpp:6955-7026](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6955-L7026), [ir_c_validate.cpp:44-63](../../../cpp/src/decompiler/ir/ir_c_validate.cpp#L44-L63) |
| **HEX-AUD-021** | **Critical** | E | 確定（無音偽成功） | 設計案提示 | 動的 `alloca`/VLA で `stack_frame[16]` のみ確保しSP未満領域へ最大288B範囲外書込 | [ir_c_backend.cpp:4873-4895](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L4873-L4895) |
| **HEX-AUD-022** | High | E / F | 確定（UB依存偽成功） | 設計案提示 | 部分重複スタック/ヒープ書込の strict-aliasing UB および `stack_frame + 16 + 0xFFFFFFFFFFFFFFF0` ポインタ算術UBにより `-O2` で書込消失 | [ir_c_backend.cpp:638-675](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L638-L675), [L6201-6226](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6201-L6226) |
| **HEX-AUD-023** | High | A / D | 確定（無音偽成功） | 設計案提示 | `uint64_t` 関数が `ror w0, w0, w1; ret` 等でゼロ拡張返却する際 `uint32_t` 戻り値＋64bit式を出力し `-O2` で上位32bitゴミ残存 | [ir_c_backend.cpp:2395-2425](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2395-L2425), [ir_ssa_types.cpp](../../../cpp/src/decompiler/ir/ir_ssa_types.cpp) |
| **HEX-AUD-024** | High | G | 確定（安定性/WASM不整合） | 設計案提示 | `ir_c_backend.cpp` 内20箇所以上の `res.arena_oom = true` 設定漏れにより OOM が `status=4` 誤分類・リトライ回避；WASM初期化順依存で実コーパス `idx=4990`/`4854` がWASMのみ失敗 | [ir_c_backend.cpp:3799](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3799), [engine_runtime.cpp:176-190](../../../cpp/src/engine_runtime.cpp#L176-L190) |
| **HEX-AUD-025** | Medium | G | 確定（性能劣化 $O(V^2)$） | 設計案提示 | `assign_ir_names()` の線形衝突検査が8,000語関数で1.28億回比較し大規模関数CPU時間の **99.5%** を占有；2命令関数でも341 KBスクラッチ確保 | [ir_naming.cpp:530-574](../../../cpp/src/decompiler/ir/ir_naming.cpp#L530-L574), [ir_decompile.cpp:764](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L764) |
| **HEX-AUD-026** | Medium | F | 確定（Clang失敗2件） | **検証済PASS** (`HEX-AUD-009`で解消) | `#10014` 導入後、5,000コーパスで唯一残るClang失敗2件 (`idx=4627`, `idx=4889`): `CEXPR_TERNARY` 片側枝の `void*`→`uint32_t` キャスト漏れ | [ir_c_backend.cpp:2666-2671](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2666-L2671) |

---

## 3. 各確定バグの詳細（再現コード・実測値・修正パッチ・影響評価）

すべての確定バグについて、対象コミットSHAは **`277b4631499e5b87c3d8e2a9e0a25563ef5b97c3`**、最新 `main` 成立確認済み、既存オープンPR（`#10016`, `#10024`, `#9993`）との重複なしを確認済みである。

---

### HEX-AUD-001 — 浮動小数点 `+`/`*` の誤った結合法則適用による括弧削除
- **重要度**: High | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [c_printer.cpp:707-725](../../../cpp/src/decompiler/ir/c_printer.cpp#L707-L725), [c_printer.cpp:2577-2580](../../../cpp/src/decompiler/ir/c_printer.cpp#L2577-L2580)
- **根本原因**: `is_associative_same_binary_op` が `CBIN_ADD`/`CBIN_MUL` に対し型を確認せず無条件で `true` を返すため、右結合AST `fa1 + (fa2 + fa3)` が左結合 `fa1 + fa2 + fa3` として出力される。IEEE-754 (C11 §5.1.2.3p15) では浮動小数点加算・乗算は非結合的であり、桁落ち・オーバーフロー結果が変化する。
- **最小再現コード**:
  - `fadd s1, s1, s2; fadd s0, s0, s1; ret` (`0x1e222821, 0x1e212800, 0xd65f03c0`)
  - 出力C: `float f(float fa1, float fa2, float fa3) { return fa1 + fa2 + fa3; }`
  - `fmul` 変種: `0x1e220821, 0x1e210800, 0xd65f03c0` → `return fa1 * fa2 * fa3;`
- **期待値と実測値 (Unicorn, `-O0` & `-O2`)**:
  - `FADD (1.0f, 1e20f, -1e20f)`: 期待値 `0x3f800000` (`1.0f`) vs 実測値 **`0x00000000` (`0.0f`)**
  - `FMUL (1e-30f, 1e30f, 1e30f)`: 期待値 `0x7f800000` (`+inf`) vs 実測値 **`0x7149f2ca` (`1e30f`)**
- **既存テストで発見できなかった理由**: テストが厳密表現可能な小整数浮動小数点値しか使わず、極端な桁差・オーバーフロー境界を未検証だったため。
- **修正方針・パッチ・回帰テスト**: `is_associative_same_binary_op` で `parent->type.kind == CTYPE_FLOAT || child->type.kind == CTYPE_FLOAT` なら `false` を返す。適用済みパッチ: [fix_c_printer.patch](./patches/fix_c_printer.patch)（両変種 `0x3f800000` / `0x7f800000` 一致確認済み）。
- **性能・互換性影響**: 浮動小数点右子式のみ括弧を保持。性能・既存テスト影響ゼロ。

---

### HEX-AUD-002 — NEON `FCVTZS`/`FCVTZU` が floor (`mode=3`) を誤指定
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [c_printer.cpp:1132-1133](../../../cpp/src/decompiler/ir/c_printer.cpp#L1132-L1133), [c_printer.cpp:1148-1149](../../../cpp/src/decompiler/ir/c_printer.cpp#L1148-L1149)
- **根本原因**: `__hex_neon_fp_unop` の `op == 5u/6u` (`FCVTZS`/`FCVTZU`) が `__hex_a64_fp_to_int(..., 3u)` を呼んでいるが、`__hex_a64_fp_to_int` の引数契約 (`c_printer.cpp:1482-1484`) では `mode=0` がゼロ方向丸め (trunc/Z)、`mode=3` は `-∞` 方向丸め (floor/M) である。ARM64のエンコード値 `rmode=3` を誤ってそのまま渡している。
- **最小再現コード**:
  - `fcvtzs v0.4s, v0.4s; umov w0, v0.s[0]; ret` (`0x4ea1b800, 0x0e043c00, 0xd65f03c0`)
  - `fcvtzs v0.2d, v0.2d; umov x0, v0.d[0]; ret` (`0x4ee1b800, 0x4e083c00, 0xd65f03c0`)
- **期待値と実測値 (Unicorn, `-O0` & `-O2`)**:
  - 入力 `v0.s[0] = -1.5f`: 期待値 `0xffffffff` (`-1`) vs 実測値 **`0xfffffffe` (`-2`)**
  - 入力 `v0.d[0] = -1.5`: 期待値 `0xffffffffffffffff` (`-1`) vs 実測値 **`0xfffffffffffffffe` (`-2`)**
- **既存テストで発見できなかった理由**: 正数や負の整数では `floor == trunc` となるため、負の非整数値レーンが未テストだった。
- **修正方針・パッチ**: 4箇所の `mode` 引数を `3u` → `0u` に変更（[fix_c_printer.patch](./patches/fix_c_printer.patch) で検証済み）。

---

### HEX-AUD-003 — NEON `SSHR` 即値が負の8/16/32bitレーンを論理シフト化
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）＋ **Z3形式証明済み**
- **対象ファイル・行番号**: [c_printer.cpp:972-975](../../../cpp/src/decompiler/ir/c_printer.cpp#L972-L975)
- **根本原因**: `__hex_a64_neon_un` (`op == 9u`) が `r = (sa < 0) ? ((~((~ua) >> imm)) & mask) : (ua >> imm);` を計算する。`ua` は `uint64_t` へゼロ拡張されているため、`~ua` の上位ビット `esize..63` がすべて `1` となり、右シフトでレーン上位 `imm` ビットに `1` が流入し、外側の `~` で **`0` に反転**する。結果、`esize ∈ {8, 16, 32}` かつ `1 <= imm < esize` のすべての負レーンが論理右シフトになる。
- **最小再現コード**:
  - `sshr v0.16b, v0.16b, #1; umov w0, v0.b[0]; ret` (`0x4f0f0400, 0x0e013c00, 0xd65f03c0`)
  - `sshr v0.4s, v0.4s, #4; umov w0, v0.s[0]; ret` (`0x4f3c0400, 0x0e043c00, 0xd65f03c0`)
- **期待値と実測値 (Unicorn, `-O0` & `-O2`)**:
  - `16B #1`, `v0.b[0] = 0x80 (-128)`: 期待値 `0xc0 (-64)` vs 実測値 **`0x40 (+64)`**
  - `4S #4`, `v0.s[0] = 0x80000000`: 期待値 `0xf8000000` vs 実測値 **`0x08000000`**
- **既存テストで発見できなかった理由**: `esize == 64` のみ上位ビットが存在せず偶然成立し、正数レーンは別枝を通るため。
- **修正方針・Z3証明・パッチ**: `(ua >> imm) | (mask & ~(mask >> imm))` へ置換。Z3 にて全 `esize ∈ {8,16,32,64}` × 全 `1 <= imm < esize` に対し **UNSAT（全入力等価）を形式証明済み**。[fix_c_printer.patch](./patches/fix_c_printer.patch) で検証済み。

---

### HEX-AUD-004 — スカラー S/D レジスタ重複でビット再解釈でなく数値型変換を出力
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_c_backend.cpp:2237-2243](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2237-L2243), [L6212-6216](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6212-L6216), [L6659-6661](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6659-L6661)
- **根本原因**: AArch64 では `Sn` 書込は `Qn[127:32]` をゼロクリアし、`Dn` 書込後の `Sn` 読込は下位32bit生ビットを取る。しかし `fp_scalar_operand`・`OP_MEM_STORE`・PHIコピーは `float` と `double` の幅不一致時にそのまま代入/演算するため、Cの数値変換 `(double)f` / `(float)d` が発生する。
- **最小再現コード**:
  - `S0→D0`: `fadd s0, s0, s1; fadd d0, d0, d2; ret` (`0x1e212800, 0x1e622800, 0xd65f03c0`) → `return fa1 + fa2 + fa3;`
  - `D0→S0`: `fadd d0, d0, d1; fadd s0, s0, s2; ret` (`0x1e612800, 0x1e222800, 0xd65f03c0`)
  - `S0→STR D0`: `fadd s0, s0, s1; str d0, [x0]; ldr x0, [x0]; ret` (`0x1e212800, 0xfd000000, 0xf9400000, 0xd65f03c0`)
- **期待値と実測値 (Unicorn)**:
  - `S0→D0 (1.0f, 2.0f, 1.0)`: 期待値 `0x3ff0000000000000` (`1.0`) vs 実測値 **`0x4010000000000000` (`4.0`)**
  - `D0→S0 (1.5, 0.25, 1.0f)`: 期待値 `0x3f800000` (`1.0f`) vs 実測値 **`0x40300000` (`2.75f`)**
  - `S0→STR D0 (1.0f, 2.0f)`: 期待値 `0x0000000040400000` vs 実測値 **`0x4008000000000000`**
- **既存テストで発見できなかった理由**: `FMOV X0, D0` の専用分岐 (`L2584-2596`) のみテストされ、ALU・STORE・PHI消費経路が未検証だった。
- **修正方針・パッチ**: `bridge_scalar_fp_bits` を導入し、幅不一致のスカラーFPを `bit_cast(u(sb)) → cast(u(dst)) → bit_cast(f(dst))` で橋渡し（[fix_ir_c_backend.patch](./patches/fix_ir_c_backend.patch) で検証済み）。

---

### HEX-AUD-005 — NEON FP / スカラー `FMLA D,D,V.D[i]` / `ST1` が `float`/`double` を `(unsigned __int128)` 数値変換
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_c_backend.cpp:3006-3009](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3006-L3009), [L3076](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3076), [L3083](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3083), [L3102](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3102), [L3111-3114](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3111-L3114)
- **根本原因**: NEON整数系は `vec_u128_operand`（ビットキャスト）を使う一方、NEON FP・FP-by-element（純スカラー `FMUL`/`FMLA`/`FMLS Dd, Dn, Vm.D[idx]` 含む）・構造体LD/ST・Tail系は独自 `required_cast(u128, build_val_expr(id))` を使っており、スカラー `float`/`double` に対し数値切り捨て変換 `(unsigned __int128)x`（＋`__fixunsdfti` 呼出）を生成してしまう。
- **最小再現コード**:
  - 純スカラー `FMLA`: `fadd d0, d0, d1; fmla d0, d0, v2.d[1]; ret` (`0x1e612800, 0x5fc21800, 0xd65f03c0`)
  - 出力C: `v2 = __hex_neon_fp_elem(1, 64, 1, 1, (unsigned __int128)v1, (unsigned __int128)fa3, (unsigned __int128)v1);`
  - `ST1`: `fadd d0, d0, d1; st1 {v0.d}[0], [x0]; ldr x0, [x0]; ret` (`0x1e612800, 0x0d008400, 0xf9400000, 0xd65f03c0`)
- **期待値と実測値 (Unicorn, IEEE `__fixunsdfti` リンク)**:
  - `FMLA (1.5, 2.25, [1.0, 2.0])`: 期待値 `0x4026800000000000` (`11.25`) vs 実測値 **`0x0000000000000009`**
  - `ST1 (1.5, 2.25)`: 期待値 `0x400e000000000000` (`3.75` bits) vs 実測値 **`0x3`**
- **修正方針・パッチ**: 5箇所すべてを `vec_u128_operand` へ置換（[fix_ir_c_backend.patch](./patches/fix_ir_c_backend.patch) で検証済み）。

---

### HEX-AUD-006 — 64bit NEON `TBX Vd.8B` が Qレジスタ上位64bitをゼロクリアしない
- **重要度**: Medium-High | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [c_printer.cpp:1238-1249](../../../cpp/src/decompiler/ir/c_printer.cpp#L1238-L1249), [ir_c_backend.cpp:2992-3000](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2992-L3000)
- **根本原因**: `__hex_a64_neon_tbl_step` が `out = acc;` から下位8バイトのみ更新し、`w == 64` 時に上位64bitをマスクせず返す。AArch64の `TBX Vd.8B` は上位64bitを必ず0にする。
- **最小再現コード**: `tbx v0.8b, {v1.16b}, v2.8b; umov x0, v0.d[1]; ret` (`0x0e021020, 0x4e183c00, 0xd65f03c0`)
- **期待値と実測値**: `v0 = 0xDEADBEEFCAFEBABE_1122334455667788` に対し、期待値 **`0x0`** vs 実測値 **`0xdeadbeefcafebabe`**。
- **修正方針・パッチ**: `return (w == 64u) ? (out & (unsigned __int128)0xFFFFFFFFFFFFFFFFULL) : out;`（[fix_c_printer.patch](./patches/fix_c_printer.patch) で検証済み）。

---

### HEX-AUD-007 — NEON `FMAX`/`FMIN` ヘルパが signaling NaN を quiet 化しない
- **重要度**: Low-Medium | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [c_printer.cpp:1055-1056](../../../cpp/src/decompiler/ir/c_printer.cpp#L1055-L1056), [L1075-1076](../../../cpp/src/decompiler/ir/c_printer.cpp#L1075-L1076)
- **根本原因**: `if (fa != fa) ur = ua;` が生ビットをそのまま返し、ARM64 `ProcessNaNs` による sNaN → qNaN 変換（quiet bit設定）を行わない。
- **最小再現コード**: `fmax v0.4s, v0.4s, v1.4s; umov w0, v0.s[0]; ret` (`0x4e21f400, 0x0e043c00, 0xd65f03c0`)
- **期待値と実測値**: `v0.s[0] = 0x7f800001` (sNaN), `v1.s[0] = 1.0f`: 期待値 **`0x7fc00001`** vs 実測値 **`0x7f800001`**。
- **修正方針・パッチ**: `if (fa != fa || fb != fb) { fr = fa + fb; __builtin_memcpy(&ur, &fr, 4/8); }`（[fix_c_printer.patch](./patches/fix_c_printer.patch) で検証済み）。

---

### HEX-AUD-008 — 32bit符号付きWレジスタ書込結果が64bit消費者で符号拡張される
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_c_backend.cpp:2464-2468](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2464-L2468) (`OP_SEXT`), [L2545-2548](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2545-L2548) (`OP_FP_FCVTZS`), [L2289-2300](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2289-L2300)（復元32bit符号付き `%`）
- **根本原因**: AArch64では `sxtb w0, w0` / `fcvtzs w0, s0` 等の32bit W書込は必ず `x0[63:32] = 0`（ゼロ拡張）となる。ところがこれら生成側はC型 `int32_t` を返すため、後続64bit命令 (`CMP X`, `LSR X`, `TBZ`, `CSEL`, `RET`) が `(uint64_t)(int32_t_expr)` と直接キャストした際にビット31がビット32..63へ符号拡張される。
- **最小再現コード**:
  - `sxtb w0, w0; cmp x0, x1; cset x0, eq; ret` (`0x13001c00, 0xeb01001f, 0x9a9f17e0, 0xd65f03c0`) → `return (uint64_t)(int32_t)a1 != a2 ? 0 : 1;`
  - `sxtb w0, w0; lsr x0, x0, #1; ret` (`0x13001c00, 0xd341fc00, 0xd65f03c0`) → `return (uint64_t)(int32_t)a1 >> 1;`
  - `fcvtzs w0, s0; cmp x0, x1; cset x0, eq; ret` (`0x1e380000, 0xeb01001f, 0x9a9f17e0, 0xd65f03c0`)
- **期待値と実測値 (Unicorn)**:
  - `SXTB W→LSR X` (`x0=0x80`): 期待値 **`0x7fffffc0`** vs 実測値 **`0x7fffffffffffffc0`**
  - `SXTB W→CMP X` (`x0=0x80, x1=0xFFFFFF80`): 期待値 **`0x1`** vs 実測値 **`0x0`**
  - `FCVTZS W→CMP X` (`s0=-5.0f, x1=0xFFFFFFFB`): 期待値 **`0x1`** vs 実測値 **`0x0`**
- **修正方針・パッチ**: 32bit W書込の `OP_SEXT`・`OP_FP_FCVTZS`・符号付き `%` の戻りAST型を `CType::u(32u)` に統一（[fix_ir_c_backend.patch](./patches/fix_ir_c_backend.patch) で全4変種検証済み）。

---

### HEX-AUD-009 — 32bit `OP_SELECT` (`CSEL`/`CSINC`/`CSINV`/`CSNEG Wd`) の上位32bit漏洩
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_c_backend.cpp:2666-2671](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2666-L2671)
- **根本原因**: 32bit GP `OP_SELECT` が `t_expr`/`f_expr` を `gp_word_operand(..., 32u)` で丸めず64bit引数 `a2`/`a3` を直接三項演算子に入れるため、上位32bitが維持されたまま後続64bit比較へ渡る。
- **最小再現コード**: `cmp w0, #0; csel w0, w1, w2, eq; cmp x0, x3; cset x0, eq; ret` (`0x7100001f, 0x1a820020, 0xeb03001f, 0x9a9f17e0, 0xd65f03c0`)
- **期待値と実測値**: `x0=0, x1=0x1122334455667788, x2=0, x3=0x55667788`: 期待値 **`0x1`** vs 実測値 **`0x0`**。
- **修正方針・パッチ**: 32bit GP `OP_SELECT` の両枝を `gp_word_operand(..., 32u)` でラップし結果型を `CType::u(32u)` とする（[fix_ir_c_backend.patch](./patches/fix_ir_c_backend.patch) で検証済み；さらに副作用として `HEX-AUD-026` の5,000コーパス唯一残存Clangエラー2件も同時解消）。

---

### HEX-AUD-010 — `ir_expr_simplify` の幅32 `OP_COPY` 生成によるW書込ゼロ拡張消失
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_expr_simplify.cpp:103-114](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L103-L114), [L1616-1620](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L1616-L1620), [L1731-1799](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L1731-L1799), [L1869-1875](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L1869-L1875), [ir_c_backend.cpp:123-134](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L123-L134)
- **根本原因**: SSAの `COPY→ZEXT` 変換 (`ir_ssa.cpp:5955`) の**後段**で動く `simplify_ir_expressions` が、二重NOT・MBA簡約・代数恒等式・定数畳込 `SELECT` で「幅32の `OP_COPY(64bit値)`」を新規生成し、`resolve_copy`/`follow_copies` が幅を見ずに透過するため、上位32bitクリアが消滅する。
- **最小再現コード**:
  - 二重NOT: `mvn w0, w0; mvn w0, w0; add x0, x0, x1; ret` (`0x2a2003e0, 0x2a2003e0, 0x8b010000, 0xd65f03c0`) → `return a1 + a2;`
  - MBA: `and w8, w0, w1; bic w9, w0, w1; orr w0, w8, w9; add x0, x0, x2; ret` → `return a1 + a3;`
  - `CSEL al`: `cmp w0, #0; csel w0, w1, w2, al; add x0, x0, x3; ret` → `return a2 + a4;`
- **期待値と実測値**: `x0=0x1234567800000005, x1=1`: 期待値 **`0x6`** vs 実測値 **`0x1234567800000006`**。
- **修正方針・パッチ**: `rewrite_to_identity` を導入し、幅32 GP命令が幅>32のオペランドへ簡約される場合は `OP_ZEXT(width=32, imm=32)` を生成し、`resolve_copy`/`follow_copies` も幅狭小化 `OP_COPY` で停止させる（[fix_ir_expr_simplify.patch](./patches/fix_ir_expr_simplify.patch) + [fix_ir_c_backend.patch](./patches/fix_ir_c_backend.patch) で全3変種検証済み）。

---

### HEX-AUD-011 — `extract_scaled_term` が32bitシフト/乗算の折返しを無視しOOB配列アクセス化
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK → 実行時クラッシュ）
- **対象ファイル・行番号**: [ir_expr_simplify.cpp:727-770](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L727-L770), [ir_c_backend.cpp:982-1026](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L982-L1026)
- **根本原因**: `extract_scaled_term` が `OP_SHL`/`OP_MUL` の幅 `t.width == 64u` を確認しないため、`lsl w1, w1, #2; ldr w0, [x0, x1]`（32bit折返しあり）が64bit配列添字 `a1[a2]` へ誤昇格される。
- **最小再現コード**: `lsl w1, w1, #2; ldr w0, [x0, x1]; ret` (`0x531e7421, 0xb8616800, 0xd65f03c0`) → `uint32_t f(uint32_t* a1, uint64_t a2) { return a1[a2]; }`
- **期待値と実測値**: `x0=0x500000` (`{11,22,33,44}`), `x1=0x40000001`: 期待値 **`0x16` (`22`)** vs 実測値 **`UC_ERR_READ_UNMAPPED` セグフォ (`0x500000 + 0x100000004` 読込)**。
- **修正方針・パッチ**: `extract_scaled_term` で `t.width == 64u` を必須化（[fix_ir_expr_simplify.patch](./patches/fix_ir_expr_simplify.patch) で検証済み）。

---

### HEX-AUD-012 — `propagate_phi` が64bit PHIウェブと64bit入力命令を32bitへ狭小化（S2の一般根本原因）
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_ssa_types.cpp:659-720](../../../cpp/src/decompiler/ir/ir_ssa_types.cpp#L659-L720)
- **根本原因**: `propagate_phi` がPHIおよび入力命令のアーキテクチャ幅下限 (`ins.width`) を守らず、片側枝の32bit `ldr w0` 等から得た `uint32_t` をPHI本体およびもう片側の64bit `add x0, x1, x3`・64bit引数へ逆伝播させてしまう（既知 S2 の回転PHIに留まらず、通常の非ループ diamond CFG でも発火）。
- **最小再現コード**: `cmp w2,#0; b.eq 1f; ldr w0,[x0]; b 2f; 1: add x0,x1,x3; 2: ret` (`0x7100005f, 0x54000060, 0xb9400000, 0x14000002, 0x8b030020, 0xd65f03c0`)
- **期待値と実測値**: `x1=0x100000000, x2=0, x3=5`: 期待値 **`0x100000005`** vs 実測値 **`0x5`**（さらに既知 `f_loop_phi_2_O1` も期待値 `0xdeadbeef12345678` vs 実測値 `0x12345678`）。
- **修正方針・パッチ**: `propagate_phi` でPHIおよび全GP入力の最大アーキテクチャ幅 `min_gp_width` を計算し、それ未満への狭小化および `arg.width` 未満への逆伝播を禁止（[fix_ir_ssa_types.patch](./patches/fix_ir_ssa_types.patch) により diamond再現・既知 `S2` 両方が同時解消することを確認済み）。

---

### HEX-AUD-013 — NEON `SQDMULH Vd.T, Vn.T, Vm.Ts[idx]` がレーン `1..N-1` を全ゼロ化
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_ssa.cpp:4762-4779](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L4762-L4779), [ir_c_backend.cpp:2885-2893](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2885-L2893)
- **根本原因**: 要素指定 `SQDMULH` のブロードキャスト命令生成時に `IR_NEON_DUP_ELEM`（全レーン複製）ではなく `IR_NEON_DUP_SCALAR`（レーン0のみ設定・他レーン0）を使用しているため、レーン `1..N-1` の乗算結果が常に `0` になる。
- **最小再現コード**:
  - `4H`: `sqdmulh v0.4h, v0.4h, v1.h[2]; umov w0, v0.h[1]; ret` (`0x0f61c000, 0x0e063c00, 0xd65f03c0`)
  - `4S`: `sqdmulh v0.4s, v0.4s, v1.s[1]; umov w0, v0.s[2]; ret` (`0x4fa1c000, 0x0e143c00, 0xd65f03c0`)
- **期待値と実測値**: `4H` レーン1 期待値 **`0x2000`** vs 実測値 **`0x0`**；`4S` レーン2 期待値 **`0x20000000`** vs 実測値 **`0x0`**。
- **修正方針・パッチ**: `dup.subop = IR_NEON_DUP_ELEM`、`dup.vec_arrangement` を `(Q, sz_log2)` に応じ設定、`dup.imm = d.aux2`（[fix_ir_ssa.patch](./patches/fix_ir_ssa.patch) で検証済み）。

---

### HEX-AUD-014 — 32bit符号付き剰余の負定数除数が正の `uint32_t` 値 (`4294967293`) として出力される
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_expr_simplify.cpp:1158-1176](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L1158-L1176), [ir_c_backend.cpp:2289-2301](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2289-L2301), [c_printer.cpp:2431](../../../cpp/src/decompiler/ir/c_printer.cpp#L2431)
- **根本原因**: `match_magic_div_mod` Case A が `out->divisor = mask_width(C, 32)` で負の32bit除数 `-3` (`0xFFFFFFFD`) をゼロ拡張 `0x00000000FFFFFFFDULL` として格納し、`c_printer` が正の64bit十進リテラル `4294967293` を出力するため、`a1 % 4294967293` が計算されてしまう（`d <= -2` の全負定数で破損、かつ `d == -1` で `INT_MIN % -1` UB未拒否）。
- **最小再現コード**: `mov w8, #-3; sdiv w9, w0, w8; msub w0, w9, w8, w0; ret` (`0x12800048, 0x1ac80c09, 0x1b088120, 0xd65f03c0`) → `return a1 % 4294967293;`
- **期待値と実測値**: `w0 = 10`: 期待値 **`0x1`** vs 実測値 **`0xa` (`10`)**。
- **修正方針・パッチ**: 符号付き時は `sext_width(C, ins.width)` で格納し `-1` を拒否、`ir_c_backend` で `is_s && w == 32` 時に符号拡張即値を渡し結果を `(uint32_t)` ラップ（[fix_ir_expr_simplify.patch](./patches/fix_ir_expr_simplify.patch) + [fix_ir_c_backend.patch](./patches/fix_ir_c_backend.patch) で検証済み）。

---

### HEX-AUD-015 — `match_magic_div_mod` Case E（2冪符号付き除算）の幅検査欠落
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）＋ **Z3形式証明済み**
- **対象ファイル・行番号**: [ir_expr_simplify.cpp:1486-1545](../../../cpp/src/decompiler/ir/ir_expr_simplify.cpp#L1486-L1545)
- **根本原因**: PR `#10027` で Case A〜D の幅検査が強化された際、Case E が漏れた。add-bias 枝で `insts[s0].width == w` (`OP_ADD`)・`b.width == w` (`OP_LSR`)、select 枝で `sel.width == w`・`fc.width == w`・`insts[t_val].width == w` を確認しないため、32/64bit混在列を非健全な64bit `(int64_t)a1 / 4` に書き換える。
- **最小再現コード**:
  - `15a` (32bit ADD): `asr x1,x0,#63; lsr x1,x1,#62; add w1,w0,w1; asr x0,x1,#2; ret` (`0x937ffc01, 0xd37efc21, 0x0b010001, 0x9342fc20, 0xd65f03c0`)
  - `15b` (32bit CMP): `cmp w0,#0; add x1,x0,#3; csel x1,x1,x0,lt; asr x0,x1,#2; ret` (`0x7100001f, 0x91000c01, 0x9a80b021, 0x9342fc20, 0xd65f03c0`)
- **期待値と実測値 (Unicorn & Z3)**:
  - `15a (x0 = -4)`: 期待値 **`0x3fffffff`** vs 実測値 **`0xffffffffffffffff` (`-1`)**
  - `15b (x0 = 0x1ffffffff)`: 期待値 **`0x80000000`** vs 実測値 **`0x7fffffff`**
- **修正方針・Z3証明・パッチ**: 全構成命令の幅 `== w` (`w ∈ {32, 64}`) を必須化。Z3 にて Case E1/E2 両方の全ドメイン等価性 **UNSAT** を形式証明済み（[fix_ir_expr_simplify.patch](./patches/fix_ir_expr_simplify.patch) で検証済み）。

---

### HEX-AUD-016 — `0.0f` (`movi d0, #0`) を返す・初期化する標準C `float` 関数が丸ごと `void` 化
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_ssa.cpp:4820-4834](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L4820-L4834), [L5331-5372](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5331-L5372), [L5626-5674](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5626-L5674)
- **根本原因**: Clang `-O1`/`-O2` は `0.0f` を `movi d0, #0` (`ARR_1D`) で生成する。`ir_ssa.cpp:4823` がこれを即座に64bit `OP_FP_MOV(VEC_SUB_D, imm=0)` へ降格するため、PHIゼロ狭小化パス (`L5344`: `IR_NEON_MOVI` のみ検査) が一切一致せず、さらに `try_fp_ret` (`L5666`) が `fp_width(32) != value.width(64)` で不一致判定し、FP戻り値復元を放棄→DCEが全FP命令とFP引数を削除し、無音で `void` 関数を出力する。
- **最小再現コード（標準C, Clang-18 `-O2`）**:
  ```c
  float fn_c21(uint32_t n, float x) {
    float s = 0.0f;
    for (uint32_t i = 0; i < (n & 15u); ++i) s = s + x;
    return s;
  }
  ```
  - 語列 (`10w`): `72000c08,540000e0,1e204001,2f00e400,1e212800,71000508,54ffffc1,d65f03c0,2f00e400,d65f03c0`
  - 出力C (`status=0, loss=0`): `void fn_c21(uint64_t a1)`（ループ内で何も計算せず `return;`！）
  - `if (a==0) return 0.0f; ...` (`C21d`) や `float sum(const float* arr, uint32_t n)` (`D27`) でも同様に `void` 化。
- **期待値と実測値 (Unicorn)**: `fn_c21(5, 1.25f)`: 期待値 `s0 = 0x40c80000` (`6.25f`) vs 実測値 **`s0 = 0x3fa00000` (`1.25f`)**。
- **既存テストで発見できなかった理由**: 既存FP戻り値テストが `double`（64bit一致）または分岐無し `fcsel` に偏っていたため。
- **修正方針・パッチ**: `OP_FP_MOV(FP_MOV_IMM, ARR_1D, imm==0)` をPHI狭小化および `try_fp_ret` の両方で32/64bit多相ゼロとして扱い、`fp_width == 32u` 確定時に32bitゼロへ射影する（[fix_ir_ssa.patch](./patches/fix_ir_ssa.patch) で `C21`, `C21d` とも完全修正を確認済み）。

---

### HEX-AUD-017 — 入力 `v0` (`OP_PARAM`) をいずれかの経路で無変更返却する `float`/`double` 関数が丸ごと `void` 化
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_ssa.cpp:5638-5674](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5638-L5674)
- **根本原因**: 入力FPパラメータ `OP_PARAM(v0)` は `width=128, vec_subview=VEC_SUB_NONE` で生成される。早期リターン (`if (!cond) return x;`) や0回ループスキップで `OP_PARAM(v0)` が `TERM_RET` に到達すると、`try_fp_ret` (`L5662-5669`) が無条件に `consistent = false` とし、全FP演算をDCE削除して `void` 関数を出力する。
- **最小再現コード（標準C, Clang-18 `-O2`）**:
  ```c
  double fn_c22k(uint64_t *p, uint32_t cond, double x) {
    if (cond != 0u) { *p = 123ULL; return x + 2.0; }
    return x;
  }
  ```
  - 語列 (`6w`): `340000a1,1e601001,52800f68,f9000008,1e612800,d65f03c0`
  - 出力C (`status=0, loss=0`): `void fn_c22k(void* a1, uint64_t a2) { if ((uint32_t)a2 != 0) { *(uint64_t*)a1 = 123; } return; }`
  - `double sum(const double* arr, uint32_t n, double init)` (`C22c`), `double fn_c22h(double x, uint32_t n)` (`-O1`) でも同様に `void` 化。
- **期待値と実測値 (Unicorn)**: `fn_c22k(p, 1, 3.5)`: 期待値 `d0 = 0x4016000000000000` (`5.5`) vs 実測値 **`d0 = 0x400c000000000000` (`3.5`)**。
- **修正方針・パッチ**: `try_fp_ret` で `OP_PARAM(v0)` を他経路の確定スカラーFP幅と両立するパススルー枝として許可する（全経路が `OP_PARAM(v0)` のみの場合は `any_scalar_def == false` のまま `void` 維持）（[fix_ir_ssa.patch](./patches/fix_ir_ssa.patch) で `C22k`, `C22h` 完全修正を確認済み）。

---

### HEX-AUD-018 — `x0` ループカウンタ併用のFPループヘッダPHI戻り値が `non_flag_used` で拒否され `int64_t` 化
- **重要度**: High | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_ssa.cpp:5628-5633](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5628-L5633), [L5405-5428](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5405-L5428)
- **根本原因**: `any_x0_written == true`（`subs x0, x0, #1` 等のループカウンタ）のとき、`ret_vec[b]` に非フラグ使用 (`non_flag_used`) があると `try_fp_ret` が拒否する。ヘッダ脱出ループでは `ret_vec[b]` 自身がループヘッダPHIであり、ループ本体の `fadd d0, d0, d1` に使用されるため必ず拒否され、全FP命令が消滅しスクラッチ `x0` (`0`) を返す `int64_t` 関数になる。
- **最小再現コード**: 6命令ASM (`fmov d0, #1.0; L: cbz x0, end; fadd d0, d0, d1; sub x0, x0, #1; b L; end: ret`)
- **期待値と実測値 (Unicorn)**: `x0=3, d1=2.5`: 期待値 `d0 = 0x4021000000000000` (`8.5`) vs 実測値 **`d0 = 0x2222000000000000`（未変更、`x0=0` を返却）**。
- **修正方針**: `non_flag_used` 判定で、当該 `ret_vec[b]` 自身がPHIでありその使用先が同一PHIサイクルにフィードバックする演算のみである場合は曖昧扱いから除外する。

---

### HEX-AUD-019 — 多レジスタ戻り値 (`__uint128_t`, 9-16B構造体 `x0:x1`, HFA `v0..v3`) の副戻り値レジスタ無音削除
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_ssa.cpp:5260-5301](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5260-L5301), [L5675-5685](../../../cpp/src/decompiler/ir/ir_ssa.cpp#L5675-L5685), [ir_decompile.cpp:882-914](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L882-L914)
- **根本原因**: `TERM_RET` が単一SSA値 (`x0` または `v0`) しか保持できず、`ir_decompile.cpp:900-914` の多レジスタ戻り値拒否ガードが `user_ctx->has_ret_type()` 指定時のみ発動する。プロトタイプ未指定の通常解析では `RET` 直前に計算された `x1` や `d1..d3` / `s1..s3` が無音でDCE削除され `loss=0` で成功報告される。
- **最小再現コード（標準C, Clang-18 `-O2`）**:
  - `unsigned __int128 fn_d16(unsigned __int128 a, unsigned __int128 b) { return a + b; }` → `int64_t fn_d16(a1, a2, a3) { return a3 + a1; }`
  - `typedef struct { uint64_t a, b; } Pair; Pair fn(uint64_t x, uint64_t y) { return (Pair){x+y, x^y}; }` (`D03`: `aa0003e8, 8b000020, ca080021, d65f03c0`) → `int64_t fn(a1, a2) { return a2 + a1; }`
  - `typedef struct { double x, y; } Vec2d; Vec2d fn(double a, double b) { return (Vec2d){a+b, a-b}; }` (`D05`: `1e612802, 1e613801, 1e604040, d65f03c0`) → `double fn(fa1, fa2) { return fa1 + fa2; }`
- **期待値と実測値 (Unicorn)**:
  - `fn_d16`: `x1` 期待値 `0xd` vs 実測値 **`0x5`**
  - `D03`: `(x0, x1)` 期待値 `(12297829381041411413, 12297829381041411413)` vs 実測値 **`(..., 12297829381041378645)`**
  - `D05`: `(d0, d1)` 期待値 `(0xc004000000000000, 0x4004000000000000)` vs 実測値 **`(0xc004000000000000, 0xc004000000000000)`**
- **修正方針**: 出口ブロックで `x1`（`x0` 書込と共存し未消費）や `v1..v3`（`v0` 書込と共存し未消費、かつ非callee-save/非スクラッチ）がlive-outになっている関数について、①`__uint128_t` / 構造体 / HFA 複合戻り値型を復元出力するか、②Recompileモードでは確実に fail-closed (`HEX_ERR_UNSUPPORTED` / 損失フラグ設定) とし無音削除を防ぐ。

---

### HEX-AUD-020 — 非ABI合成引数 (`in_sp`, `in_x8`, `swift_self`, `in_x19`) の位置引数出力による即セグフォ
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK → 実行時即セグフォ）
- **対象ファイル・行番号**: [ir_c_backend.cpp:6955-7026](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6955-L7026), [L7212-7239](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L7212-L7239), [ir_c_validate.cpp:44-63](../../../cpp/src/decompiler/ir/ir_c_validate.cpp#L44-L63)
- **根本原因**: 8個超のGP/FPスタック引数 (`in_sp`)、`x8` 間接構造体戻り値 (`in_x8`, AAPCS64 §6.9)、Swift `x20` (`swift_self`)、未保存live-in `x19` (`in_x19`) が、Recompileモードでも通常のC位置引数として出力され、`ir_c_validate.cpp` も通過する。再コンパイルされたAArch64コードは `in_x8` を **`x2`** から、`in_sp` をスタック値そのものや誤レジスタから読み取り、即座に未マップメモリへアクセスしクラッシュする。
- **最小再現コード（標準C, Clang-18 `-O2`）**:
  - `typedef struct { uint64_t a, b, c; } Triple; Triple fn(uint64_t x, uint64_t y) { return (Triple){x+1, y+2, x^y}; }` (`D04`: `91000409, 9100082a, a9002909, ca000029, f9000909, d65f03c0`)
  - 出力C (`status=0, loss=0`): `void fn(uint64_t a1, uint64_t a2, void* in_x8) { *(uint64_t*)in_x8 = a1 + 1; ... }`
  - 同様に 10 GP引数 (`fn_d4`), 10 FP引数 (`fn_d5b`), 7 GP+16B構造体 (`fn_d40`), Darwin packed stack引数 (`fn_d29`), Swift `x20` (`fn_d41`) 全6パターンで確認済み。
- **期待値と実測値 (Unicorn)**: 元ARM64は正常終了し `*x8` へ24B書込 / 戻り値返却；再コンパイル版は **`UC_ERR_WRITE_UNMAPPED` / `UC_ERR_READ_UNMAPPED` で即時クラッシュ**。
- **修正方針**: `IrV2OutputIntent::Recompile` では、`in_x8` は構造体値返し（`struct { uint64_t f0, f1, ...; }` を返せばClangがAAPCS64 `x8` sretへ正しく再生成する）または明示的 fail-closed とし、`in_sp` / `swift_self` / `in_x19` 等の非標準C位置合成引数は `ir_c_validate.cpp` で Recompile 拒否（Displayモードのみ許可）とする。

---

### HEX-AUD-021 — 動的 `alloca`/VLA における `stack_frame` サイズ過小計算によるSP未満スタック破壊
- **重要度**: Critical | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_c_backend.cpp:4873-4895](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L4873-L4895)
- **根本原因**: `frame_size` が静的オフセット確定 (`has_sp_off[i]`) の命令のみから算出されるため、C99 VLA / `alloca` が生成する動的 `SUB SP, SP, Xn` (`sp_table.is_derived(i) && !has_sp_off[i]`) が無視され、プロローグの `uint8_t stack_frame[16];` だけを確保する。生成Cは `&stack_frame[0] - dynamic_bytes` へ書き込み、AArch64（red-zone無し）でハードウェア `SP` 未満の未確保スタック領域を最大288バイト破壊する（さらに `in_x29, in_x30` が引数漏洩）。
- **最小再現コード**: C99 VLA `uint64_t fn_e12b(uint64_t n)`（128B VLA）および `fn_e12d`（2連VLA, 288B）、Clang-18 `-O2`。
- **期待値と実測値 (Unicorn 厳格SP未満監視フック)**:
  - 元ARM64: SP未満への不正書込 **0回**。割込/シグナルによる `[SP-128..SP)` 上書き下で正常戻り値 `0x5c0`。
  - 再コンパイル版: SP未満への不正書込 **16回（最大128B下）** / `E12d` で **36回（最大288B下）**。`[SP-128..SP)` 上書き下で破壊値 **`0x55555555555555f0`** を返却。
- **修正方針**: 関数内に到達可能な動的SP減算 (`sp_table.is_derived(i) && !has_sp_off[i]`) が存在する場合、`alloca(size)` / VLA として再構成するか、それが不可能な場合は Recompile モードで確実に fail-closed とする。

---

### HEX-AUD-022 — 部分重複スタック/ヒープ書込の Strict-Aliasing UB およびポインタ算術UB (`-O2` で書込消失)
- **重要度**: High | **区分**: 確定（UB依存無音偽成功 `status=0, loss=0`, Clang OK; `O2sem` PASS / **`O2ub` DIVERGE**）
- **対象ファイル・行番号**: [ir_c_backend.cpp:638-675](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L638-L675), [L6201-6226](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L6201-L6226)
- **根本原因**:
  1. `sub sp, sp, #16` が `v1 = stack_frame + 16 + 0xFFFFFFFFFFFFFFF0;`（`uint8_t*` への符号なし巨大な正の加算によるC11 §6.5.6p8 ポインタ範囲外UB）として出力される。
  2. 同一スタック/ヒープ領域への幅の異なるアクセスが `*(uint64_t*)v1 = a1; *(uint32_t*)(...) = a2; v3 = *(uint64_t*)v1;` と直接型付きポインタ間接参照で出力され、**C11 §6.5p7 Strict Aliasing 違反**となる。標準 `-O2`（`-fno-strict-aliasing` 無し）でClangがエイリアス無しと判断し、後続の32bit/16bit部分書込を完全に無視して古い64bit値を返す。
- **最小再現コード**:
  - `E02`: `sub sp, sp, #16; str x0, [sp]; str w1, [sp, #4]; ldr x0, [sp]; add sp, sp, #16; ret` (`d10043ff, f90003e0, b90007e1, f94003e0, 910043ff, d65f03c0`)
  - `E10`: `strh w1, [sp, #2]` 版
  - `E04`（ヒープ重複）: `uint64_t fn(uint64_t *p, uint32_t *q, uint64_t v, uint32_t w) { *p = v; *q = w; return *p; }` (`-O0`)
- **期待値と実測値 (Unicorn, Clang-18 `-O2`)**:
  - `E02 (x0=0x7fffffff, w1=1)`: 期待値 **`0x17fffffff`** vs 実測値 **`0x7fffffff`**
  - `E10 (x0=0x1122334455667788, w1=0xaabb)`: 期待値 **`0x11223344aabb7788`** vs 実測値 **`0x1122334455667788`**
  - `E04 (p==q, v=0x7f, w=0xffffffff)`: 期待値 **`0xffffffff`** vs 実測値 **`0x7f`**
- **修正方針**: ①負のSPオフセット加算を `stack_frame + (frame_size - abs_off)` の減算式へ正規化する（既に `L664` のPHI経路にはあるが `OP_ADD(entry_sp, -16)` 経路に欠落）。②幅混在・非整列・重複メモリ操作（またはRecompileモードの汎用ロード/ストア）には `memcpy` ヘルパまたは `__attribute__((may_alias))` 型を用いて Strict Aliasing UB と非整列アクセスUBを根本排除する。

---

### HEX-AUD-023 — `uint64_t` 関数が `ror w0, w0, w1; ret` 等で32bitゼロ拡張返却する際の `x0[63:32]` ゴミ残存
- **重要度**: High | **区分**: 確定（無音偽成功 `status=0, loss=0`, Clang OK）
- **対象ファイル・行番号**: [ir_c_backend.cpp:2395-2425](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2395-L2425), [ir_ssa_types.cpp](../../../cpp/src/decompiler/ir/ir_ssa_types.cpp)
- **根本原因**: 標準Cの `uint64_t ror32_to_u64(uint32_t x, uint32_t s)` は Clang-18 `-O2` で `ror w0, w0, w1; ret`（`x0[63:32] == 0` 保証）にコンパイルされる。HEX-IDA はこれを戻り値型 `uint32_t` ＋ 64bit乗算式 `return (uint32_t)((uint64_t)(uint32_t)a1 * ((uint64_t)1 << 32 | 1) >> ((uint32_t)a2 & 31));` にデコンパイルする。AAPCS64 では `uint32_t` 戻り値の上位32bitは不定のため、Clang-18 `-O2` はこれを `bfi x0, x0, #32, #32; and x8, x1, #0x1f; lsr x0, x0, x8; ret` へコンパイルし、`s == 0` 時に上位32bitへ `a1` を残したまま返す（`mov w0, w0; ret` や `extr w0, w0, w1, #0; ret` も同様）。
- **最小再現コード**:
  ```c
  uint64_t ror32_to_u64(uint32_t x, uint32_t s) {
    s &= 31u; return (uint64_t)(s ? ((x >> s) | (x << (32u - s))) : x);
  }
  ```
  - 語列 (`2w`): `1ac12c00, d65f03c0`
- **期待値と実測値 (Unicorn, `-O2`)**: `x = 0x12345678, s = 0`: 期待値 **`0x0000000012345678`** vs 実測値 **`0x1234567812345678`**。
- **修正方針**: プロトタイプ不明なW0書込関数のRecompile出力では、①32bit回転を32bit演算 `(v >> s) | (v << ((-s) & 31))` として出力するか、②戻り値型を `uint64_t` とし `(uint32_t)` ゼロ拡張を返すことで、32bit呼出元・64bit呼出元の双方に対しアーキテクチャ通りの `x0[63:32] == 0` を保証する。

---

### HEX-AUD-024 — `ir_c_backend.cpp` の `res.arena_oom = true` 設定漏れ20箇所＋WASM初期化順依存OOM不整合
- **重要度**: High | **区分**: 確定（安定性・Native/WASM不整合；実コーパス関数で再現済み）
- **対象ファイル・行番号**:
  - [ir_c_backend.cpp:3799](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L3799) ほか計20箇所以上（`L4221, L4292, L4304, L4688, L5908, L5928, L5936, L5969, L5985, L5996, L6394, L6419, L6452, L6596, L6816, L6981, L7112, L7156, L7220, L7365`）
  - [ir_decompile.cpp:955-958](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L955-L958), [engine_runtime.cpp:176-190](../../../cpp/src/engine_runtime.cpp#L176-L190), [type_arena.cpp:102-108](../../../cpp/src/analysis/type_arena.cpp#L102-L108)
- **根本原因**:
  1. `run_ir_c_backend` 内の20箇所以上の Arena 確保失敗 `return res;` が `res.arena_oom = true` を設定しないため、`ir_decompile.cpp:955` が OOM を `IRV2_STRUCTURE` (`HEX_ERR_INTERNAL`) → `HEX_ERR_UNSUPPORTED` (`status=4`) へ誤変換し、上位の最大ティア自動リトライ (`should_retry_decomp_at_max_tier`) をバイパスしてしまう（16 MiB時、実コーパス **60関数** で誤分類を確認）。
  2. WASM (`--max-memory=64 MiB`) では `decomp_broker` と `type_arena` が同一64 MiB線形メモリ空間を共有するため、600語関数のデコンパイル → `hex_type_arena_init()` の順に実行すると、`decomp_broker` の再アンカー後に残り **15.31 MiB** しか残らず、Nativeで成功する大規模実コーパス関数がWASMのみ失敗する（かつ出荷済み `wasm/hex_engine.wasm` 自体も `#10014` 前の `bc5fcdfb1` のままであり、263関数パリティ計測中172成功関数のうち88件=51.2%でC出力が乖離）。
- **最小再現手順と実測値**:
  1. `hex_engine_init()` → 600語関数デコンパイル → `hex_type_arena_init()` + `hex_type_arena_alloc_slot(0, 160 KiB)`
  2. 実コーパス `idx=4990` (`sub_1008e0450`, 6,302語): **Native `status=0` (PASS, 341 KB C)** vs **WASM `status=2` (`HEX_ERR_OOM`)**
  3. 実コーパス `idx=4854` (`sub_101ac327c`, 6,814語): **Native `status=0` (PASS)** vs **WASM `status=4` (`HEX_ERR_UNSUPPORTED` — `arena_oom` 漏れと衝突して無音OOM誤分類!)**
  4. 逆順（2,100語デコンパイル → `hex_type_arena_init()` → `alloc_slot(7, 4 MiB)`）: Native成功 vs **WASM `nullptr` (OOM)**。
- **修正方針**: `ir_c_backend.cpp` 全20箇所の確保失敗で `res.arena_oom = true` を必ず設定する。WASM側では `type_arena` の固定領域を `decomp_broker` より低位に確定予約するか、スクラッチ膨張（次項 `HEX-AUD-025`）を削減する。

---

### HEX-AUD-025 — `assign_ir_names()` の $O(V^2)$ 性能ボトルネックと341 KB固定スクラッチ消費
- **重要度**: Medium | **区分**: 確定（性能・メモリ効率; 5,000コーパス＋合成ストレス計測済み）
- **対象ファイル・行番号**: [ir_naming.cpp:530-574](../../../cpp/src/decompiler/ir/ir_naming.cpp#L530-L574), [L281-295](../../../cpp/src/decompiler/ir/ir_naming.cpp#L281-L295), [ir_c_backend.cpp:5535-5547](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L5535-L5547), [ir_decompile.cpp:764](../../../cpp/src/decompiler/ir/ir_decompile.cpp#L764) (`sizeof(TypeEnv) == 120,096 B`)
- **実測値**:
  - 5,000コーパス遅延: p50 = **0.904 ms**, p95 = **32.18 ms**, p99 = **447.68 ms**, max = **1,907.80 ms** (`idx=4939`, 6,075語)。最大スクラッチ消費 **35.88 MiB**（`idx=4970`, 36 MiB上限まで残り120 KB）。
  - 合成8,000語連鎖 (`synth_chain_8000`, 16,064 SSA命令): SSA構築 **2.36 ms**、型推論 **0.38 ms** に対し、CBack が **539.0 ms (99.5%)** — `assign_ir_names()` の線形衝突検査 `resolve_unique_ident()` が ~1.28億回文字列比較を実行（2倍規模で3.84倍の完全な $O(V^2)$）。1,000連続call (`synth_calls_1000`) では 2倍規模で7.7倍（$O(C^2)$〜$O(C^3)$）＋ `sizeof(SsaCallSite) == 4,848 B` で4.73 MiB消費。
  - わずか2命令 (`idx=0`) でも `TypeEnv` (117.3 KB 無条件確保・ゼロ初期化) + `ir_c_backend` 固定表 (171.5 KB) + `inst_cap=512` (44.8 KB) により **341.0 KB** を消費。
- **修正方針**: `assign_ir_names()` の衝突判定をスクラッチ上の固定ハッシュ集合（または自動連番 `v<N>` の衝突回避フラグ）へ置換し $O(V)$ 化、`find_var_by_inst()` を既に存在する `IrInst::var_idx` 参照へ切替、`TypeEnv` の遅延確保（ヒント存在時のみ確保）を行う。

---

### HEX-AUD-026 — `#10014` 適用後に残存する5,000コーパス唯一のClang構文失敗2件 (`CEXPR_TERNARY` `-Wint-conversion`)
- **重要度**: Medium | **区分**: 確定（Clangコンパイル失敗; 5,000コーパス実測）
- **対象ファイル・行番号**: [ir_c_backend.cpp:2666-2671](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2666-L2671)
- **根本原因**: `idx=4627` (`sub_1000f7de8`, 680語) および `idx=4889` (`sub_10098ce84`, 2,460語) で、32bit `OP_SELECT` の片側枝がポインタ型 `void*` のまま出力され `uint32_t` 変数への代入時に `clang-18` が `-Wint-conversion` エラーを報告する。
- **修正検証結果**: **`HEX-AUD-009` のパッチ（32bit `OP_SELECT` の `gp_word_operand(..., 32u)` 適用）で2件とも自動解消し、5,000コーパス上の `status == 0` 関数3,163件すべてが Clang-18 PASS (100.00%, fail=0) となることを実測確認済み**。

---

## 4. 未確認仮説・潜在リスク（確定バグと明確に分離）

以下はコードレビューで発見したが、現行パイプライン上で実行時乖離の反例を作成できていない（到達不能または現行コンパイラ拡張で許容される）ため**未確認仮説／潜在リスク**として記録する：

1. **未確認 #1 — `vec_u128_operand` の `int64_t` 符号拡張リスク** ([ir_c_backend.cpp:2226](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2226)): `e->type.width_bits < 64u` のみ `uintN_t` 橋渡しを行い `int64_t` (`width_bits == 64u`) を素通りさせる。現状はGP→FP転送が `double` / `integer_register_bits` を経由するため未発火だが、将来の変更で `int64_t` が渡ると上位64bitが符号拡張される（予防修正: `< 64u` → `<= 64u` を `fix_ir_c_backend.patch` に含め済み）。
2. **未確認 #2 — 64bit符号なし剰余 `C > INT64_MAX` のサフィックス無し10進リテラル** ([ir_c_backend.cpp:2299](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L2299)): `a1 % 9223372036854775809` が生成される。Clang-18通常モードでは拡張として正しく動作するため実行時乖離はないが、厳格なC11 `-pedantic-errors` では警告/エラーとなる（予防修正: `!is_s && div_imm > INT64_MAX` で `prefer_hex = true` を `fix_ir_c_backend.patch` に含め済み）。
3. **未確認 #3 — `build_atomic_ptr_expr` の `pa.index_unwrapped` 未検査** ([ir_c_backend.cpp:1097-1137](../../../cpp/src/decompiler/ir/ir_c_backend.cpp#L1097-L1137)): 現行では `ir_expr_simplify.cpp:1880` がアトミック命令の `ptr_accesses` を生成しないため到達不能なデッドパス。将来アトミックへ拡張されると直ちに `UXTW`/`SXTB` マスク欠落を引き起こす。

---

## 5. 正常動作確認済み領域（Negative Controls）および未検証領域・残存リスク

### 異常なしを確認した重点領域（Unicorn差分実行または妥当なfail-closed確認済み）
- **スカラー `FCMP`/`FCMPE`/`FCCMP` 全14条件コード（NaN・`-0.0`/`+0.0` 含む）**、`CSET` および条件分岐の両方。
- **NEON FP比較 (`FCMEQ`/`FCMGT`/`FCMGE`/`FACGT`/`FACGE`)**、`FMAXNM`/`FMINNM`、`FMOV imm8`、`SRI`/`SSRA`、`SMAXV`/`SMINV`。
- **ビットフィールド・抽出 (`BFI`, `BFXIL`, `SBFIZ`, `UBFIZ`, `EXTR`)**、**拡張乗算 (`SMULL`, `UMULL`, `SMADDL`, `SMSUBL`, `SMULH`, `UMULH`)**、**キャリー連鎖 (`ADDS`+`ADCS`, `SUBS`+`SBCS`)**、**拡張レジスタ加減比較 (`SXTB/H/W`, `UXTB/H/W` + shift)**。
- **可変シフト (`LSLV`/`LSRV`/`ASRV`) の `& 31`/`& 63` マスク** および **`SDIV`/`UDIV` の0除算・`INT_MIN / -1` ガード**。
- **循環PHIスワップ・クリティカルエッジ並列コピー**、**基本ブロック/ループ跨ぎのNZCVフラグ生存**、**`OP_MEM_LOAD` のWARハザード防止**。
- **アトミック命令 (`LDAR`/`STLR`, LL/SC `LDAXR`/`STLXR`, LSE `LDADDAL`)** のメモリ順序保持、および **`DMB`/`DSB`/`ISB`/`LDAPR`/`CASP`/`v8..v15` 上位64bit clobber** の妥当な fail-closed (`status=4`)。

### 検証できなかった領域・残存リスク
1. **マルチスレッド実行下での実ハードウェア・メモリ順序**: Unicorn は単一スレッド実行のため、アトミック命令のハードウェア実測（データ競合・リオーダリング）は生成Cコードの `__ATOMIC_*` 静的監査に留まる。
2. **実バイナリ `.rodata` / 外部シンボルの連結解析**: 5,000コーパスは関数単体の命令語列であり `read_mem == nullptr` であるため、ジャンプテーブル解決後の `switch` コード生成（158関数分）やリテラルプール読込時の意味論は、実Mach-O/ELF統合環境での追加検証が必要。
3. **実機 Safari/iOS WebKit 上での WASM 挙動**: 本環境は Linux + Node v22 であり、iOS/iPadOS Safari 固有のメモリ上限・WASM ページ成長挙動は未実測（`HEX-AUD-024` の 64 MiB 問題は実機 iOS ではさらに顕著になり得る）。
4. **FP16 (ARMv8.2-A) / SVE / SVE2 / 例外処理 (C++ unwind / Objective-C ARC)**: 対象コーパスおよび現行IR v2の主対象外であり未監査。
5. **非末尾自己再帰のFP関数 (`fn_d44..46`)**: `loss=2` (`UNKNOWN_CALL_ARGS`) 付きでFP演算が脱落する挙動を確認したが、`loss != 0` のため無音偽成功リストからは分離している（PR `#10016` のFP戻り値推論と併せて要検証）。

---

## 6. Codex＋Muse チーム向け安全な取り込み・再現手順

### 成果物一覧
- 統合検証済みパッチ（17バグ＋S2＋Clang失敗2件修正）:
  - [hex-ida-audit-all-verified-fixes.patch](./patches/hex-ida-audit-all-verified-fixes.patch)
- ファイル別分割パッチ（個別PR化用）:
  - [fix_c_printer.patch](./patches/fix_c_printer.patch) (`HEX-AUD-001, 002, 003, 006, 007`)
  - [fix_ir_expr_simplify.patch](./patches/fix_ir_expr_simplify.patch) (`HEX-AUD-010, 011, 014, 015`)
  - [fix_ir_ssa.patch](./patches/fix_ir_ssa.patch) (`HEX-AUD-013, 016, 017`)
  - [fix_ir_c_backend.patch](./patches/fix_ir_c_backend.patch) (`HEX-AUD-004, 005, 008, 009, 010, 014, 026`)
  - [fix_ir_ssa_types.patch](./patches/fix_ir_ssa_types.patch) (`HEX-AUD-012` + 既知 `S2`)
- 再現ハーネス＆スクリプト:
  - [audit_diag_runner.cpp](./reproducers/audit_diag_runner.cpp)
  - [verify_areas_a_b_f_29variants.py](./reproducers/verify_areas_a_b_f_29variants.py)
  - [unicorn_diff_verify.py](./reproducers/unicorn_diff_verify.py)
  - [run_diff_campaign.py](./reproducers/run_diff_campaign.py)
  - [run_adversarial_wave2.py](./reproducers/run_adversarial_wave2.py)

### 推奨取り込み順序（既存PRとの競合最小化）
1. **Batch 1（競合ゼロ・即効高優先）**: `fix_c_printer.patch` + `fix_ir_expr_simplify.patch` + `fix_ir_ssa_types.patch`（PR `#10016`/`#10024` との衝突が極めて少なく、`HEX-AUD-001..003, 006..007, 010..012, 014..015` と既知 `S2` を一挙に解消）
2. **Batch 2（PR `#10016` マージ後リベース推奨）**: `fix_ir_ssa.patch` + `fix_ir_c_backend.patch`（`HEX-AUD-004, 005, 008, 009, 013, 016, 017, 026` を解消）
3. **Batch 3（アーキテクチャ・fail-closed 設計PR）**: `HEX-AUD-018`〜`025`（多レジスタ戻り値・非ABI合成引数・動的VLA・Strict Aliasing・20箇所 `arena_oom`・`assign_ir_names` $O(V)$ 化・WASM `type_arena` 領域分離）＋ `wasm/hex_engine.wasm` の正規再生成。
4. **再現実行コマンド例**:
   ```bash
   # 1. 新規ブランチでパッチ適用（ドライラン確認）
   git apply --check deliverables/patches/hex-ida-audit-all-verified-fixes.patch
   # 2. ネイティブテスト全件実行
   node scripts/run-cpp-native-tests.mjs
   # 3. 29変種Unicorn差分再現スクリプト実行
   /mnt/workspace/.local/venv-re/bin/python deliverables/reproducers/verify_areas_a_b_f_29variants.py
   # 4. G-RECOMPILE 5,000関数ゲート計測
   node tools/decompiler/quality/measure.mjs --corpus tools/decompiler/corpus/corpus-v1.json
   ```
