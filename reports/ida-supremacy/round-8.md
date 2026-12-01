# IDA Supremacy Round 8 Report

- **Date**: 2026-11-30
- **Branch**: `ida-supremacy/integrated`
- **Pushed HEAD SHA**: `af1b0ce206697f0acd050e377048af1b0d52653d` (`af1b0ce20`)
- **GitHub Actions Run ID**: `46534749979` (`success`)
- **Artifacts**: `/working_dir/c_c16d2f963f03ade8/artifacts/round8/{codefuse,holdout}`

## Changes (C++20/WASM Core + String Inlining)
1. **`cpp/src/decompiler/passes/arm64_general_emit.cpp`**:
   - Upgraded `analyze_sp_promotion`: bumped `kMaxSpSlots` `48 → 192`, bumped SP-delta CFG convergence limit `32 → 128`, and added native 128-bit `q`-register (`uint128`) stack slot promotion across `LDP/STP` and `LDR/STR` (reduced `brotli` `pseudoStack` `22 → 19` and `partial` `11.64% → 10.34%`).
   - Omitted redundant `(uintptr_t)` casts on non-`sp`/non-`x29` 64-bit `uint64` pointer dereferences in `emit_mem_addr`, `emit_mem_deref_typed`, and register-offset `LDR/STR`.
   - Converted 7 additional inline NEON lane-loops (`ABS/NEG`, `CMEQ/CMGT/CMGE/CMHI/CMHS`, `SMAX/SMIN/UMAX/UMIN`, `CMTST`, vs-0 `CMP`, `DUP`, `XTN/XTN2`) to on-demand `static inline __HEX_UNUSED` helpers (`__hex_vabsneg`, `__hex_vcmp`, `__hex_vminmax`, `__hex_vdup`, `__hex_vxtn`).
2. **`js/decompiler/ida-style.js` & `js/core/hex-engine-bridge.js`**:
   - Inlined read-only C string literal `#define global_XXXX ("..."[0])` macros directly at `(const char *)&global_XXXX` / `(const void *)&global_XXXX` call sites and pruned unused `#define` lines.
3. Rebuilt `wasm/hex_engine.wasm` (`1,342,546 B` raw, `407,934 B` gzip) and `js/core/hex-engine-wasm.js`.

## 13-Condition Scorecard (Round 8 vs Round 7 vs Round 0)

| # | Condition | Target | Round 0 (`46404618096`) | Round 7 (`46475863838`) | Round 8 (`46534749979`) | Status |
|---|---|---|---|---|---|---|
| 1 | `complete` overall / min bucket | `≥95%` / `≥90%` | `58.08%` / `46.60%` | `98.45%` / `97.49%` | `98.45%` / `97.49%` | **PASS** (8 consecutive) |
| 2 | Body lines Hex/IDA | `≤1.10x` | `1.978x` (200,775/101,495) | `1.112x` (112,818/101,495) | `1.110x` (112,648/101,495) | FAIL (1,004 lines over) |
| 3 | Casts Hex/IDA | `≤1.30x` | `5.671x` (80,323/14,164) | `2.593x` (36,727/14,164) | `2.296x` (32,523/14,164) | FAIL (**-4,204 casts**) |
| 4 | Register leak lines | `≤37,872` | `99,474` (`2.627x`) | `30,410` (`0.803x`) | `30,262` (`0.799x`) | **PASS** (5 consecutive) |
| 5 | `__hex_stack_frame` (non-varargs/alloca) | `0` | `1,213` | `0` (38 alloca/vla) | `0` (38 alloca/vla) | **PASS** (7 consecutive) |
| 6 | `goto` count | `≤322` | `844` (`2.621x`) | `308` (`0.957x`) | `308` (`0.957x`) | **PASS** (5 consecutive) |
| 7 | Differential (`match/mismatch/hex_crash/uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | `2491 / 25 / 12 / 11` | `2800 / 28 / 11 / 0` | `2793 / 29 / 6 / 0` | PARTIAL (`match` PASS, `uncomp_hex=0` PASS, `hex_crash` -5) |
| 8a | Holdout `partial` | `≤10%` all | `80.96% / 81.03% / 81.07%` | `10.53% / 11.64% / 3.55%` | `10.53% / 10.34% / 3.55%` | FAIL (`brotli` **1 func** over, `zstd` 5 funcs over, `lz4` PASS) |
| 8b | Holdout `__hex_state` | `≤1%` all | `57.74% / 57.33% / 27.22%` | `0.00% / 0.43% / 0.00%` | `0.00% / 0.43% / 0.00%` | **PASS** (7 consecutive) |
| 9 | DWARF `-g` `*(T*)(p+off)` | `0` struct raw ptr+off | `843 funcs (7,851 sites)` | `558 funcs (2,292 sites)` | `563 funcs (2,256 sites)` | FAIL (remaining sites are `*(uint128 *)(p+off)` NEON vector loads) |
| 10 | Stripped discovery | `≥98%` | `100.0% / 100.0%` | `100.0% / 100.0%` | `100.0% / 100.0%` | **PASS** (9 consecutive) |
| 11 | Speed (10MB `.so`) | `≤60s` | `134.1s` | `45.98s` | `43.67s` | **PASS** (2 consecutive) |
| 12 | Mapping symbol names (`$x`) | `0` | `160 + 3` | `0 + 0` | `0 + 0` | **PASS** (8 consecutive) |
| 13 | Blind 200 readability | `≥60%` win+tie | N/A | Pending | Pending | Pending |

## Holdout Detail (Run `46534749979`)
- `zstd_backend_c.so` (9.90 MB, 788 funcs): `43.67s`, `partial = 83 (10.53%)`, `__hex_state = 0 (0.00%)`, `pseudoStack = 44`, `mapSym = 0`
- `zstd_backend_c_stripped.so` (788 funcs, `100.0%` discovery): `41.94s`, `partial = 97 (12.31%)`, `pseudoStack = 44`
- `brotli.so` (7.18 MB, 232 funcs): `22.05s`, `partial = 24 (10.34%)`, `__hex_state = 1 (0.43%)`, `pseudoStack = 19`, `mapSym = 0`
- `brotli_stripped.so` (232 funcs, `100.0%` discovery): `21.41s`, `partial = 24 (10.34%)`, `pseudoStack = 19`
- `lz4_frame.so` (2.08 MB, 169 funcs): `15.34s`, `partial = 6 (3.55%)`, `__hex_state = 0 (0.00%)`, `pseudoStack = 6`, `mapSym = 0`

## Next Steps (Round 9 — C++20/WASM Core)
1. C++20/WASM constant-register `SUB/ADD SP, SP, xR` folding (`resolve_const_reg_before`) in `arm64_general_emit.cpp` for large-frame (>4KB) functions on ARM64 holdout `.so`s.
2. Fix `.rodata` multi-byte numeric array misclassification (`loop_break`, `call_asm_clobber`) and 8-byte `(*(uint64 *)__hex_global_XXXX_buf)` macro typing (`call_memcmp`).
3. Fold dead single-use parameter-alias declarations (`T t1 = x; U v1 = t1;` → `U v1 = x;`) in `-O0` functions to push **Condition 2 (`bodyLineRatio ≤ 1.10x`)** to PASS.
