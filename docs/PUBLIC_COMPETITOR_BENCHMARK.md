# Public Competitor & ARM64 Benchmark Lanes

Last updated: 2026-12-01

Hex separates **public artifact / live-engine benchmarking** (`tools/validation/public-benchmark/`) and **ARM64 non-decompile supremacy CI measurements** (`reports/ida-supremacy-nondecompile/`) from SCPA native-competitor acceptance. Public artifact lanes compare the current Hex ARM64 product path against frozen, published competitor artifacts without installing proprietary competitors locally, never set `nativeCompetitorsRun`, and consume zero native SCPA cells.

## Latest ARM64 Non-Decompile Benchmark Results (2026-12-01)

Source: [`reports/ida-supremacy-nondecompile/round-6.md`](../reports/ida-supremacy-nondecompile/round-6.md)
Pinned SHA: `50008721b6dca877a477c6f251a65a0ff1d47068` (`50008721b`)
CI Runs: Run 6-A `46453542322` (12/12 jobs passed, 10 lanes completed) and Run 6-B `46455050049` (6 Linux lanes completed; Apple 4 lanes unchanged from Run `46451857601` / `46453542322`).

| Metric / Lane | Baseline (`b7f57b6` / R0) | Run 6-A (`46453542322`) | Run 6-B (`46455050049` / R5 Apple) | Target | Status |
| --- | --- | --- | --- | --- | --- |
| Stripped iOS ObjC method names (`arm64` / `arm64e`) | 0/240 (0.0%) | **99.5%** (420/422, wrg 0) / **99.5%** (420/422, wrg 0) | **99.5%** / **99.5%** (wrg 0) | >= 99% | PASS (2 consecutive) |
| Stripped static glibc function boundaries | rec 0.799, pre 0.720 | **rec 0.995, pre 1.000** | **rec 0.995, pre 1.000** | >= 0.97 / >= 0.97 | PASS (2 consecutive) |
| Callgraph recovery (all fixtures) | glibc 0.949 / 0.914 | **rec 0.997–1.000, pre 1.000** | **rec 0.997–1.000, pre 1.000** | >= 0.99 / >= 0.99 | PASS (2 consecutive) |
| Large binary open (`libarrow`) | Failed (195s / BudgetExceeded) | **30.0s** (1.76 GB RSS) | 33.7s (1.72 GB RSS) | <= 120s, RSS <= 6 GB | PASS (2 consecutive) |
| Large binary open (`libllvmlite`) | Failed (195s / BudgetExceeded) | 53.8s (2.25 GB RSS) | **45.6s** (2.05 GB RSS) | <= 120s, RSS <= 6 GB | PASS (2 consecutive) |
| Large binary open (`swift-frontend`) | Failed (195s / BudgetExceeded) | 48.3s (2.62 GB RSS) | **36.3s** (2.58 GB RSS) | <= 120s, RSS <= 6 GB | PASS (2 consecutive) |
| 200-fn decompile (`libarrow`) | Failed | **p95 117ms** (0 crash, 0 timeout) | p95 189ms (0 crash, 0 timeout) | crash 0, to 0, p95 <= 2s | PASS (2 consecutive) |
| 200-fn decompile (`libllvmlite`) | Failed | p95 397ms (0 crash, 0 timeout) | **p95 255ms** (0 crash, 0 timeout) | crash 0, to 0, p95 <= 2s | PASS (2 consecutive) |
| 200-fn decompile (`swift-frontend`) | Failed | p95 113ms (0 crash, 0 timeout) | **p95 92ms** (0 crash, 0 timeout) | crash 0, to 0, p95 <= 2s | PASS (2 consecutive) |
| 10 MB `.so` (`zstd`) regression | 2.6s, p95 413ms | **1.9s** (1905ms, p50 19ms, **p95 161ms**, RSS 738 MiB) | 2231ms (p50 22ms, p95 191ms, RSS 766 MiB) | <= 2.6s, p95 <= 413ms | PASS (2 consecutive) |
| Initial section selection | `.init` (1/790) | `zstd` `.text` (787/790), `small` `.text` (72/75), `objc` `__objc_stubs` (422/843) | Same | Most-populated executable section | PASS (2 consecutive) |
| UI jump / search / rename / errors | p95 2586ms | `objc` p95 92ms, search 29–59ms, rename 24–53ms, err 0 (`zstd` jump p95 1267ms) | `objc` p95 85ms, search 28–72ms, rename 23–55ms, err 0 (`zstd` jump p95 1129ms) | p95 <= 500ms, search <= 200ms, err 0 | PARTIAL (`zstd` jump p95 skipped) |

### Invariants & Skipped Lanes

- **Constraints preserved**: 0 files modified in `js/decompiler/**`, 64 MiB `residentBytes` / 64 MiB ELF cache cap retained, and 0 fixture-specific branches or test-binary signature extractions (glibc signatures generated independently from Debian 12 glibc 2.36 static archives).
- **Skipped lanes**: ObjC pseudo-C formatting (requires `js/decompiler/**` changes), Swift metadata method names (`swiftDem=19`, `nCor=11, nWrg=8`, 3-round stagnation), static glibc libc symbol naming (`28.3%`, wrg 27 across Debian 12 glibc 2.36 vs Ubuntu 24.04 glibc 2.39, 3-round stagnation), and `ui-zstd` jump p95 (bound by single-function decompile latency inside `js/decompiler/**`).

### Re-executing a function with live writable globals (one linked ELF image)

A file initializer is not the program's current state. Single-function IR-v2
output for an ELF executable/shared object can declare a link anchor such as
`__hex_live_220dd8[] __asm__("unk_220dd8")`. Bind the **link label** to the
current storage corresponding to image VA `0x220dd8` in that exact image,
accounting for its load base; do not allocate replacement storage, initialize
it from the file, or assume a same-named local symbol is exported. Reads from
other functions, zero-fill followed by writes, and overlapping address aliases
must see the same storage. For this mode an unbound symbol is an unmet linker
dependency, not a successful standalone re-execution. This convention is local
to a single module: separately isolate outputs or explicitly namespace their
anchors before combining multiple images with overlapping VAs. It does not
reconstruct TLS, a multi-module loader, or the original source types. Ordinary
immutable constant bytes remain available in the generated C.

## npm Scripts (`package.json`)

| Script | Command | Purpose |
| --- | --- | --- |
| `benchmark:public:prepare` | `node tools/validation/public-benchmark/prepare.mjs` | Freeze a public suite manifest and SHA-256 hashes from a pinned benchmark checkout |
| `benchmark:public` | `node tools/validation/public-benchmark/run.mjs` | Run Hex against a frozen public manifest via child Node processes |
| `benchmark:public:test` | `node --test tests/public-benchmark/*.test.mjs` | Run runner hardening, fresh-runner, and public-benchmark unit/regression tests |
| `benchmark:reexec` | `node tools/validation/reexec/run.mjs` | HumanEval-Decompile re-executability of the ARM64 WASM decompiler (raw + Clean View) |
| `benchmark:reexec:test` | `node --test tests/public-benchmark/reexec-harness.test.mjs tests/public-benchmark/gate-e-live-truth.test.mjs` | Re-executability harness and Gate E truth regressions |
| `codefuse:functionality:probe` | `node reports/investigations/codefuse-functionality/harness/probe.mjs` | Probe CodeFuse functionality harness |
| `codefuse:functionality:test` | `node --test tests/codefuse-functionality/*.test.mjs` | Verify CodeFuse functionality harness contracts |

## Public Artifact Lanes (`tools/validation/public-benchmark/`)

### 1. CodeFuse-DeBench / Published IDA Pro 9.1 ARM64 Artifacts

Prepare once from a pinned CodeFuse-DeBench checkout (refuses to overwrite an existing suite directory and verifies `Decompiled by IDA Pro 9.1 with Hex-Rays` headers):

```bash
npm run benchmark:public:prepare -- --source /path/to/CodeFuse-DeBench --out benchmarks/public/codefuse-arm64/manifest.json
```

Run and summarize:

```bash
npm run benchmark:public -- --manifest benchmarks/public/codefuse-arm64/manifest.json --output /tmp/hex-public-benchmark --timeout-ms 120000
node tools/validation/public-benchmark/report.mjs /tmp/hex-public-benchmark/summary.json
```

### 2. Fresh Resumable Runner & Per-Function Hard Watchdog (`run-fresh.mjs`)

For multi-case ARM64 / HumanEval-Decompile and CodeFuse evaluation with durable per-function receipts and process-boundary `SIGKILL` supervision:

- `tools/validation/public-benchmark/run-fresh.mjs` — pool-based resumable runner across manifest cases.
- `tools/validation/public-benchmark/run-fresh-case.mjs` + `fresh-subject.mjs` — supervises each child worker with `inflight.json` progress tracking and `SIGKILL` hard watchdog (`--function-timeout-ms` + `--watchdog-grace-ms`), resuming from durable receipts on timeout. See [`FUNCTION_TIMEOUT_SEMANTICS.md`](FUNCTION_TIMEOUT_SEMANTICS.md).
- `tools/validation/public-benchmark/profile-fresh.mjs` — single-process cooperative profiler for diagnosing slow functions.

### 3. Gate E 10-Axis Scorecard (`gate-e-scorecard.mjs` / `run-gate-e-live.mjs`)

- `tools/validation/public-benchmark/gate-e-scorecard.mjs` — fail-closed 10-axis scorecard harness. Without `--input <metrics.json>`, it probes only local artifacts (`wasm/hex_engine.wasm` raw/gzip size and import count, UI files & XSS sink audit, `PRIMARY_NAV`, and `export-interop` <-> `delta-session` round-trip) and reports unmeasured external axes as `UNMEASURED` (exit code `1`). With `--input <metrics.json>`, it evaluates all 10 axes with strict numeric thresholds and hard disqualifiers (`BEYOND_IDA_TOTAL_PASS` only when all 10 axes are measured and pass with zero disqualifiers).
- `tools/validation/public-benchmark/run-gate-e-live.mjs` — executes real-corpus Gate E benchmarks across all 10 axes via `tools/validation/public-benchmark/gate-e-corpora.mjs` against the compiled unified `wasm/hex_engine.wasm` and v6 C++/JS modules, recording per-axis corpus provenance under `meta.corpora` alongside local WASM/UI/export measurements. Competitor IDA baselines and unpassed `--reexec` rates remain `null` (`UNMEASURED`); fabricated constants are never emitted. `humanEvalExecPassRate` comes only from `--reexec <summary.json>` (frozen 656-case HumanEval-Decompile denominator), validated against the exact clean `HEAD` and the exact `wasm/hex_engine.wasm` SHA-256 (`loadReexecEvidence`). Until all ten axes are measured the verdict is `UNMEASURED`, never `BEYOND_IDA_TOTAL_PASS`. Regression: `tests/public-benchmark/gate-e-live-truth.test.mjs`.

### 4. HumanEval-Decompile Re-executability (`tools/validation/reexec/`)

Measures whether the ARM64 **WASM** decompiler output *runs correctly*, not only whether it parses.

- Corpus: `benchmarks/public/humaneval-decompile/corpus.json`, frozen by `prepare.py` from `LLM4Binary/decompile-eval` (revision `b9271fae…`, `humaneval` shard SHA-256 `9134d4b6…`, CC0-1.0): 164 C tasks x O0–O3 = **656** cases (frozen denominator).
- Per case (`run.mjs`): build `func_dep + func + test` with `aarch64-linux-gnu-gcc -O<n>` (no debug info) and run it under `qemu-aarch64` (corpus sanity); decompile `func0` through the shipped product path (`subject.mjs`, one child process per case); then build `func_dep + decompiled text + test` at `-O0` and run it. Exit 0 = `PASS`.
- Two presentations: `raw` (published pseudocode) and `clean` (Clean View exactly as the pseudo-C tab renders it).
- Engine attribution is exact: `js/decompile.js` records `decompile_result_wasm` / `decompile_result:js` / `decompile_result:canonical` once per top-level decompile. Only WASM-attributed passes count toward `wasmReexecRate`.
- Reference lane (`run-ida.mjs`): the published IDA Pro x86-64 pseudo-C from the same dataset, built with host GCC and `ida-compat.h` (hex compat header v1). This is **not** a native IDA run and **not** ARM64; artifacts using MSVC-style SSE members are reported as `compatLimited`.
- CI: `.github/workflows/humaneval-reexec.yml` (`workflow_dispatch`, exact SHA).

Allowed claim: "Hex <sha> ARM64 WASM decompiler re-executes N/656 HumanEval-Decompile C cases; published IDA x86-64 artifacts re-execute M/656 under hex compat header v1." Disallowed: readability, same-architecture, or native-IDA claims from this lane.

## Execution Isolation & Claim Boundaries

- Benchmark binaries are passed strictly as read-only inputs and are never executed as OS processes.
- `product-host.mjs` runs through the production `Backend`, product `App` discovery/range methods, artifact route, public `AnalysisQueryAPI`, and shipped workers over a Node transport with worker network fetch disabled.
- **Allowed claims:** `Hex <candidate> vs CodeFuse-DeBench published IDA Pro 9.1 ARM64 artifacts` (or measured Gate E live metrics / Round 6 ARM64 non-decompile metrics) strictly for metrics actually measured under the pinned manifest and commit.
- **Disallowed claims:** Native IDA timing, same-machine performance, same-Astra efficiency, or SCPA native-competitor acceptance from public-artifact runs alone.
