# IDA Supremacy Round 18

- **HEAD SHA**: `45649483177444a86e91402f1dce813843d689ad`
- **GitHub Actions Run ID**: `46579920527` (`completed` / `success`)
- **主な変更 (C++20/WASM 中心)**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp` (+ `wasm/hex_engine.wasm`, `js/core/hex-engine-wasm.js` 再ビルド): 32ビット専用レジスタ型付けパス (`gpr_32_only_mask`: 64ビット読み書きなし・read-before-writeなしの `x8..x28` およびリーフ関数非引数 `x1..x7` を `uint32_t xN` 宣言し、32ビットALU・`CMP`/`TST`・`CBZ`/`CBNZ` の冗長な `(uint32_t)` キャストをWASM内で直接除去)
  - `js/core/hex-engine-bridge.js`: `#define global_XXXX` の冗長な外周 `(uint64)` キャストを除去
  - `js/decompiler/ida-style.js`: 1バイト `__hex_global_*_buf` マクロの非デリファレンス `(uintptr_t)` 除去を修正（`loop_break` 2件の `uncompilable_hex` を 0 に解消）、スカラー `uint64` 代入・`return` の冗長 `(uint64)` 除去

## CodeFuse ARM64 (160 cases / 7,744 user functions)

| 指標 | Round 17 | Round 18 | 目標 / IDA基準 | 判定 |
| --- | ---: | ---: | ---: | :---: |
| Cond 1: `completeRate` (全体) | 99.51% (7,706/7,744) | **99.51% (7,706/7,744)** | ≥ 95% | PASS |
| Cond 1: 最小 compiler×opt | 99.46% | **99.46%** | ≥ 90% | PASS |
| Cond 2: `bodyLineRatio` | 1.092x (110,796/101,495) | **1.095x (111,089/101,495)** | ≤ 1.10x | PASS (6連続) |
| Cond 3: `castRatio` | 2.029x (28,741/14,164) | **2.027x (28,708/14,164)** | ≤ 1.30x | FAIL (新記録 -33) |
| Cond 4: `registerLeakLines` | 30,619 (0.808x) | **30,893 (0.816x)** | ≤ 37,872 | PASS |
| Cond 5: `__hex_stack_frame` (非varargs/alloca) | 0 (全38件がalloca/VLA) | **0 (全38件がalloca/VLA)** | 0 | PASS |
| Cond 6: `gotoCount` | 308 (0.957x) | **308 (0.957x)** | ≤ 322 | PASS |
| Cond 7: Differential `match` | 2,799 | 2,774 (`+256 w32`) | ≥ 2,531 | PASS |
| Cond 7: Differential `mismatch` | 28 | 28 | 0 | FAIL |
| Cond 7: `hex_only_crashes` | 11 | 22 | 0 | FAIL |
| Cond 7: `uncompilable_hex` | 2 | **0** | ≤ 5 | PASS |
| Cond 9: `debugRawPtrOff` (`-g`) | 543 funcs / 2,065 sites | 547 funcs / 2,085 sites | 0 | FAIL |
| Cond 12: Mapping symbols | 0 | **0** | 0 | PASS |

## Holdout ARM64 ELF Binaries

| バイナリ | 処理時間 | 関数数 | partial率 | `__hex_state` | Stripped発見率 | 判定 |
| --- | ---: | ---: | ---: | ---: | ---: | :---: |
| `zstd_backend_c.so` (9.90 MB) | **59.81s** | 788 | 10.28% (81/788) | 0 (0.00%) | — | 速度PASS (2連続) / partial FAIL |
| `zstd_backend_c_stripped.so` | **57.10s** | 788 | 12.06% (95/788) | 0 (0.00%) | **100.0%** | 発見率PASS / partial FAIL |
| `brotli.so` (7.18 MB) | **30.24s** | 232 | **9.91% (23/232)** | **0.43% (1/232)** | — | PASS |
| `brotli_stripped.so` | **29.20s** | 232 | **9.91% (23/232)** | **0.43% (1/232)** | **100.0%** | PASS |
| `lz4_frame.so` (2.08 MB) | **20.02s** | 169 | **2.37% (4/169)** | **0.00% (0/169)** | — | PASS |

## 備考・次ラウンド (Round 19) 方針
- `uncompilable_hex` は 0 に完全回復、Cond 11 (速度 ≤ 60s) は 2ラウンド連続 PASS。
- `metrics.mjs` の `CAST_RE` 全件分析により、残存キャスト上位は `(uint32_t *)` (4,831), `(uint32_t)` (3,648), `(uint64 *)` (2,936), `(int32_t)` (2,306), `(uint128 *)` (1,808), `(void *)` (1,546), FP bitcast 4種一括出力 (~1,100) であることを特定。
- Round 19 では **C++20/WASM本体** で (1) FP bitcast ヘルパーのビットマスク個別出力、(2) 均一幅ポインタローカルの型付き配列/ポインタ化 (`*(uint32_t *)(p + 4*k)` → `p[k]`) により `castRatio` の大幅削減を狙う。
