---
files:
  - "cpp/src/decompiler/ir/*.cpp"
  - "cpp/src/decompiler/ir/*.hpp"
  - "cpp/src/decompiler/ir_optimizer.cpp"
---

# ARM64 命令の IR 化は、意味論を完全にモデル化できない形を fail-closed で拒否する

`arm64_decode.cpp` でデコードを受け付け、`ir_ssa.cpp` で SSA に落とす命令は、その命令が実際に読む値・書く値・副作用を**すべて** IR に表現しなければなりません。表現できない形（追加の入力、複数の出力、書き戻し、メモリ副作用など）は、部分的にモデル化して出力するのではなく、デコード時に除外するか `HEX_ERR_UNSUPPORTED` を返してください。部分的なモデル化は、後続の DCE・定数伝播・C バックエンドを経て「もっともらしいが誤った C」になり、テストでも気付きにくいためです。

## 違反となる変更

- デコードマスクが広く、意味論の異なる命令まで同じ経路に入れる。例: AdvSIMD three-same のマスクで `BSL`/`BIT`/`BIF` を受け付けるが、これらが読む旧 `Vd` を入力にしない。
- 命令の一部の出力だけを書き込む。例: `LD1`〜`LD4` の複数レジスタ形式で `Vd` だけ更新する、ポストインデックス形式で `Rn` の書き戻しを省く、一般 `INS` で GPR 入力や旧レーン値を読まない。
- 区別に必要な情報を IR に残さない。例: `OP_NEON_INTRINSIC` に `subop` を設定せず、`EXT` と `LD1` が区別できない。
- メモリや状態を変更する新しい op / 新しい `subop` を追加したが、`ir_ssa.cpp` と `ir_c_backend.cpp` の `ir_op_has_side_effect`、および `ir_optimizer.cpp` の liveness/DCE がそれを副作用・使用として扱わない（最後のストアや、`HEX_IR_OP_NOP` の引数継続チェーンに置いた 4 番目以降の呼び出し引数が DCE で消える）。
- 呼び出し引数・スタック引数を、幅やオフセットが完全一致しないまま一部の値で束縛する（128 ビット値や集約体の一部だけを渡す）。
- 未知・未対応のケースを `default:` で黙って何もしない、または既存の近い命令として扱う。

## 満たす変更

- 受け付ける形をビットパターンで狭め、それ以外は `DEC_NEON_OPAQUE` などに残して SSA で `HEX_ERR_UNSUPPORTED` を返す。
- 読むレジスタ（暗黙の旧値を含む）、書くレジスタ（書き戻しを含む）、必要なメモリ依存・状態遷移を IR に反映する。読み取り（例: LD1）は現在の `mem_token` への依存を表し、書き込み（例: ST1）は必要な依存に加えて新しいメモリ状態を定義する。読み取りだけの操作に一律に新しいトークン定義を要求しない。
- 新しい op / subop の到達可能な消費側（SSA、C バックエンド、optimizer の使用追跡・liveness/DCE など）を確認し、実際の副作用・依存を正しく扱うために必要な箇所を同じ変更で更新する。
- 新しく受け付ける形ごとに、`cpp/tests/` に「正しく変換される」テストと「隣接する未対応形が `HEX_ERR_UNSUPPORTED` になる」テストを追加する。

## 例

誤り（SSA 側で未対応の BSL/BIT/BIF を成功扱いし、旧 `Vd` を読まない架空の実装）:

```cpp
case DEC_NEON_OPAQUE: {
  // 誤り: subop == 0 を含む全形式を Vn/Vm の二入力だけで lift する。
  // BSL/BIT/BIF に必要な旧 Vd が欠落したまま IR を生成してしまう。
  emitTwoInputVectorOp(d.vn, d.vm, d.vd); // 説明用の擬似コード
  break;
}
```

広いデコードマスク `(w & 0x9F200400u) == 0x0E200400u` で `DEC_NEON_OPAQUE` / `subop=0` として認識し、SSA 側で `HEX_ERR_UNSUPPORTED` を返す現行の拒否経路は正しい。安全なデコード認識自体を削除する必要はない。

正しい（モデル化できる形だけを受け付け、残りは fail-closed）:

```cpp
case DEC_NEON_OPAQUE: {
  if (d.subop == 1u) { /* 単一レジスタ・非ポストインデックス ST1 のみ */ ...; break; }
  if (d.subop == 2u) { /* 単一レジスタ・非ポストインデックス LD1 のみ */ ...; break; }
  return HEX_ERR_UNSUPPORTED;
}
```

推測で値を補うより、未対応として扱う方が安全です。fail-closed にした形は、変更の説明かテストで明示してください。
