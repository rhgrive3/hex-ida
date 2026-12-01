# IDA Supremacy Round 19

- **HEAD SHA**: `7ae4e2450565528386484f9bdecd72b7ea9fd169`
- **GitHub Actions Run ID**: `46586081246` (`completed` / `success`)
- **主な変更 (C++20/WASM 中心)**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp` (+ `wasm/hex_engine.wasm`, `js/core/hex-engine-wasm.js` 再ビルド):
    - Round 18 で 15件の SIGSEGV を引き起こした `gpr_32_only_mask` を撤回し `hex_only_crashes = 0`・`bodyLineRatio = 1.092x` を回復
    - 関数本体で実際に使用される FP bitcast ヘルパー (`__hex_u32_to_f32` / `__hex_u64_to_f64` / `__hex_f32_to_u32` / `__hex_f64_to_u64`) のみを in-place で出力する WASM 剪定パスを実装
  - `js/decompiler/ida-style.js`: `foldDwarfPtrParamShadows` を拡張し、`uint64 v = (uintptr_t)p;` シャドウ畳み込み、インデックス付き `*(T *)(p + idx * size)` / `*(T *)(p + (idx << sh))` → `p[idx]`、型付きポインタ引数の冗長 `(void *)` / `(const void *)` 除去を追加

## CodeFuse ARM64 (160 cases / 7,744 user functions)

| 指標 | Round 18 | Round 19 | 目標 / IDA基準 | 判定 |
| --- | ---: | ---: | ---: | :---: |
| Cond 1: `completeRate` (全体) | 99.51% (7,706/7,744) | **99.51% (7,706/7,744)** | ≥ 95% | PASS |
| Cond 1: 最小 compiler×opt | 99.46% | **99.46%** | ≥ 90% | PASS |
| Cond 2: `bodyLineRatio` | 1.095x (111,089/101,495) | **1.092x (110,794/101,495)** | ≤ 1.10x | PASS (7連続) |
| Cond 3: `castRatio` | 2.027x (28,708/14,164) | **1.986x (28,133/14,164)** | ≤ 1.30x | FAIL (初の2.0x突破・新記録 -575) |
| Cond 4: `registerLeakLines` | 30,893 (0.816x) | **30,619 (0.808x)** | ≤ 37,872 | PASS |
| Cond 5: `__hex_stack_frame` (非varargs/alloca) | 0 (全38件がalloca/VLA) | **0 (全38件がalloca/VLA)** | 0 | PASS |
| Cond 6: `gotoCount` | 308 (0.957x) | **308 (0.957x)** | ≤ 322 | PASS |
| Cond 7: Differential `match` | 2,774 | **2,820** (`+259 w32`) | ≥ 2,531 | PASS (歴代最高タイ) |
| Cond 7: Differential `mismatch` | 28 | 27 | 0 | FAIL (停滞: 20件UAF+4件IDA側) |
| Cond 7: `hex_only_crashes` | 22 | **0** | 0 | PASS (完全回復) |
| Cond 7: `uncompilable_hex` | 0 | **0** | ≤ 5 | PASS |
| Cond 9: `debugRawPtrOff` (`-g`) | 547 funcs / 2,085 sites | 543 funcs / 2,065 sites | 0 | FAIL (停滞) |
| Cond 12: Mapping symbols | 0 | **0** | 0 | PASS |
| Cond 13: Blind 200 (R17シャード計測) | 80/200 (40.0%, R13) | **91/200 (45.5%, +11)** | ≥ 60% | FAIL (Hex勝41 / 分50 / IDA勝109) |

## Holdout ARM64 ELF Binaries

| バイナリ | 処理時間 | 関数数 | partial率 | `__hex_state` | Stripped発見率 | 判定 |
| --- | ---: | ---: | ---: | ---: | ---: | :---: |
| `zstd_backend_c.so` (9.90 MB) | **46.47s** (歴代最速) | 788 | 10.28% (81/788) | 0 (0.00%) | — | 速度PASS (3連続) / partial FAIL |
| `zstd_backend_c_stripped.so` | **44.50s** | 788 | 12.06% (95/788) | 0 (0.00%) | **100.0%** | 発見率PASS / partial FAIL |
| `brotli.so` (7.18 MB) | **23.43s** | 232 | **9.91% (23/232)** | **0.43% (1/232)** | — | PASS |
| `brotli_stripped.so` | **22.48s** | 232 | **9.91% (23/232)** | **0.43% (1/232)** | **100.0%** | PASS |
| `lz4_frame.so` (2.08 MB) | **15.65s** | 169 | **2.37% (4/169)** | **0.00% (0/169)** | — | PASS |
