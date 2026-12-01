# IDA Supremacy Benchmark — Round 15

- **Pushed HEAD SHA**: `4eebc20aae11f22f25868f40a6e1b90a7eb9d628`
- **GitHub Actions Run ID**: `46559192292` (`conclusion: success`)
- **Branch**: `ida-supremacy/integrated`
- **Changes in Round 15**:
  - `cpp/src/decompiler/passes/arm64_general_emit.cpp` (WASM rebuilt: `wasm/hex_engine.wasm` 1,347,016 B raw / 409,286 B gzip):
    - Added idiomatic `TBZ`/`TBNZ` sign-bit lowering (`bit == 31` → `(int32_t)x < 0` / `>= 0`; `bit == 63` → `(int64_t)x < 0` / `>= 0`).
    - Added `PRFM (literal)` and `HINT`/`BTI`/`PAC`/`AUT` no-op handlers.
    - Fixed `SBFX`/`SBFIZ` 64-bit parenthesis balance (eliminating all 6 remaining `hex_only_crashes` → **`hex_only_crashes = 0`!**).
    - Raised `kMaxTextCap` / `kMaxLineMapCap` (reverted in Round 16 after observing +18s holdout slowdown with zero partial gain).
  - `js/decompiler/ida-style.js`:
    - Unwrapped parenthesized pointer declarations `(T * var) = 0;`.
    - Extended `inlineRoStringGlobalDefines` to `__HEX_ANY_ARGS` and POSIX string calls (optimized in Round 16 to remove backtracking).
    - Added `(uintptr_t)` removal on 1-byte arrays & `sp`/`stack_ptr` and shift-to-multiply folding (precedence-guarded in Round 16 to fix 4 `param_opaque_predicate` mismatches).

## 13-Condition Gate Table (Round 15 vs Round 14)

| # | Condition | Target | Round 14 (`46556449239`) | Round 15 (`46559192292`) | Status |
|---|---|---|---|---|---|
| 1 | `codefuse-arm64` complete rate | ≥ 95% overall & ≥ 90% all buckets | 99.51% (min 99.46%) | **99.51%** (min **99.46%**, 0 PARTIAL user funcs) | **PASS (15)** |
| 2 | Body lines Hex/IDA | ≤ 1.10x | 1.091x (110,722 / 101,495) | **1.091x** (110,704 / 101,495) | **PASS (3)** |
| 3 | Casts Hex/IDA | ≤ 1.30x | 2.061x (29,199 / 14,164) | 2.072x (29,353 / 14,164) | FAIL |
| 4 | Register leak lines | ≤ IDA (37,872) | 30,416 (0.803x) | **30,406 (0.803x)** (NEW RECORD) | **PASS (12)** |
| 5 | `__hex_stack_frame` outside varargs/alloca | 0 | 0 (38 total) | **0** (38 total) | **PASS (14)** |
| 6 | `goto` count | ≤ IDA (322) | 308 (0.957x) | **308 (0.957x)** | **PASS (12)** |
| 7 | Differential (`match / mismatch / hex_only_crash / uncomp_hex`) | `≥2531 / 0 / 0 / ≤5` | 2793 / 29 / 6 / 0 | 2778 / 33 / **0** (NEW RECORD!) / **0** | FAIL (`hex_only_crash=0` PASS!) |
| 8 | Holdout `partial ≤ 10%` & `__hex_state ≤ 1%` | all binaries | zstd 10.28%, brotli 9.91%, lz4 2.37% | zstd 10.28% (81/788), **brotli 9.91% PASS**, **lz4 2.37% PASS** | FAIL (zstd 3 funcs over 10%, stalled 4 rounds) |
| 9 | DWARF `-g` raw `*(T*)(p+off)` | 0 struct fields left | 523 funcs (2,005 sites) | 523 funcs (2,005 sites) | FAIL (stalled 4 rounds; remaining are NEON `uint128`) |
| 10 | Stripped function discovery | ≥ 98% of unstripped | 100.0% / 100.0% | **100.0% / 100.0%** | **PASS (16)** |
| 11 | Speed (10MB `.so`) | ≤ 60s on Actions | 46.55s | 65.04s (regex/cap regression → fixed in R16) | FAIL (reverted in R16) |
| 12 | Mapping symbol function names (`$x`, `$d`, `$a`, `$t`) | 0 | 0 | **0** | **PASS (15)** |
| 13 | Blind 200 readability (Hex win + tie) | ≥ 60% | — | — (evaluating on Round 16 with ELF symbols) | FAIL |

## Artifacts
- `/working_dir/c_c16d2f963f03ade8/artifacts/round15/codefuse/{metrics-summary.json,merged-summary.json,diff.json,worst-functions.json}`
- `/working_dir/c_c16d2f963f03ade8/artifacts/round15/holdout/holdout-summary.json`
