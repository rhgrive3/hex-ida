# IDA Supremacy Round 17

- **HEAD SHA**: `718a91a0c36b8ca97034486793da6b4ee6ec932d`
- **GitHub Actions Run ID**: `46567867841` (`completed` / `success`)
- **主な変更**:
  - `js/decompiler/ida-style.js`: `cleanupReexecutableCasts` に高速 `includes()` ガード付きキャスト削減パスを追加（非デリファレンス `(T *)(uintptr_t)p` 縮約、`int` 返却 libc/POSIX 呼び出しの `(int64_t)` 除去、`return (void *)0ULL` 簡約、シフト配列アクセス縮約、`uint32_t` 左辺代入の冗長 `(uint32_t)` 除去、`printf` 系 32bit 引数 `(int)` 除去）
  - `reports/ida-supremacy/round-16.md`: Round 16 計測結果記録

## CodeFuse ARM64 (160 cases / 7,744 user functions)

| 指標 | Round 16 | Round 17 | 目標 / IDA基準 | 判定 |
| --- | ---: | ---: | ---: | :---: |
| Cond 1: `completeRate` (全体) | 99.51% (7,706/7,744) | **99.51% (7,706/7,744)** | ≥ 95% | PASS |
| Cond 1: 最小 compiler×opt | 99.46% | **99.46%** | ≥ 90% | PASS |
| Cond 2: `bodyLineRatio` | 1.092x (110,796/101,495) | **1.092x (110,796/101,495)** | ≤ 1.10x | PASS (5連続) |
| Cond 3: `castRatio` | 2.082x (29,492/14,164) | **2.029x (28,741/14,164)** | ≤ 1.30x | FAIL (新記録 -751) |
| Cond 4: `registerLeakLines` | 30,619 (0.808x) | **30,619 (0.808x)** | ≤ 37,872 | PASS |
| Cond 5: `__hex_stack_frame` (非varargs/alloca) | 0 (全38件がalloca/VLA) | **0 (全38件がalloca/VLA)** | 0 | PASS |
| Cond 6: `gotoCount` | 308 (0.957x) | **308 (0.957x)** | ≤ 322 | PASS |
| Cond 7: Differential `match` | 2,820 | 2,799 (`+259 w32`) | ≥ 2,531 | PASS |
| Cond 7: Differential `mismatch` | 27 | 28 | 0 | FAIL |
| Cond 7: `hex_only_crashes` | 0 | 11 (全件 `1/1_*` timeout) | 0 | FAIL (回帰→R18修正) |
| Cond 7: `uncompilable_hex` | 0 | 2 (`loop_break` `global_2240`) | ≤ 5 | PASS (R18で0へ修正) |
| Cond 9: `debugRawPtrOff` (`-g`) | 543 funcs / 2,075 sites | 543 funcs / 2,065 sites | 0 | FAIL |
| Cond 12: Mapping symbols | 0 | **0** | 0 | PASS |

## Holdout ARM64 ELF Binaries

| バイナリ | 処理時間 | 関数数 | partial率 | `__hex_state` | Stripped発見率 | 判定 |
| --- | ---: | ---: | ---: | ---: | ---: | :---: |
| `zstd_backend_c.so` (9.90 MB) | **48.20s** (`48.69s/10MB`) | 788 | 10.28% (81/788) | 0 (0.00%) | — | 速度PASS / partial FAIL |
| `zstd_backend_c_stripped.so` | **46.36s** | 788 | 12.06% (95/788) | 0 (0.00%) | **100.0%** | 発見率PASS / partial FAIL |
| `brotli.so` (7.18 MB) | **24.39s** | 232 | **9.91% (23/232)** | **0.43% (1/232)** | — | PASS |
| `brotli_stripped.so` | **23.18s** | 232 | **9.91% (23/232)** | **0.43% (1/232)** | **100.0%** | PASS |
| `lz4_frame.so` (2.08 MB) | **15.74s** | 169 | **2.37% (4/169)** | **0.00% (0/169)** | — | PASS |

## 備考・次ラウンド (Round 18) 方針
- **Cond 11 (速度 ≤ 60s) が再び PASS** (`66.00s → 48.20s`, `-17.8s`)。
- `uncompilable_hex` 2件 (`loop_break`) は 1バイト `__hex_global_*_buf` マクロの `(uintptr_t)` 除去による型不一致。即時戻す。
- `hex_only_crashes` 11件（全件 `1/1_*` timeout）の原因を特定・修正し、**C++20/WASM本体 (`arm64_general_emit.cpp`)** に32ビット専用レジスタ型付け (`uint32_t xN`) パスを実装して `(uint32_t)` キャストを根本削減する。
