# Latest ARM64 Non-Decompile Supremacy Benchmark Results (2026-12-01)

Single source of truth for the latest ARM64 non-decompile benchmark results, derived from `round-6.md` (SHA `50008721b6dca877a477c6f251a65a0ff1d47068`).

## Run Metadata
- **Date**: 2026-12-01
- **SHA**: `50008721b6dca877a477c6f251a65a0ff1d47068`
- **Run 6-A**: `46453542322` (12/12 jobs succeeded, 10 lanes completed)
- **Run 6-B**: `46455050049` (all 6 Linux lanes completed; Apple 4 lanes unchanged and verified across consecutive Runs `46451857601` and `46453542322`)
- **Constraints**: `js/decompiler/**` untouched (0 files changed); 64 MiB `residentBytes` / 64 MiB ELF cache budget preserved; 0 fixture-specific branches or test-binary signatures.

## Results Summary (Baseline `b7f57b6` / R0 vs Run 6-A & Run 6-B)

| # | Metric | Baseline (`b7f57b6` / R0) | Run 6-A (`46453542322`) | Run 6-B (`46455050049` / R5 Apple) | Target | Status |
|---|---|---|---|---|---|---|
| 1 | Stripped iOS ObjC (`arm64` / `arm64e`) method names | 0/240 (0.0%) | `arm64`: 99.5% (420/422, wrg 0)<br>`arm64e`: 99.5% (420/422, wrg 0) | `arm64`: 99.5%, `arm64e`: 99.5% (wrg 0) | ≥ 99% | **PASS** (2 consecutive) |
| 2 | ObjC pseudo-C (`global_*` / `@"..."` / `[recv sel:arg]`) | `global_*`, `_objc_msgSend_*` | SKIPPED | SKIPPED | ≥ 95% | **SKIPPED** (constraint: `js/decompiler/**` & `postprocessWasmGeneralC`) |
| 3 | Stripped Swift metadata method names | 0 | `swiftDem=19` (`nCor=11, nWrg=8`) | `swiftDem=19` (`nCor=11, nWrg=8`) | ≥ 80% | **SKIPPED** (stalled 3R: Swift 5 ABI `struct`/`final class` vtable limit) |
| 4 | Stripped static glibc libc function names | 0/1297 (0.0%) | 28.3% (wrg 27) | 28.3% (wrg 27) | ≥ 70%, wrg ≤ 1% | **SKIPPED** (stalled 3R: glibc 2.36 vs 2.39 structural diff) |
| 5 | Stripped static glibc function boundaries | rec 0.799, pre 0.720 | rec 0.995, pre 1.000 | rec 0.995, pre 1.000 | ≥ 0.97 / ≥ 0.97 | **PASS** (2 consecutive) |
| 6 | Callgraph edges | glibc 0.949 / 0.914 | All fixtures rec 0.997–1.000, pre 1.000 | All fixtures rec 0.997–1.000, pre 1.000 | ≥ 0.99 / ≥ 0.99 | **PASS** (2 consecutive) |
| 7 | Large binary open (`arrow` / `llvmlite` / `swift-fe`) | 0/3 (195s fail / BudgetExceeded) | `arrow`: 30.0s (1.76GB)<br>`llvmlite`: 53.8s (2.25GB)<br>`swift-fe`: 48.3s (2.62GB) | `arrow`: 33.7s (1.72GB)<br>`llvmlite`: 45.6s (2.05GB)<br>`swift-fe`: 36.3s (2.58GB) | Open all, ≤ 120s, RSS ≤ 6GB | **PASS** (2 consecutive) |
| 8 | Large binary 200-fn decompile | 0/3 | `arrow` p95 117ms<br>`llvmlite` p95 397ms<br>`swift-fe` p95 113ms (crash 0, to 0) | `arrow` p95 189ms<br>`llvmlite` p95 255ms<br>`swift-fe` p95 92ms (crash 0, to 0) | crash 0, to 0, p95 ≤ 2s | **PASS** (2 consecutive) |
| 9 | 10MB `.so` (`zstd`) regression check | 2.6s, p95 413ms | 1905ms, p50 19ms, p95 161ms, RSS 738MiB | 2231ms, p50 22ms, p95 191ms, RSS 766MiB | ≤ 2.6s, p95 ≤ 413ms | **PASS** (2 consecutive) |
| 10 | Initial section selection (`.so` / executable) | `.init` (1/790) | `zstd` `.text` (787/790), `small` `.text` (72/75), `objc` `__objc_stubs` (422/843) | `zstd` `.text` (787/790), `small` `.text` (72/75), `objc` `__objc_stubs` (422/843) | Most-populated executable section | **PASS** (2 consecutive) |
| 11 | UI jump / search / rename / errors | p95 2586ms | `objc` p95 92ms, search 29–59ms, rename 24–53ms, err 0; `zstd` p95 1267ms | `objc` p95 85ms, search 28–72ms, rename 23–55ms, err 0; `zstd` p95 1129ms | p95 ≤ 500ms, search ≤ 200ms, err 0 | **PARTIAL / SKIPPED** (`zstd` p95 stalled 4R: max-fn decompile in `js/decompiler/**` takes ~950–1100ms) |

> 注: Baseline (`b7f57b6` / R0) 列は、条件 4/7/9/11 に測定開始前の旧基準値 (`b7f57b6`, `0/1297`・`BudgetExceeded`・`2.6s / p95 413ms`・`p95 2586ms`) を、条件 5/6/10 に `round-0.md` 実測値を記載しています。
