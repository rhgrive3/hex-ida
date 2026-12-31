# HEX-IDA CI Runner Latency & Efficiency Optimization

This document describes the proposed CI architecture building on the cache contracts from PR #10021. Configured paths, Shadow evidence, and observed production behavior are reported separately.

## 1. Test Sharding & LPT Balance
- **`tools/validation/registry-timings.json`** stores 4,840 path-keyed timing estimates derived from historical Ubuntu 24.04 shard artifacts ([pr-fast](https://github.com/rhgrive3/hex-ida/actions/runs/47871973174), [pr-full](https://github.com/rhgrive3/hex-ida/actions/runs/47871972077)). This inventory is not the number of tests selected at the current HEAD.
- **`pr-full`** uses **one shard instead of four** (`--shard 1/1`), so a complete lane schedules three fewer shard jobs.
- **`pr-fast`** uses **three LPT-balanced shards instead of four** (`1/3..3/3`), so a complete lane schedules one fewer shard job. LPT balances historical test weights, not observed shard wall time.
- In one exact-head sample ([Fast](https://github.com/rhgrive3/hex-ida/actions/runs/47985539289), [Registry](https://github.com/rhgrive3/hex-ida/actions/runs/47985539540)), pr-fast selected 4,615 entries across the three shards, with registry command durations of 317.8 s, 405.4 s, and 328.1 s. Pr-full selected 228 entries and its registry command took 72.2 s. Both lanes reported zero unexpected failures. These command timings exclude queue and setup and do not establish a speedup over the old layout.
- `tests/ci/ci-sharding-optimization.test.mjs` verifies zero missing tests, zero duplicates, determinism, and serial-entry preservation across shard counts `1..4`.

## 2. CI Launch & Cancellation Waste Reduction
- **Multi-agent push aggregation**: `scripts/ci/batch-push.mjs` coalesces commits from parallel agent staging branches/worktrees into a single atomic `--force-with-lease` push with zero artificial sleep, fail-closed preflight verification, and explicit `[skip ci]` rejection.
- **Verified caching & receipt hardening**:
  - `tools/ci/compiler-cache.mjs` enforces explicit absolute `CCACHE_DIR`, `CCACHE_COMPILERCHECK=content`, `CCACHE_NODIRECT=1`, and zero sloppiness.
  - PR workflows restore `main`'s `ccache` read-only (`actions/cache/restore@v4`), preventing cross-PR cache poisoning and ensuring cancelled PR runs never corrupt shared caches.
  - `tools/ci/local-quality-cache.mjs` blocks C digraphs (`%:`), trigraphs (`??=`), `__FILE__`, and `__BASE_FILE__` and binds `HEX_CI_TOOLCHAIN_DIGEST`, `ASAN_OPTIONS`, and `UBSAN_OPTIONS`.
  - `tools/ci/cache-contract.mjs` enforces `minWaiverExpiryMs` so expired `known-failing` entries can never be falsely certified PASS.
  - `tools/ci/observe-protected-run.mjs` and `tools/ci/read-authenticated-result.mjs` enforce per-attempt artifact time windows, optional job-level success checks, and isolated `gh` CLI environments.

## 3. Dependent Job Consolidation & Re-Queue Elimination
- **`pr-fast-gate.yml`**: Retains a single exact-head `registry-wasm` producer and shares its generated projection with all three pr-fast shards. This avoids triple cold compilation and preserves byte-identical test inputs; the queue and transfer cost remains and must be measured.
- **`cpp-native-tests.yml`**: Consolidates standard C++20 native tests and ASan+UBSan onto the same runner on `pull_request` (sharing exact-SHA checkout, `clang++-18`, QEMU/AArch64 GCC, and `ccache` in separate named steps), while preserving the separate `Run C++20 native unit tests (ASan + UBSan)` job on `push: main`.
- **Required check names**: active main Ruleset `22276485` requires `fast` and `Run C++20 native unit tests`; neither the old `registry pr-full (1/4)`–`(4/4)` names nor the new consolidated registry name is listed. The two required names remain unchanged; exact-head CI must still demonstrate their behavior.

## 4. Runner Efficiency, Shadow Separation, CircleCI Deduplication & Free Compute
- **Toolchain validation triggers**: listed toolchain input changes run a read-only exact-head Shadow proof on every PR regardless of source branch. Main pushes publish; non-main manual dispatch remains available. This avoids duplicate PR/push proof runs.
- **Pinned toolchain image**: `.github/workflows/toolchain-image.yml` builds, offline smoke-tests (including ASan+UBSan, AArch64/QEMU, WASM/Binaryen, `ar`, `ccache`), and publishes `ghcr.io/rhgrive3/hex-ida-toolchain` with full `dpkg` closure verification.
- **`main` run preservation**: the three workflows use event-specific groups with unique run IDs for non-PR events. This prevents default pending-run replacement within a shared concurrency group, including manual dispatches; PR runs still coalesce by PR number. It does not promise unlimited hosted-runner capacity, protection from manual cancellation, or ordered completion.
- **Shadow CI separation**: `.github/workflows/ci-optimization-shadow.yml` runs on `workflow_dispatch` and weekly `schedule` only (removed `on.pull_request`), eliminating ~21.6 minutes of duplicate comparison runs on normal PRs.
- **GitHub Actions vs CircleCI**:
  - Kept on CircleCI (independent PR owners required by `final-head-admission.mjs`): `migration-guardrails`, `agent-loop-resilience`, `issue-2528-canonical-claims`, `ai-eval-contract`, plus `universal-platform-benchmark`.
  - Deduplicated: `universal-platform-verify` in `.circleci/config.yml` changed from `main-and-branch` to `pr-only` because `universal-platform.yml` on GitHub Actions already owns the identical 5-command verification on `push` to `main`.
- **Free additional runner evaluation**:
  - **GitHub-hosted `ubuntu-24.04-arm` (4-vCPU ARM64, free for public repos)**: Viable future candidate for native AArch64 differential oracle runs without `qemu-aarch64` emulation overhead, with identical GitHub isolation guarantees.
  - **CircleCI free tier**: Already actively offloads 5 independent verification jobs (`cimg/node:22.23`).
  - **Self-hosted / third-party community runners**: Rejected for public-repository PR execution due to fork-PR persistence, secret-exfiltration, and supply-chain isolation risks.

## 5. Production acceptance and remaining work

- The current production shard counts are fixed (1 and 3), selected from measured timings; dynamic runtime selection and wall-clock benefit at other queue loads are not proven.
- Production compiler jobs select a verified immutable image when a compatible successful main publication exists; otherwise they use the full Ubuntu-hosted LLVM 18 fallback. The JS registry jobs still run on host runners. Main publication and real consumer runs are required before claiming speedup.
- The shared exact-head WASM producer uses split compilation and ccache only on the verified image path; the host fallback retains the original build. Do not count Shadow cache hits as production acceleration. PRs restore trusted main caches; cold and warm cross-run savings require measurements after main warming.
- Acceptance requires exact-head reference/cold/warm runs with full registered test denominators, matching WASM projection and quality results, setup/transfer time, queue P50/P95, total runner-seconds, E2E wall clock and cancellation counts. Compare repeated runs under comparable queue load; do not infer a latency win solely from lower runner consumption.
- Batch-push verifies the live push endpoint even on dry-run/noop; offline planning is unsupported. Each successful verifier must leave the candidate HEAD, index and nonignored worktree unchanged. A single historically verified replay can be skipped only when forward application is a no-op; multi-commit ranges still require the reverse/forward proof.
- G-RECOMPILE CLI selects the syntax oracle via HEX_QUALITY_CLANG rather than generic CC and rejects non-Clang commands.

## Production toolchain activation

The native, sanitizer, G-RECOMPILE and shared/cross-binary WASM compilation paths are configured to select the same immutable GHCR toolchain only after a compatible successful main publication. The consumer checks the producing run and attempt, artifact SHA-256, source-contract identity, package closure, reference/cold/warm WASM inventories, and the native/sanitizer/5,000-function equivalence proof. A mutable `v1` tag is never used for production execution. The actual compile/test commands run offline in the image with a dedicated writable workspace/cache subtree and a read-only Node tool installation. If no compatible successful publication is available, the full existing host LLVM 18 path runs; no required test is omitted. Host fallback leaves experimental split WASM disabled. Compiler caches are separated by immutable image digest or host provider, restored only on PRs, and warmed by main (including the publisher's first WASM proof). All three PR registry shards still share one exact-head WASM projection.

The publisher runs the expensive equivalence proof only on toolchain/build-contract changes or explicit dispatch: reference/cold/warm native and sanitizer suites, complete WASM output inventories, and all 5,000 per-function quality evidence records. Cache hits must be observed before publication. The JS registry jobs remain on their existing host runners because their broader dependencies have not been certified inside this compiler image. The initial image cannot be published by a PR: it is published only after a successful main build. If the publication artifact expires or registry access fails, the full host path remains available. At the time of the earlier [e82f9420 G-RECOMPILE run](https://github.com/rhgrive3/hex-ida/actions/jobs/147191617635) (which used the host LLVM 18 fallback because no compatible verified main publication existed yet), no production image adoption had occurred. See **§6** below for the 2026-12-18 update: `cpp-native-tests.yml` has now adopted the published digest, and §6.4 records later WASM and G-RECOMPILE adoption. Overall end-to-end PR speedup remains unverified.

The [f06f42db Shadow run](https://github.com/rhgrive3/hex-ida/actions/jobs/147178761523) skipped publication. Within one image, its WASM reference, cold, and warm build command wall times were 77.731 s, 80.021 s, and 26.002 s, with matching output inventories and 104/104 warm compiler-cache hits. Those one-run command timings demonstrate warm caching in Shadow; they do not include queue time or measure production adoption, a host-vs-image comparison, or PR wall-clock gains.

## 6. Observed production measurements (Issue #10034, sampled 2026-12-18 and 2026-12-19)

### 6.1 Published toolchain image & exact-parity proof
- **Trusted `main` publication**: [`toolchain-image.yml` run `49159114250`](https://github.com/rhgrive3/hex-ida/actions/runs/49159114250) (attempt 1, `main` commit `132583a72f0d4b65a90b9fd284be58c0c195b73f`, `2026-12-13T20:22:04Z`..`20:46:53Z`, `conclusion=success`).
- **Immutable digest**: `ghcr.io/rhgrive3/hex-ida-toolchain@sha256:ccd17cf56bae875af61bd8c5f509c4f3b55cb9be06b2bda5b659c23a6afc3171` (artifact `16696566096`, `hex-toolchain-lock-published`, `sha256:4faf0b378dc4a54dac3ffcb10322ad9806e59347a0ec62bd21bb250f37b1d8de`, `expired=false`).
- **Exact-parity proof extracted from artifact `16696566096`**:
  - `node tools/ci/wasm-inventory.mjs wasm-reference.json wasm-cold.json wasm-warm.json` -> `WASM build inventories and output digests match`.
  - `wasm-warm-cache-stats.tsv`: `files_in_cache=104`, `preprocessed_cache_hit=104`, `cache_miss=0`, `local_storage_read_hit=104`, `local_storage_write=0`, `cache_size_kibibyte=2348`.
  - `production-proof.json`: `nativeCount=99`, `sanitizeCount=99`, `nativeDigest === sanitizeDigest === 13411bea75d3bb14cdce956f6faab312ab0c26709f42e465a2a75d6c38f33f08`, `qualityCount=5000`, `qualityDigest=7f1884fed59b67fe9bee2c436238a67db1a39a25bfc1783f9e16cbbb7e2a077f`.

### 6.2 Consumer digest adoption vs. expected `host-llvm18` fallback
- **`cpp-native-tests.yml` (native + ASan/UBSan)**: **Adopted** immutable digest `sha256:ccd17cf56bae875af61bd8c5f509c4f3b55cb9be06b2bda5b659c23a6afc3171` from main run `49159114250` attempt `1` on PR #10080 ([run `50356778752`, job `155348090849`](https://github.com/rhgrive3/hex-ida/actions/runs/50356778752/job/155348090849), `a14df7543c`, 2026-12-18). Step timings: queue `24s`, `Select verified production toolchain` `23.0s`, `Install clang++...` `0.0s` (skipped), `Restore read-only native ccache` `2.0s` (warm restore hit on `hex-ccache-native-ubuntu24-llvm18-sha256:ccd17cf56bae875af61bd8c5f509c4f3b55cb9be06b2bda5b659c23a6afc3171-6da0d27ffcf9c529aa97bb7740bc8dd60cbf51c5b6faf107026a830b2c89a351`), `Restore read-only sanitize ccache` `1.0s` (warm restore hit on matching `hex-ccache-sanitize-...` key), `Run C++ native test suite` `60.0s`, `Run C++ native test suite with ASan+UBSan` `117.0s`, total job `217s`.
- **Expected `host-llvm18` fallback on `source-identity.sh` edits**: PR #10075 (`820847d4b0`) and PR #9993 (`46a09340fc`, `6a5a73922e`) modified paths covered by `tools/ci/toolchains/source-identity.sh` (e.g., `scripts/run-cpp-native-tests.mjs`), so `registry-wasm` (`153679075971`, `154464149847`, `154556143604`), `G-RECOMPILE` (`153679073939`), and `cpp-native` (`153679074000`, `154556143855`) logged `Toolchain image unavailable (no successful compatible main publication); full host LLVM 18 path, WASM split disabled.`
- **`registry current-source WASM` (WASM consumer)**: Through 2026-12-18, no observed rebuild used `sha256:ccd17cf...`. Across all inspected rebuild runs from `2026-12-13` to `2026-12-18` (`49827290709`, `49854564583`, `49859151293`, `49861716366`, `49863140161`, `49870487620`, `50098685791`, `50124789297`), every rebuild fell back to `host-llvm18` (`Select verified production toolchain` `9–13s`, `Install WASM build toolchain` `11–39s`, `Restore read-only WASM ccache` `1–2s`, `Rebuild exact-head generated projection` `80–142s`, `Upload` `2–3s`).

### 6.3 Repeated latency, queue, runner-seconds & cancellation stats (including unfavorable data)
- **`pr-fast-gate.yml` last 100 runs** (`2026-12-16T01:22:50Z..2026-12-18T18:37:54Z`): `success=32`, `failure=16`, **`cancelled=52` (52.0% cancellation rate)**. Recent 60-run window showed **`39/60` (65.0%) cancelled** (burst pushes on Dependabot PRs `#10080`/`#10081` and `#10079`).
- **Reproducible sampling method**: `gh api repos/rhgrive3/hex-ida/actions/workflows/pr-fast-gate.yml/runs?per_page=100`, taking the first 15 runs with `conclusion in ('success', 'failure')` (`50362536013`, `50362448277`, `50356943774`, `50356778705`, `50354453598`, `50353885055`, `50124789297`, `50124458487`, `50124334184`, `50105146274`, `50105003308`, `50104428577`, `50098685791`, `50097767662`, `50084348118`) and reading `/actions/runs/{id}/jobs?per_page=20` with `queue = max(0, started_at - created_at)`, `dur = max(0, completed_at - started_at)`, `runner-seconds = sum(dur)` across non-skipped completed jobs (nearest-index P95 `s[round(0.95*(n-1))]` for the ascending, zero-based sample `s` of length `n`, excluding rerun-skewed `updated_at`):
  - `fast` queue (`n=15`): min `0.0s`, P50 `330.0s`, P95 `960.0s`, max `1642.0s`.
  - `fast` duration (`n=15`): min `78.0s`, P50 `112.0s`, P95 `133.0s`, max `135.0s`.
  - `registry current-source WASM` queue (`n=9`): min `0.0s`, P50 `426.0s`, P95 `545.0s`, max `545.0s`.
  - `registry current-source WASM` duration (`n=9`): min `12.0s`, P50 `18.0s`, P95 `174.0s`, max `174.0s` (bimodal: skip vs rebuild).
  - `registry pr-fast (1/3..3/3)` duration (`n=27`): min `344.0s`, P50 `420.0s`, P95 `665.0s`, max `693.0s`.
  - Total runner-seconds per completed run (`n=15`): min `85.0s`, P50 `1410.0s`, P95 `1610.0s`, max `1637.0s`.
- **Shard setup/transfer sample (`run 50353885055`)**: `checkout` `9–12s`, `setup-node` `2–5s`, `npm ci` `4–5s`, `Install frozen LLVM 18` `0–6s`, `Restore projection` `0s` (not rebuilt on this run), test execution `324s`/`397s`/`539s`, `Upload summary` `1–2s`.
- **Unfavorable queue variance on `cross-binary-accuracy.yml` `prepare-*`**: run `49870946103` queued `3–4s`, whereas run `50106629913` queued `1205–1647s` (20–27 min) and run `50023152734` queued `1927–2061s` (32–34 min). Queue contention dominates E2E wall clock far more than compiler setup.

### 6.4 Production consumer logs on 2026-12-19

Both jobs on [PR #10090](https://github.com/rhgrive3/hex-ida/pull/10090) at `427a1fc9736eca29eeb594fe93867e7307b0f0a3` selected `HEX_CI_TOOLCHAIN_PROVIDER=image` and the full digest in §6.1. Each cache key combines `hex-ccache-<consumer>-ubuntu24-llvm18-`, that digest, a hyphen and the suffix below. Durations use the first and last runner log timestamps and exclude queue time.

| Consumer | Restored cache key suffix | Duration | Evidence |
|---|---|---|---|
| [wasm](https://github.com/rhgrive3/hex-ida/actions/runs/50461413457/job/155702419671) | `9d65536708edae962187d90892b484bb54bf4501aa048ce9b7b1aaf7eecc139b` | 129.8 s | Split build enabled, 72 C++20 units, 3,583,683 bytes. Cache restore took 2.2 s. The log omits translation-unit hit counts. |
| [quality](https://github.com/rhgrive3/hex-ida/actions/runs/50461413431/job/155701635856) | `7dce9301a9f214a61c9e05db9a260787806cb4bc11c6dafbf629964f496bd6b6` | 177.1 s | G-RECOMPILE recorded 136 hits and 144 misses. All 5,000 functions were compared with `39f0a3eaa`, with 3,163 Clang passes on each side and no changed functions. |

Issue #10034 remains open. These two jobs each provide one production sample. A controlled comparison of same-head host and image runs, cold and warm builds, and end-to-end PR latency under comparable load remains outstanding.

## PR runner cost after #10278

The comparison uses the successful PR fast gate runs for #10274, #10273,
#10276, #10277 and #10278. Add the durations of all executed jobs in the
workflow, including overlapping jobs. Their mean was 2,013.6 runner-seconds
per code event, or 2,061.4 per PR including two metadata runs on #10277.
The 30% targets are at most 1,409 and 1,442 whole seconds respectively.
Record elapsed time separately. Runner load and the need for a native
rebuild vary, so one observation cannot establish a sustained improvement.

- When the PR producer supplies a projection, pr-full still checks both hashes.
  Otherwise only a PR targeting main can use its committed engine. Resolve the
  merged manifest's source commit, verify its train fingerprint and ancestry,
  compare all native inputs, and verify both blobs against main, HEAD and disk.
  Missing history, changed inputs or legacy C targets keep the local build.
- The x86 shard starts both cached browsers before omitting provisioning.
  A missing dependency or broken browser still invokes the pinned installer.
- LPT places the serial userscript readers together. Each keeps its own weight
  and test process, and the private build remains on one runner.
- Each registry runner keeps Node 22 module bytecode under its temporary
  directory. No cache archive or test verdict crosses job boundaries.
- In #10281 a bot body edit started another 142-second fast job while
  the source job was running. Every PR event publishes a separate
  `PR metadata` verdict for G-ORDER and G-GENERATED. Both run against an
  exact checkout with full Git history. Source events need only two
  scripts and two data files, with no npm install. A corrected phase or label can replace
  its own initial failure on the same SHA. Label and edit events still
  run the remaining live WO-2 gates on the same runner, sharing a single
  full checkout and Node setup even if the declaration fails. Neither
  verdict can replace the required `fast` source checks or their five WO-2 unit
  suites. Any failure blocks final-head admission. On #10283 GitHub
  reported `fast` missing after a second run of the same workflow on a
  body edit. Keep both initial and corrected declarations in the separate
  `PR metadata validation` workflow. Source events alone own `fast` and
  schedule relevant accuracy work after it succeeds on non-draft PRs.
  Correcting a declaration therefore needs no second source run. Manual
  recovery still checks phase order in the exact-head workflow.
- The first pr-full job on #10281 spent 34 seconds provisioning Binaryen
  without building WASM. Only the local build requires it. Keep the frozen
  LLVM checks on every path, and treat untracked native inputs as a cache miss.

### Follow-up measurements on #10281

The first two revisions used 2,188 and 1,972 runner-seconds including
metadata. The second still spent 1,380 seconds inside the three pr-fast
registry commands. The following changes address work within those jobs
and the repeated event checks. Their effects must be measured on the new SHA.

- Keep one frozen compiler inventory in each of the two regression processes
  that previously launched version probes for every case. Retain every actual
  compile, execution, diagnostics check and sanitizer flag probe.
- Use a separate temporary Node bytecode directory for the 95 core files.
  The core command, registry and individual test processes remain independent.
- Refresh slow pr-fast rows using the largest positive observation from
  runs 52819662632, 52820230466, 52827615711, 52834934497 and 52869377432
  via buildTimingTable. Update a row only if it or a sample reached 10 s.
  Account for the 27 s browser preparation and 21 s userscript build in
  scheduling only, each at the cost of four occupied workers. Group the
  serial readers before ranking so one private build is charged exactly once.
  A balanced assignment can reduce elapsed time but does not establish any
  reduction in total work.

### Removing duplicate starts on #10281

[Run 52876730527](https://github.com/rhgrive3/hex-ida/actions/runs/52876730527)
used 1,775 runner-seconds, including 1,280 in the three pr-fast test
commands. Elapsed time was 574 s. There were no metadata jobs on this
revision. The 13.9% saving against the five-PR mean leaves 333 whole
seconds to reach the 30% target. These are the measurements **before**
the following changes.

- The dispatcher checked out a second copy of an irrelevant diff and used
  15 s. Run the canonical path classifier on the clean fast checkout first.
  Only an explicit negative omits the write job. A missing output retains
  the existing dispatch path, which checks the diff again in a fresh
  checkout and verifies the live branch head before sending a request.
- The cached WebKit build lacked libevent. The full installer fetched
  222 MB. On a cache hit and failed probe, try the Ubuntu 24.04 libraries
  for the headless Worker test using the native step's package index.
  Open pages and check Worker and WebAssembly in both engines. Fall back
  to the normal Playwright installer on a miss, failed repair or failed
  second probe. The full browser matrix remains mandatory.
- Nine batched files fell back to individual execution. For seven of them,
  Node 22 locally emitted a file completion without a file summary. The
  registry now sets `batch: false` for those assertion scripts and the
  VM re-exec wrapper. Each goes straight to the ordinary `node --test`
  path in the parallel pool. All other files still require positive
  per-file evidence for batch acceptance. An ambiguous result retains
  the individual fallback.

[The following run](https://github.com/rhgrive3/hex-ida/actions/runs/52879387552/job/163704230239)
timed out during native provisioning on shard 3. The runner mirror took
58 seconds to fetch a 14.9 MB index. Nothing after reading package lists
was logged before the step timed out, so no test-time saving can be inferred.
The other two native setups took 16 and 20 seconds.

[Run 52880869066](https://github.com/rhgrive3/hex-ida/actions/runs/52880869066)
completed in 1,759 runner-seconds. Individual fallbacks fell from nine to
two and the irrelevant dispatcher was skipped. The initial staging strategy
tried the runner's stale package lists first. Package rotation caused HTTP
404s for GCC and QEMU, and again for WebKit. Native setup took 118 s across
the three jobs, up from 67 s on the previous complete run.

Refresh only Ubuntu's signed indexes before staging packages. Share the
chosen source with the cached browser repair. If the mirror cannot refresh
or stage the packages in time, use signed Noble indexes from Ubuntu's main
and security archives. Install the staged packages once with downloads
disabled. The existing eight-minute step limit, tool versions and cross-target
smoke checks still apply. Never retry a failed package installation.

### Overlapping independent work on #10281

Run 52883847284 took 1,576 runner-seconds, including 35 s for the three
checkouts, 11 s for Node setup and 78 s for the native toolchains. The
host-only installation can start in a private temporary directory while
checkout and Node setup run. Join before npm, with an eight-minute deadline
from the start of setup. Publish compiler paths and the package source only
after all probes and the cross-target smoke test succeed. The installation
step now measures launch time and the join measures the remaining wait.

The 332 s verifier in shard 1 started about 144 s into the pool. For a
pr-fast LPT pool, move only its largest unit to the front if it requires
more than half the average work per worker and would otherwise finish
after that average given the preceding work. Preserve the relative order
of all other units, batch membership, per-file limits, serial barrier and
report order. Sorting every unit by duration previously caused timeouts.

Replaying four recorded sets of file durations against the same four
slots gives the following **estimates** for the first shard. Neither other
shard changes order. Replay holds durations fixed and cannot model the
effect of contention on individual tests.

| Run | Previous order (s) | One unit first (s) |
| --- | ---: | ---: |
| 52876730527 | 501 | 458 |
| 52880869066 | 527 | 488 |
| 52882342578 | 577 | 538 |
| 52883847284 | 505 | 463 |

### Sharing the Phase 8 serial observation on #10281

The DCE premise test decompiled all 135 functions a second time to read
their IR. It used the same indices, frozen toolchain, deep profile,
deterministic transforms and 20,000 ms allowance as the serial corpus test.
Use the existing retaining observer for that serial pass and check each
semantic function's use lists there. Compare the retained IDs with the
entire frozen inventory before reading the IR. The two-worker comparison,
verifier, repeatability and production-mode runs are still independent.
The DCE unit file also checks that omitting each kind of use is detected.

The previous DCE file took 79–140 s in five runs, or roughly 20–35
runner-seconds at four-way concurrency. This is the old cost, not a
measured saving. Remove its obsolete timing so LPT uses the standard
fallback until it has a new sample. The new split puts Wrangler's embed
build on the same shard as both userscript readers. Run serial readers
before build writers and preserve path order in the summary.
