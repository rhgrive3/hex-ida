# ARM64 ISA の独立受け入れ

```bash
node --test tools/validation/migration-acceptance/isa.test.mjs
HEX_ACCEPTANCE_ROOT=/path/to/candidate node --test tools/validation/migration-acceptance/isa.test.mjs
```

実行には Node と C11 コンパイラが必要です。既定は `cc` で、`CC` に実行ファイルを指定できます。候補の ARM64 Architecture Plugin、Semantic IR/SSA、配布用 JS ローダーからロードした実 WASM export を呼びます。出力された C を一時ディレクトリでコンパイルして実行し、ISA から求めた結果と照合します。命令語の矛盾には人工的なデコードレコードを使用し、プラグイン境界での扱いを検証します。

| 条件 | 最小入力と合格条件 | main の実測 | 修正候補 |
|---|---|---|---|
| 命令を `exact` とするための命令語の整合性 | 命令語・raw bytes に `RET`（`0xd65f03c0`）、ニーモニック・オペランドに `ADD x0, x1, x2`。不整合として確度を下げるか、実際の `RET` を生成する。整合する ADD と RET は引き続き `exact`。 | 不整合でも `exact`、`fallthrough`、x0 書き込みあり。 | WO‑1。Architecture Plugin の `liftExact` が呼ぶ `liftArm64MachineEffects` と `structuredEncodingFailure`。既存の命令語の扱いは `js/targets/architecture/arm64/encoding-word.js` にある。 |
| NZCV の定義到達と出力への保持 | `CBZ w0` で分岐し、片方は `CMP w1, #0`、もう片方は `CMP w2, #0`。合流した `B.EQ` が両経路の Z 定義を持つ PHI を読む。配布 WASM は候補を受理し、C を実行した4入力で `[1, 2, 2, 1]` を返す。 | JS の Semantic SSA では両定義と合流後の参照が合格。配布 WASM は `HEX_ERR_UNSUPPORTED`（4）、tier −1 で出力なし。 | WO‑1。C++ SSA の NZCV PHI を `fold_nzcv_comparison` は処理対象としていない。`ir_c_backend.cpp` の `build_term_cond` のフォールバックと `phi_copyable`も確認する。 |
| 非順序 FP 比較の C 出力 | `FCMP D0, D1; B.HS` と `FCMP D0, D1; B.LT`。非順序では NZCV=`0011` なので、C を検査する HS と N≠V を検査する LT はいずれも分岐する。順序ありの3条件も比較する。 | tier 13／emitter 0／loss 0。発行された `>=` と `<` は、どちらかの入力が NaN の4呼び出しで期待値 2 に対して 1 を返した。順序ありの6呼び出しは一致。 | WO‑1。`ir_expr_simplify.cpp` の `fold_nzcv_comparison` が `OP_FP_CMP` と `OP_FLAG_SUB` を同じ関係演算に変換する。`ir_c_backend.cpp` の `build_folded_cmp_expr` と併せて比較する。 |

最新 main `64aa023df436f1b17f23596ce0d7fa9d9badede9`、生成更新前の main `c0c2d426c9c731d9a1b7462d38b2cfde69e7ff4c`、#9947 `25b7b6b4e6a9`、#9945 `d70bb0e42faf`、#9950 `0c54527ba4b9` は、いずれも1件合格、3件不合格。Node 24.22.3 と GCC 14.2.0 で測定した。WASM は各候補に含まれるローダーから実行した。#9950 は配布 WASM を更新していないため、実行結果は候補に含まれる既存配布物の証拠。ソースとのバイト照合は配布物の独立受け入れで確認する。

既存の `tests/deep-audit-wasm-10swarm.test.mjs` は近い `FCMP; B.LT` 入力の C11 構文を確認する。`tests/decompiler/semantic-arm64-review-fixes.test.mjs` は JS の FCMP 条件表を確認する。この検証ではネイティブの出力を NaN で実行する。#9945 は整数比較の型と通常の PHI コピー、#9950 は FP select、PHI 一時変数、emitter ID の変更を含む。`arm64-direct-branch-operand-shape.test.mjs` は分岐で命令語とデコード結果の食い違いを検査する。ここでは整数 ADD の `exact` 判定、分岐の NZCV PHI、`FCMP; B.cond` の分岐結果を直接評価する。

最新 main における関連既存テスト4ファイルは15件合格、3件不合格。JS の FCMP 条件表、ARM64 の分岐オペランド、NZCV 効果は合格。既存の FCMP を含む WASM テストは先行する SDIV64 のガードで停止した。ほかの2件は SXTW と JS の `lastCmp` 取消後の出力で失敗した。

ソース上の確認箇所

- [ARM64 effects dispatcher](https://github.com/rhgrive3/hex-ida/blob/64aa023d/js/targets/architecture/arm64/effects/dispatcher.js#L492)
- [C++ SSA のフラグ PHI](https://github.com/rhgrive3/hex-ida/blob/64aa023d/cpp/src/decompiler/ir/ir_ssa.cpp#L992)
- [C++ 比較の折り畳み](https://github.com/rhgrive3/hex-ida/blob/64aa023d/cpp/src/decompiler/ir/ir_expr_simplify.cpp#L810)
- [C++ 分岐条件の C 化](https://github.com/rhgrive3/hex-ida/blob/64aa023d/cpp/src/decompiler/ir/ir_c_backend.cpp#L898)
