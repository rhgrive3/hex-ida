# P5W 以降の作業書（Gemini サブエージェント用）

Base: branch `ccr-e941caf3-t2yv1z` @ `c0db7680`（W0・W1・W2a・W2b 入り）。`origin/main` は `f722757a` まで進んでいる。統合の前に親が main を取り込む。
上位の設計: `docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md`（以下「設計 v2」）。この文書は設計 v2 の W3〜W7 と、その周りの小さい作業を、**1 つずつ渡せる作業書**に分けたもの。食い違ったら、この文書のほうが新しい（W1/W2 の実装で分かったことを入れてある）。

---

## 0. 親（あなた）が読む所

### 0.1 順番と並列

```
波 1（並列可）: W3a, W3b, W4a, D8, AUD-C, AUD-D, P66-prep
波 2（W3a と W3b の後）: W3c
波 3（W3c の後, 並列可）: W3d, W4b, W4c, W5b
波 4（親だけ）: W3-INT（WASM 再ビルド・サイズ = W7・golden 確認・統合）
保留（あなたの Phase 6 作業と重なる）: W5, W6, P6-0 以降
```

- 「並列可」は、触るファイルが重ならないことを確認済み（下の表）。
- 各作業は 1 ブランチ・1 コミットの束で返させる。親がレビューして cherry-pick する（W1/W2 と同じやり方）。

### 0.2 ファイルの持ち主（重なり禁止）

| 作業 | 触ってよいファイル（これ以外は禁止） |
|---|---|
| W3a | `cpp/src/decompiler/ir/ir_ssa.hpp`, `cpp/src/decompiler/ir/ir_ssa.cpp`, 新規 `cpp/tests/test_ir_ssa_call_roots_native.cpp` |
| W3b | `cpp/src/decompiler/ir/ir_c_backend.hpp`, `cpp/src/decompiler/ir/ir_c_backend.cpp`, 新規 `cpp/src/decompiler/ir/ir_ctype_bridge.{hpp,cpp}`, `cpp/tests/test_ir_c_backend_native.cpp`（追加のみ）, 新規 `cpp/tests/test_ir_ctype_bridge_native.cpp` |
| W3c | 新規 `cpp/src/decompiler/ir/ir_decompile.{hpp,cpp}`, 新規 `cpp/tests/test_ir_decompile_native.cpp` |
| W3d | 新規 `tools/decompiler/gen-golden-ir-vectors.mjs`, 新規 `cpp/tests/golden_ir_vectors.inc`（生成物。生成スクリプトと同じコミット）, 新規 `cpp/tests/test_ir_decompile_e2e_native.cpp` |
| W4a | `cpp/src/decompiler/decomp_session.hpp`, `cpp/tests/test_decomp_session_native.cpp`（追加のみ） |
| W4b | `cpp/src/decompiler/ir/ir_decompile.{hpp,cpp}`（W3c の後なので重ならない）, `cpp/tests/test_ir_decompile_native.cpp`（追加のみ） |
| W4c | `cpp/src/decompiler/user_context.{hpp,cpp}`, 新規 `cpp/tests/test_user_context_session_native.cpp` |
| W5b | 新規 `tools/decompiler/ir-quality-compare.mjs`, 新規 `tests/decompiler/ir-quality-compare.test.mjs` |
| D8 | `cpp/include/hex_deobf.hpp`, `js/analysis/**/mini-arm64-emu.js`（コメントだけ）, `cpp/tests/test_mini_arm64_emu_native.cpp` |
| AUD-C | 新規 `tools/validation/no-silent-catch.mjs`, 新規 `tools/validation/silent-catch-baseline.json`, 新規 `tests/validation/no-silent-catch.test.mjs`（`tests/validation/` は新しいディレクトリ）, `package.json`（`scripts` に 1 行） |
| AUD-D | `js/app.js`（1405〜1440 行の範囲だけ）, 新規または既存の `tests/` の 1 ファイル |
| P66-prep | `js/decompile.js`, 新規 `tests/decompiler/decompile-engine-field.test.mjs` |
| 親だけ | `cpp/src/engine_runtime.cpp`, `scripts/build-wasm.mjs`, `wasm/*`, `js/core/hex-engine-wasm.js`（生成物）, `userscript/*`, `tools/validation/mutable-globals-baseline.json`, `docs/ARCH_CONSOLIDATION_LEDGER.md`, `tests/fixtures/decomp-golden/manifest.json` |

### 0.3 あなたの Phase 6 作業との重なり（先に決めること）

あなたは別の場所で、shadow 45/45・IR Primary Cutover・旧パス／T0／`arm64_general_emit.cpp` の退役をやっている。次の作業はそれと**同じファイルか同じ意味**を触るので、この文書では「保留」にしてある。

- **W5（shadow v2）**: `ir_shadow.{hpp,cpp}` と `golden-snapshot.mjs`。あなたの「shadow 45/45」と同じ場所。
- **W6・P6-0 以降**: 本番フラグ（`hex-engine-bridge.js:5517`）と採用経路（`engine_runtime.cpp`）。あなたの Cutover と同じ場所。

大事な点: **今の shadow の「成功」は decode と CFG だけ**（設計 v2 D3）。45/45 でも、IR から C が出せるという意味ではない。Cutover の前に、W3（SSA → 型 → C の経路）が無いと、カットオーバー先が無い。だから順番は「W3 → shadow を W3 の経路で測る（W5）→ Cutover」にする。

### 0.4 Gemini への渡し方

1. 下の §1「共通ヘッダ」をそのまま先頭に付ける。
2. その後に §2 の作業書を 1 つだけ付ける。
3. 返ってきたら §3 の「親の確認」を必ずやる（Gemini の報告だけで完了にしない）。

---

## 1. 共通ヘッダ（全作業の先頭に貼る）

```text
あなたは rhgrive3/hex-ida の C++20/WASM デコンパイラの実装者です。1 つの作業だけをします。

[作業場所]
- 作業ブランチ: 親が指示したブランチ（例: p5w/<作業名>）。ベースは ccr-e941caf3-t2yv1z。
- push しない。main に触らない。PR を作らない。
- 終わったら 1 つ以上のコミットにして、コミット SHA を報告する。

[必ず守ること]
1. 「触ってよいファイル」以外は変更しない。必要なら変更せずに報告する。
2. 次は絶対に変更しない（親だけが変更する）:
   cpp/src/engine_runtime.cpp, scripts/build-wasm.mjs, wasm/*, js/core/hex-engine-wasm.js,
   userscript/*, tools/validation/mutable-globals-baseline.json, docs/ARCH_CONSOLIDATION_LEDGER.md,
   tests/fixtures/decomp-golden/manifest.json
3. scripts/build-wasm.mjs を実行しない（生成物が変わる）。
4. テスト・検証・閾値を弱めない、消さない、skip しない。既存テストの期待値を変えるときは、
   なぜ前の期待値が間違いだったかを報告に 1 文で書く。
5. C++ は freestanding（libc++ / new / 例外 / std:: コンテナ / 浮動小数点のホスト演算なし）。
   メモリは hex::Arena から。名前空間の外に可変グローバル変数を足さない
   （tools/validation/no-mutable-globals.mjs のラチェットに引っかかる）。
6. 決定性: 時間（Date.now / performance.now / clock）で処理を止めない。止めるのは作業量（ステップ数）。
   同じ入力なら、何回走らせても出力のバイトが同じこと。
7. 事実を作らない（G9）: 分からないものは UNKNOWN / partial / 理由コード。推測で埋めない。
8. 呼び出しをまたいで caller-saved レジスタ（x0-x17, x30, v0-v7, v16-v31, NZCV）の値を
   使い回さない（G14）。W1 の OP_CALL_CLOBBER がその値を表す。

[テストの回し方]
- C++: node scripts/run-cpp-native-tests.mjs --filter <名前の一部>   （最後に全体: node scripts/run-cpp-native-tests.mjs）
- 新しい C++ テストは cpp/tests/test_*_native.cpp に置けば自動で拾われる。
- JS: node --test <ファイル>
- 大きいスイートは node scripts/run-quiet-command.mjs --label <名前> -- <コマンド> で回す（出力が短くなる）。
- ASan/UBSan（--sanitize）はこの環境では動かないことがある。動かなければ「環境で不可」と報告する（CI で親が確認する）。

[報告の形（この順で、短く）]
1. コミット SHA とブランチ名
2. 変更したファイルの一覧
3. 走らせたテストのコマンドと結果（合格数 / 全体）
4. 仕様と違うことをした所と理由
5. わかっている不足（あれば）
```

---

## 2. 作業書

### W3a. 呼び出しの引数を DCE から守る

**なぜ**: W2a の `SsaCallRegSnapshot`（呼び出し直前のレジスタの値）は「使用」として数えない。だから、プロトタイプで x3 や v0 を引数に使う呼び出しでも、DCE（使われない値を消す処理, `ir_ssa.cpp` の `// 3. Side-effect-aware Dead-Code Elimination`）がその値を `dead` にしてしまう。C の出力でその値を引数に出すと、消えた値を参照することになる。

**触ってよいファイル**: 0.2 の表の W3a。

**仕様**
1. `ir_ssa.hpp` の `SsaBuildOptions` に追加（既存のフィールドの順番は変えない。末尾に足す）:
   ```cpp
   // W3a: which pre-call registers are real call arguments and must stay live through DCE.
   // Bits 0..8 = x0..x8 (x8 = indirect result / sret), bits 16..23 = v0..v7.
   // Called once per OP_CALL / OP_ICALL with a snapshot; target = 0 for OP_ICALL.
   // null (default) = old behavior (snapshots are not roots).
   using SsaCallArgRootFn = uint32_t (*)(void* user, uint32_t call_inst_id, uint64_t target);
   SsaCallArgRootFn call_arg_roots = nullptr;
   void* call_arg_roots_user = nullptr;
   ```
2. `build_arm64_ssa` で、`opts` の 2 つの値を `SsaFunction` に写す（`SsaFunction` に同名のフィールド 2 つを足す）。`optimize_arm64_ssa` は `SsaFunction` だけを受け取るので、そこから読む。
3. DCE の根（root）を作る所（`fn.terms[b].val` と副作用命令を `mark_live` している所）の直後に:
   - `fn.call_arg_roots != nullptr` なら、`fn.call_snaps[0..num_call_snaps)` の各スナップショット `sn` について、`sn.call_inst` が到達可能なブロックにあり `dead == 0` のときだけ、`mask = fn.call_arg_roots(user, sn.call_inst, target)` を呼ぶ。`target` は `fn.insts[sn.call_inst].op == OP_CALL` なら `.imm`、それ以外は 0。
   - `mask` のビット i（0..8）が立っていれば `mark_live(sn.gp[i])`、ビット 16+j（j = 0..7）なら `mark_live(sn.vec[j])`。
   - ここで使う `sn.gp[]` / `sn.vec[]` は、そのラウンドの先頭で `resolve()` 済みの値（既にある 2661 行付近の処理）。順番を変えない。
4. 最適化の各ラウンドで同じことをする（DCE はループの中にある）。コールバックは同じ入力に同じ値を返す前提（純粋関数）。何回呼ばれてもよい。
5. `call_arg_roots == nullptr` のときは、今と 1 ビットも同じ結果になること。

**テスト**（新規 `test_ir_ssa_call_roots_native.cpp`）
- `mov x3, #7; bl f; ret`（x3 を使う命令は無い）: コールバックなしでは `#7` の値が `dead`。マスク `1<<3` を返すコールバックありでは `dead == 0`。
- `fmov d0, #1.0; bl f; ret`: マスク `1<<16` で v0 の値が生きる。
- 生かした値の元（例: `add x3, x1, #1` の `x1` のパラメータ）も生きる（ワークリストで伝わる）。
- `blr x9` の呼び出しで、コールバックの `target` が 0 で呼ばれる。
- コールバックなしの結果が、変更前と同じ（既存の `test_ir_ssa*` が全部合格すること＋同じ入力の `num_insts` / 各 `dead` / `use_count` を比べるテスト 1 つ）。
- 2 回走らせて同じ。

**受け入れ**
```sh
node scripts/run-cpp-native-tests.mjs --filter "ir_ssa"
node scripts/run-cpp-native-tests.mjs
```

**落とし穴**
- `use_count` の再計算（DCE の後）はスナップショットを数えない。今のままでよい（「使用」ではなく「根」として扱うだけ）。
- テイルコール（`OP_TAILCALL`）にはスナップショットが無い。触らない。

---

### W3b. C 出力に型と呼び出し ABI を入れる

**なぜ**: `run_ir_c_backend`（`ir_c_backend.cpp`）は今、型を命令の幅とレジスタの種類だけで決め（`ctype_from_ir_inst`）、呼び出しの引数は `src0..src2`（x0〜x2 だけ）から作る（`build_call_expr`）。W2 で作った型（`IrTypeMap`）と呼び出しの結び付け（`SsaCallAbiTable`）を使っていない。

**触ってよいファイル**: 0.2 の表の W3b。

**仕様**
1. 新規 `ir_ctype_bridge.{hpp,cpp}`:
   ```cpp
   namespace hex::decompiler::ir {
   // IrType (W2 type lattice) -> CType (C AST). Strings are cloned into `builder`'s arena.
   // UNKNOWN -> CType::unknown(). Never invents a struct name or a signedness.
   CType ctype_from_ir_type(CAstBuilder& builder, const IrType& t);
   }
   ```
   対応表（これ以外は `CType::unknown()`）:
   - 符号付き整数 → `CType::i(bits)`、符号なし → `CType::u(bits)`（bits は 8/16/32/64 だけ。それ以外は unknown）
   - float 32 → `CType::f(32)`、double → `CType::f(64)`
   - ポインタ: `ptr_depth` 回 `CType::ptr_to` を重ねる。指す先は `name_len > 0` なら `CType::custom(name)`、無ければ `void`。
   - 関数型 → `void *` ではなく、関数ポインタを表す既存の手段が `c_ast.hpp` にあればそれ、無ければ `CType::ptr_to(CType::void_t())`。
   - `struct_offset` 型（構造体のオフセット）→ その位置のフィールドの型が分かれば（`bit_width > 0`）その幅の整数、無ければ unknown。
   - `is_const` を写す。
   `TypeKind` の値の一覧は `ir_type_env.hpp` の `enum TypeKind` を見ること。全部の値を switch で扱い、`default` で unknown にする。
2. `IrCBackendInput` に追加（末尾、既定値は nullptr）:
   ```cpp
   const IrTypeMap* types = nullptr;              // W2b: value id -> IrType (value ids = inst ids)
   const SsaCallAbiTable* call_abi = nullptr;     // W2a: per-call argument / return bindings
   ```
   `#include "decompiler/ir/ir_types.hpp"` と `"decompiler/ir/ir_ssa_call_abi.hpp"` を足す。
3. 型の決め方（`ctype_from_ir_inst` を呼んでいる所すべて）: `types` があり、その値の型が UNKNOWN でなければ `ctype_from_ir_type`。UNKNOWN なら今までどおり `ctype_from_ir_inst`。**今までの挙動を消さない**（`types == nullptr` のとき出力が 1 バイトも変わらないこと）。
4. 呼び出しの引数（`build_call_expr`）:
   - `call_abi` があり、その呼び出しの `SsaCallSite` が `has_proto == true` なら、`arg_value_ids[0..arg_count)` を順に引数にする。`kNoVal` の引数は、`/* unbound */` を表す変数（`make_var("?", ...)` のような、既存の「不明」表現があればそれ）を出し、結果の `partial_call_count` を 1 増やす。
   - 複数レジスタの引数（HFA など、`abi.args[i].reg_count > 1`）は、最初のピース（`arg_value_ids[i]`）だけを出す。ピースを束ねる表現は今は作らない（報告に書く）。
   - `has_proto == false` なら、今までどおり（`src0..src2` と phi_args）。そして `guessed_call_count` を 1 増やす。
   - 戻り値の型: `has_proto` で戻り値があれば `ctype_from_ir_type` か ABI の戻り値の種類から。無ければ今までどおり。
   - ObjC の分岐（`lc->kind == CALL_KIND_OBJC_*`）は変えない。
5. `IrCBackendResult` に追加: `uint32_t partial_call_count`, `uint32_t guessed_call_count`, `uint32_t typed_value_count`（`types` から型を取れた値の数）。
6. `SsaCallSite` の探し方: `call_abi->sites` は命令 id の順（W2a の契約）。二分探索で探す。

**テスト**
- `test_ir_ctype_bridge_native.cpp`: 対応表の各行に 1 つ以上。UNKNOWN と未対応の幅は unknown になる。
- `test_ir_c_backend_native.cpp` に追加:
  - `types` も `call_abi` も無いとき、既存のどれか 3 つの入力の出力テキストが変更前と同じ（変更前の出力を文字列でテストに埋める）。
  - プロトタイプ `void f(int64_t, int64_t, int64_t, int64_t)` の呼び出しで、4 つの引数が出る（今は 3 つしか出ない）。
  - プロトタイプ `double g(double)` の呼び出しで、引数が v0 の値、戻り値の型が `double`。
  - プロトタイプなしの呼び出しで `guessed_call_count == 1`。
  - 型マップで `int32_t *` の値の宣言が `int32_t *` になる。

**受け入れ**
```sh
node scripts/run-cpp-native-tests.mjs --filter "c_backend|ctype_bridge|c_printer|ir_structurer"
node scripts/run-cpp-native-tests.mjs
```

**落とし穴**
- `IrTypeMap` の値 id は SSA の命令 id（W2b の契約）。PHI も命令 id。
- `SsaCallSite` を作るのは W3c の役目。W3b のテストでは、テスト内で `build_and_optimize_arm64_ssa` → `materialize_ssa_call_sites` を呼んで作る（W2a のテスト `test_ir_ssa_call_abi_native.cpp` の `build()` 関数がお手本）。

---

### W3c. 入口 `decompile_arm64_ir_v2`（W3a と W3b の後）

**なぜ**: SSA → 呼び出し ABI → 型 → C を 1 本の関数でつなぐ。まだ本番の採用経路には入れない（テストと、後で shadow から呼ぶだけ）。

**触ってよいファイル**: 0.2 の表の W3c。

**仕様**
1. 新規 `ir_decompile.hpp`:
   ```cpp
   namespace hex::decompiler::ir {
   enum IrV2Stage : uint8_t {
     IRV2_OK = 0, IRV2_DECODE = 1, IRV2_CFG = 2, IRV2_SSA = 3, IRV2_CALL_ABI = 4,
     IRV2_TYPES = 5, IRV2_STRUCTURE = 6, IRV2_PRINT = 7, IRV2_BUDGET = 8, IRV2_OOM = 9,
   };
   struct IrV2Inputs {
     const uint32_t* words; uint32_t word_count; uint64_t base_addr;
     const char* name; uint32_t name_len;
     hex::abi::Arm64AbiVariant abi_variant;          // DARWIN_ARM64 など
     bool swift_abi;
     const SsaCallProtoLookup* protos;               // null 可
     const char* const* (*callee_name)(void* user, uint64_t target); // null 可（後述）
     void* callee_name_user;
     const TilSymbolTable* til_syms;                 // null 可
     const hex::decompiler::UserDecompileContext* user_ctx; // null 可
     TypeEnv* type_env;                              // null 可（null なら空の TypeEnv を内部で作る）
   };
   struct IrV2Result {
     HexStatus status; IrV2Stage failed_stage;
     const char* text; uint32_t text_len;
     const HexLineMapEntry* linemap; uint32_t linemap_count;
     uint32_t partial_call_count, guessed_call_count, unknown_type_count;
     uint32_t goto_count, cast_count, line_count;
     bool user_ctx_applied;
   };
   HexStatus decompile_arm64_ir_v2(hex::Arena& out_arena, hex::Arena& scratch_arena,
                                   const IrV2Inputs& in, IrV2Result* out);
   }
   ```
   `callee_name` の形がうまく書けない場合は、`const char* (*)(void*, uint64_t, uint32_t* out_len)` に変えてよい（報告に書く）。
2. 入口の確認: `words == nullptr` か `word_count == 0` → `HEX_ERR_INVALID_ARG`, `IRV2_DECODE`。`word_count > 8192`（本番の上限と同じ）→ `HEX_ERR_RESOURCE_LIMIT`, `IRV2_BUDGET`。`build_arm64_ssa` 自体には語数の上限が無いので、ここで必ず止める。
3. 段（この順。各段で失敗したら `failed_stage` にその段を入れて返す。途中まででも結果を壊さない）:
   1. `build_and_optimize_arm64_ssa`（`SsaBuildOptions`: `darwin_abi = (abi_variant == DARWIN_ARM64)`, `is_swift_abi = swift_abi`, `call_arg_roots` = 下の 3 のコールバック）。`HEX_ERR_OOM` → `IRV2_OOM`、その他の失敗 → `IRV2_SSA`。
   2. `materialize_ssa_call_sites(fn, abi_variant, protos, scratch, &table)` → 失敗は `IRV2_CALL_ABI`。
   3. `call_arg_roots` コールバックの中身: `protos` でプロトタイプを引き、`hex::decomp::ir::materialize_call_abi`（W2a と同じ分類器）で引数のレジスタを出し、x0..x8 / v0..v7 のビットを立てる。プロトタイプが無ければ 0（何も生かさない）。分類の結果はキャッシュしなくてよい（決定的なら何回呼んでもよい）。
   4. `build_type_call_site_meta(table, callee_names, metas, cap)` で `TypePropConfig::call_sites` を作る。**プロトタイプのある呼び出しは必ずここに入れる**（W2b の `collect_call_args` は、meta が無いと x0..x2 を引数とみなす。浮動小数点の引数で間違う）。
   5. `propagate_ssa_types(fn, env, out_arena, scratch, &types, &cfg, &stats)`。`HEX_ERR_RESOURCE_LIMIT` は失敗にしない（部分的な型で続け、`unknown_type_count` に数える）。`HEX_ERR_OOM` → `IRV2_OOM`。
   6. `run_ir_c_backend(out_arena, input, config)`。`input.insts = fn.insts`, `io_inst_count = &fn.num_insts`, `inst_cap = fn.inst_cap`, `phi_args`, `block_terms = fn.terms`, `block_count = fn.num_blocks`, `block_addrs = fn.blk_addr`, `types = &types`, `call_abi = &table`, `user_ctx`, `til_syms`。`ret_type` は `user_ctx` に無ければ、`fn.has_ret_val` と `fn.ret_width` から（無ければ `void`）。`res.arena_oom` → `IRV2_OOM`、`!res.structurer.ok` → `IRV2_STRUCTURE`、`!res.printed.ok` → `IRV2_PRINT`。
4. テキストの後処理（`ida_style_pipeline` など）は通さない。`maybe_apply_user_ctx_to_arm64_output()` は呼ばない（user_context は C AST の段で入る。二重適用しない）。
5. `goto_count` は `res.structurer.num_goto`。`cast_count` は C AST のキャストノードの数（数える関数が無ければ AST を一回たどって数える小さな関数を足す）。`line_count` は `res.printed.line_count`。
6. 同じ入力で 2 回呼んで、テキストと linemap がバイト一致すること。

**テスト**（新規 `test_ir_decompile_native.cpp`）
- `mov w0,#42; ret` → `return 42;` を含む C が出る。
- `mov x1,#5; bl f; add x0,x0,x1; ret`（プロトタイプなし）→ 出力に `5` を `add` の相手として使っていない（W1 の clobber が効いている。G14）。
- `double g(double)` のプロトタイプ付きで `fmov d0,#1.0; bl g; ret` → `g(1.0)` のような呼び出しが出る（引数が 1 つ、v0 の値）。
- 8193 語の入力 → `HEX_ERR_RESOURCE_LIMIT` と `IRV2_BUDGET`。空の入力 → `HEX_ERR_INVALID_ARG`。黙って空を返さない。
- out_arena を 1 KiB にする → `IRV2_OOM`。
- 2 回呼んでバイト一致。

**受け入れ**
```sh
node scripts/run-cpp-native-tests.mjs --filter "ir_decompile"
node scripts/run-cpp-native-tests.mjs
```

**落とし穴**
- `ir_ssa_call_abi.hpp` の `namespace hex::decomp::ir`（ABI 側）と `hex::decompiler::ir`（SSA 側）は別。
- 新しい .cpp は `scripts/build-wasm.mjs` に入れない（親が W3-INT で入れる）。ネイティブテストのランナーは `cpp/src` を自動で拾う。

---

### W3d. golden 45 関数での e2e テスト（W3c の後）

**触ってよいファイル**: 0.2 の表の W3d。

**仕様**
1. `tools/decompiler/gen-golden-ir-vectors.mjs`: `tests/fixtures/decomp-golden/manifest.json` の `functions[]`（各要素に `id`, `name`, `base`, `words_hex`）から、C++ の配列を書いた `cpp/tests/golden_ir_vectors.inc` を作る。`--check` を付けると、ファイルが最新かどうかだけを確かめて、違えば終了コード 1。出力は決定的（manifest の順番どおり）。
2. `test_ir_decompile_e2e_native.cpp`: `.inc` の全関数について `decompile_arm64_ir_v2` を呼ぶ。
   - (a) `IRV2_OK` か、`failed_stage != IRV2_OK` の理由付き失敗のどちらか。`status == HEX_OK` なのにテキストが空、は失敗とする。
   - (b) 2 回呼んでバイト一致。
   - (c) G14: 出力テキストの各呼び出しの後で、呼び出しの前に定数を入れた caller-saved レジスタの定数が、そのまま使われていないこと。テキストで判定しにくいので、SSA 側で確かめる: `build_and_optimize_arm64_ssa` の結果で、各 `OP_CALL` の後のブロック内命令の `src0..src2` が、その呼び出しより前に定義された caller-saved の値を直接指していない（`OP_CALL_CLOBBER` を経由している）こと。
   - 最後に、合計の数（成功・段ごとの失敗）を 1 行で出す（`[e2e] ok=NN fail_ssa=.. ...`）。数の下限は書かない（測定のため）。
3. このテストは CI でも回る。時間は 45 関数で数秒以内のこと。

**受け入れ**
```sh
node tools/decompiler/gen-golden-ir-vectors.mjs --check
node scripts/run-cpp-native-tests.mjs --filter "ir_decompile_e2e"
```

---

### W3-INT（親だけ。W3a〜d の後）= W7 を含む

1. `scripts/build-wasm.mjs` の `HEX_ENGINE_CPP_SRCS` に `ir_ssa_call_abi.cpp`, `ir_ssa_types.cpp`, `ir_ctype_bridge.cpp`, `ir_decompile.cpp` を足す。
2. どこからも呼ばないと `--gc-sections` で消えるので、W5 か P6-1 まで WASM のサイズは変わらない。消えずに入っていることを確かめるために、テスト用の export `hex_engine_decompile_arm64_ir_v2_probe(words, n, base) -> IrV2Stage` を **`engine_runtime.cpp` に** 足すかどうかを決める（足すとサイズが増え、W7 で測れる。足さないなら W7 は「0 B、配線は W5」と台帳に書く）。
3. `hex_engine_decompile_get_emitter_id()` を `engine_runtime.cpp` に足す。今は常に 0（採用経路は変えていない）。`DecompResult` に `uint8_t emitter_id` を足すのは P6-1 で。
4. `node scripts/build-wasm.mjs`（`wasm-opt` が要る。この作業環境には無い）→ `node tools/decompiler/golden-snapshot.mjs --verify`（バイト一致）→ `node tools/validation/no-mutable-globals.mjs` → `npm run check`（quiet）。
5. raw / gzip のサイズを台帳に書く（W7）。gzip が 1.40 MiB を超えたら設計 v2 W7 のとおり。
6. CI: `cpp-native-tests.yml`（sanitize 込み）と `invariant-gates.yml`（`inputs[sha]` に exact SHA）を dispatch。

---

### W4a. DecompSession の TilView と ABI を本物にする

**触ってよいファイル**: 0.2 の表の W4a。

**仕様**
1. `decomp_session.hpp` の仮の `struct TilView { const void* opaque; uint32_t mounted_slot_mask; }`（`hex::decompiler::TilView`）を消し、本物の `hex::til::TilView`（`cpp/src/analysis/til_engine.hpp:16`）を使う: `const hex::til::TilView* til = nullptr;`。`#include "analysis/til_engine.hpp"` が重すぎる（循環 include になる）なら前方宣言にする。
2. `AbiProfile` に `hex::abi::Arm64AbiVariant variant` と `bool swift_abi` を足す。`target_kind` は残す（互換）。`target_kind` から `variant` を作る小さな関数 `inline hex::abi::Arm64AbiVariant abi_variant_of(const AbiProfile*)` を足す（null → AAPCS64）。
3. 既存の利用者（`grep -rn "TilView\|AbiProfile" cpp/src`）がコンパイルできること。`engine_runtime.cpp` を変える必要が出たら、変えずに「どこをどう変える必要があるか」を報告する（親が直す）。

**テスト**: `test_decomp_session_native.cpp` に、`abi_variant_of` の 3 値と null の場合を足す。全ネイティブテスト合格。

---

### W4b. 作業予算を W3 の全段に通す（W3c の後）

**触ってよいファイル**: 0.2 の表の W4b。

**仕様**
1. `IrV2Inputs` に `hex::decompiler::WorkBudget* budget`（null 可）を足す。
2. 各段の前に `budget->consume(<その段の作業量>)` を呼ぶ。作業量: SSA = 語数、CALL_ABI = 呼び出し数、TYPES = 命令数、STRUCTURE = ブロック数、PRINT = 出力行数の上限。`false` なら `failed_stage = IRV2_BUDGET`, `status = HEX_ERR_RESOURCE_LIMIT`。
3. 型推論の `TypePropConfig::work_budget` と構造化の `StructurerOptions::max_work_steps` を、残りの予算から決める（残りが既定値より小さいときだけ小さくする）。
4. 予算なし（null）のときは W3c と同じ出力。

**テスト**: 予算 1 で `IRV2_BUDGET`。十分な予算と null で同じ出力。予算を少しずつ増やしたとき、失敗する段が SSA → CALL_ABI → … の順に後ろへ動く（少なくとも単調に後ろへ）。

---

### W4c. user_context をセッション所有にする

**触ってよいファイル**: 0.2 の表の W4c。

**仕様**: 設計 v2 W4 の 3 つ目の箇条書きのとおり。v1 export の引数と戻り値、識別子の長さの上限（64 / 128 / 96 / 192）、容量超過のエラーは変えない。既定の領域（今の静的バッファ）は残し、セッションが arena を渡したときだけそちらを使う関数を足す。

**テスト**: 既存の user_context のテストが全部合格。arena 版で、静的バッファの容量を超える数の項目を入れられる。arena が足りないときは明示エラー。

**落とし穴**: 静的バッファを消すと `no-mutable-globals` の数が減る（よいこと）。増やしてはいけない。

---

### W5b. 品質比較ツール（W3c の後。製品コードではない）

**触ってよいファイル**: 0.2 の表の W5b。

**仕様**: `tools/decompiler/ir-quality-compare.mjs <shadow-report.json> <adopted-report.json>`。関数ごとに、goto 数・キャスト数・行数・partial 呼び出し数・UNKNOWN 型の数の差を出し、「IR v2 が悪い関数」の一覧と割合を JSON で出す。入力の形は、`golden-snapshot.mjs --shadow-report` の出力を読んで合わせる（今ある項目だけ使い、無い項目は `null`）。
**テスト**: 小さな JSON 2 つで、差と割合が正しい。項目が無いときに落ちない。

---

### D8. エミュ v2 の小さな穴

**触ってよいファイル**: 0.2 の表の D8。

**仕様**
1. `static_assert(sizeof(HexArm64EmuStateV2) == 0x1350, ...)` を `cpp/include/hex_deobf.hpp` の構造体定義の直後に移す（今は `cpp/tests/test_mini_arm64_emu_native.cpp:26` にだけある。テスト側は残してよい）。
2. JS の WASM 経路（`mini-arm64-emu.js` の v1 状態を使う所）は**変えない**。その場所に「v1 を使う理由」を 1 文のコメントで書く。理由が分からなければ、コメントを書かずに報告する（親が決める）。

---

### AUD-C. 黙って捨てる `catch` が増えない仕組み

**なぜ**: `js/` に空の `catch {}` が約 1,014 個ある（`docs/HEX_PHILOSOPHY_GAP_AUDIT.md` C）。今すぐ全部は直さないが、**増やさない**。

**触ってよいファイル**: 0.2 の表の AUD-C。

**仕様**
1. `tools/validation/no-silent-catch.mjs`: `tools/validation/no-mutable-globals.mjs` と同じ形（ベースライン JSON、`--update` で更新、増えたら終了コード 1、減ったら「ベースラインを更新して」と出して成功）。
2. 「黙って捨てる」の定義: `catch` の本体が空、またはコメントだけ。`js/` の下（`js/vendor/` と生成物を除く）。ファイルごとの数を数える。単純な正規表現では数えない（文字列・テンプレート・コメント・正規表現リテラルの中の `catch {}` を誤って数える）。リポジトリに JS の AST パーサは入っていない（`acorn` 無し。`esbuild` は AST を出さない）ので、それらを飛ばす小さな字句解析を書く。新しい npm パッケージは入れない。
3. `package.json` の `scripts` に `"silent-catch:test": "node tools/validation/no-silent-catch.mjs"` を足す。`check` には**足さない**（親が決める）。

**テスト**: 空の catch / コメントだけの catch / 中身ありの catch / 文字列の中の `catch {}` を区別できる。

---

### AUD-D. 64 MiB を超えるファイルで ObjC メソッド復元が黙って止まる

**触ってよいファイル**: 0.2 の表の AUD-D。

**仕様**: `js/app.js` の `file.size <= 64 * 1024 * 1024` の条件（1412 行付近）に `else` を足し、飛ばしたことを理由コード付きで記録する。記録には `js/core/wasm-telemetry.js:19` の `recordFallback(reasonCode)` を import して使う（新しい仕組みは作らない）。理由コードは `objc_method_recovery:skipped_file_too_large`。UI に出す仕組みが既にあればそれも使う。範囲読み出しへの切り替えはしない（別の作業）。

**テスト**: 64 MiB を超える大きさを返す偽の `file` で、理由コードが記録される。

---

### P66-prep. デコンパイル結果にエンジン名と理由を付ける（JS フォールバックはまだ消さない）

**なぜ**: 決定 A（設計 v2 P6-6）の準備。どの結果がどのエンジンから出たかを、まず見えるようにする。

**触ってよいファイル**: 0.2 の表の P66-prep。

**仕様**
1. `js/decompile.js` の `decompile()` の戻り値に、必ず `engine` を付ける: `'wasm'`（`tryWasmDecompile` の結果）、`'js'`（`baseDecompile` の結果）、`'canonical'`（`canonicalSnapshot`）。
2. `'js'` のときは `fallbackReason` も付ける。値は、`tryWasmDecompile` の中で今 `recordFallback('decompile:<理由>')` に渡している `<理由>` と同じもの（`wasm_disabled`, `wasm_unavailable`, `missing_arm64_words` など）。`tryWasmDecompile` が理由を返せるように、内部で最後の理由を返す形にする（グローバル変数を使わない）。
3. ファイルの先頭のコメント「telemetry only, never published in the DTO」と矛盾するので、コメントも直す。DTO（UI に渡す形）に `engine` が出ることで壊れるテストがあれば、そのテストの期待値に `engine` を足す（消さない）。
4. 挙動（どのエンジンを使うか）は変えない。

**テスト**: 3 つの経路それぞれで `engine` が正しい。WASM が使えないときに `fallbackReason === 'wasm_unavailable'`。

**受け入れ**
```sh
node --test tests/decompiler/decompile-engine-field.test.mjs
node scripts/run-quiet-command.mjs --label test -- npm test
```

---

### 保留: W5（shadow v2）, W6（コーパスと本番フラグ）, P6-0 以降

0.3 のとおり、あなたの Phase 6 作業と同じ場所を触る。作業書は、あなたがどちらに寄せるか決めてから書く。決めるときの材料:
- W5 の中身は設計 v2 §4 W5 のまま使える。ただし「W3c の `decompile_arm64_ir_v2` を最後まで走らせる」に変える（そのための入口が W3c でできる）。
- W6 の CI ワークフローは `rhgrive3/actions` 側に置く案がある。このセッションの GitHub の権限は `rhgrive3/hex-ida` だけなので、`rhgrive3/actions` の変更はこのセッションからはできない。

---

## 3. 親の確認（Gemini から返ってきたら毎回）

1. `git diff --stat <base>..<sha>` で、触ってよいファイルだけが変わっているか。
2. 関数を「移しただけ」と言う所は、消した行が全部新しい場所にあるか（W2b のときと同じ確認）。
3. 新しいグローバル変数が無いか: `node tools/validation/no-mutable-globals.mjs`。
4. 自分で `node scripts/run-cpp-native-tests.mjs` を回す（全体）。
5. 仕様の「今までと 1 バイトも同じ」の項目は、自分で 1 つ選んで比べる。
6. cherry-pick → 全テスト → push → CI dispatch（sanitize は CI で）。

---

## 4. W1/W2 の実装で分かったこと（作業書に入れた理由）

- SSA の呼び出し命令は x0〜x2 しか持たない（`ir_ssa.cpp` の `DEC_BL`）。引数の本当の値は W2a のスナップショットから取る → W3b。
- スナップショットは「使用」ではない → DCE で消える → W3a。
- W2b の型推論は、呼び出しの meta が無いと x0〜x2 を引数とみなす → W3c で、プロトタイプのある呼び出しは必ず meta を渡す。
- W2a は v0〜v7 も W1 の clobber 値で結ぶ。だから、前の呼び出しの後の v0 は新しい値。古い値を使うテストは間違い（W2a の統合で 1 件直した）。
- 浮動小数点の戻り値（v0）には、まだ型が付かない（`TERM_RET` が x0 しか持たない）。W3c では `ret_type` を関数のプロトタイプから決めることで回避する。
- グローバル変数の TIL 型を引く API が無い。`OP_ADDR_GLOBAL` はただのポインタ。W3 の範囲外。
