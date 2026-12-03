# WO-1 F 段: 検証器と意味の修正（2026-12-03）

ブランチ `ccr-e941caf3-t2yv1z`。D-1 = F（戻さない）。

## 1. 変えたこと

| 項目 | 変更 | 場所 |
|---|---|---|
| 検証器（WO-1 §5.1-2） | 未対応の op、宣言の無い名前、`?` 引数、代入されない PHI を数える。1 つでもあれば `HEX_ERR_UNSUPPORTED`、段 `IRV2_VALIDATE = 10` | `ir_c_backend.cpp`、`ir_decompile.cpp/.hpp` |
| E1 PHI | out-of-SSA。前のブロックの終わりにコピー。critical edge は新しいブロックに分ける。並列コピーの衝突は `phi_tmp_N` | `ir_c_backend.cpp` Stage 4b |
| E2 SELECT | src0 = フラグ、src1 = 真、src2 = 偽（SSA と同じ）。条件を畳めないときは未対応として数える | `ir_c_backend.cpp`、`ir_expr_simplify.cpp`（FP_SELECT も畳む） |
| E3 default | `default:` は未対応として数える（変数名を返して隠さない） | `ir_c_backend.cpp` |
| E4 FP_MOV | 即値は浮動小数の定数。GP⇔FP はビットを保つ helper 呼び出し | `ir_c_backend.cpp` |
| op の網羅 | ROR、CLZ/CLS、RBIT、REV/REV16/REV32、EXTR、BFM、FABS、FSQRT、FMADD/FMSUB/FNMADD/FNMSUB（`fma`） | `ir_c_backend.cpp` |
| 定数畳み込み | CLS を CLZ として畳んでいた誤りを直した | `ir_ssa.cpp` |
| プロローグ | callee-saved レジスタの退避 store を出さない。呼ばれた側の値は `in_x<N>` 引数 | `ir_c_backend.cpp` |
| スタック | SP が外に出る関数は `uint8_t stack_frame[N]` を宣言し、入口 SP = `stack_frame + N` | `ir_c_backend.cpp` |
| 引数名 | ABI の位置で付ける。x0..x7 → `a1..a8`、v0..v7 → `fa1..fa8` | `ir_naming.cpp` |
| 型の無い構造体 | `a1->field_0x60` をやめ、`*(uint64_t*)((uint8_t*)a1 + 0x60)` を出す | `ir_c_backend.cpp` |
| `void*` の deref | アクセスの型にキャストしてから deref | `ir_c_backend.cpp` |
| void 関数 | `return 値;` を出さない | `ir_c_backend.cpp` |

## 2. 数字（1,077 関数のコーパス、flags=1、ネイティブ実行）

`hex_engine_decompile_arm64` を直接呼んで測った。前 = このブランチの `099d3a085`、後 = この変更。

| | 前 | 後 |
|---|---|---|
| 成功（status 0） | 759 / 1,077（70.5%） | 580 / 1,077（53.9%） |
| 成功 1〜16 語 | 99.1% | 97.9% |
| 成功 17〜64 語 | 97.0% | 63.5% |
| 成功 65〜512 語 | 42.4% | 18.2% |
| 成功のうち `clang -fsyntax-only` が通る | 32（4.2%） | **247（42.6%）** |
| 成功の出力の、宣言の無い名前 | 6,439 | 787（すべて `unk_<addr>` のグローバル） |
| 空のブロックを持つ関数 | 56 | 4 |

- 成功が減ったのは、検証器が壊れた出力を止めたから。止めた関数は JS に切り替わる。「成功」の数は下がったが、出す C は正しくなった。
- OOM（status 2）198 件は前も後も同じ。WO-5 の範囲。

## 2b. main の #9935 との統合

main には同じ F 段の PR #9935 が先に入った。統合では、このブランチの lowering を土台にし、#9935 の API（`ir_c_validate.hpp` の `validate_ir_v2_c_output`、`IrCBackendResult::unhandled_op_count` / `unassigned_phi_count` / `phi_copy_count`、`IrV2Result::validate` / `loss_flags`）とテスト（`test_ir_c_validate_native.cpp`）をそのまま使う。検証器は宣言の無い名前と `?` 引数も数える。

#9935 だけの版で残っていた誤り（統合で直した）:
- 条件分岐の両方の道に PHI のコピーを置いていた（critical edge を分けていない）。
- FNMADD / FNMSUB を FMADD / FMSUB として出していた。REV16 / REV32 を REV として、CLS を CLZ として出していた。
- 宣言の無い名前を検証器が数えていなかった。
- 呼び出しで壊されたレジスタを `__hex_clobber(n)` という引数にしていた。

| 1,077 関数 | main（#9935） | 統合後 |
|---|---|---|
| 成功 | 710（65.9%） | 591（54.9%） |
| 成功のうち clang が通る | 107（15.1%） | **249（42.1%）** |
| 宣言の無い名前 | 3,439 | 822（ほぼ `unk_<addr>`） |

## 3. まだ残っていること

1. アトミック（RMW/CAS）と NEON / SYS / PAC は `__hex_*` の名前付き intrinsic（第 1 引数は sub-op）。意味のある C にはまだしていない。FP_CMP と FLAG_* を畳めない場合は止める。
2. clang のエラーで多いもの: 整数とポインタの変換（型の推定）、`unk_<addr>` の extern 宣言が無い。
3. 本番の WASM（`hex_engine.wasm`）はこのコンテナでは作れない（`wasm-opt` が無い）。generated-train で作り直し、golden の記録（`tests/fixtures/decomp-golden/manifest.json`）を G-GOLDEN の手順（CHANGE.json 付き）で更新する必要がある。
4. G-ORDER の path rule が入ると、`cpp/src/decompiler/**` の PR は WO1-Q が `done` になるまで止まる。この変更の PR には `Phase-override:` の理由か、WO1-Q の完了が必要。
