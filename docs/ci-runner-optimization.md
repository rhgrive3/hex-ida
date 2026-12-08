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
- **`cpp-native-tests.yml`**: Consolidates standard C++20 native tests and ASan+UBSan onto the same runner on `pull_request` (sharing exact-SHA checkout, `clang++-18`, QEMU/AArch64 GCC, and `ccache` in separate named steps), while preserving the separate `Run C++20 native unit tests (ASan + UBSan)` job on `push: main` for `G-RED-FREEZE` compatibility.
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

The publisher runs the expensive equivalence proof only on toolchain/build-contract changes or explicit dispatch: reference/cold/warm native and sanitizer suites, complete WASM output inventories, and all 5,000 per-function quality evidence records. Cache hits must be observed before publication. The JS registry jobs remain on their existing host runners because their broader dependencies have not been certified inside this compiler image. The initial image cannot be published by a PR: it is published only after a successful main build. If the publication artifact expires or registry access fails, the full host path remains available. No production image adoption or end-to-end speedup has been demonstrated. The configured conditional consumer and WASM cache path must therefore be treated as unadopted for performance accounting; only the production shard/job-count changes and measured command timings are observed, not a measured overall speedup. The [e82f9420 G-RECOMPILE run](https://github.com/rhgrive3/hex-ida/actions/jobs/147191617635) used the host LLVM 18 fallback because no compatible verified main publication was available.

The [f06f42db Shadow run](https://github.com/rhgrive3/hex-ida/actions/jobs/147178761523) skipped publication. Within one image, its WASM reference, cold, and warm build command wall times were 77.731 s, 80.021 s, and 26.002 s, with matching output inventories and 104/104 warm compiler-cache hits. Those one-run command timings demonstrate warm caching in Shadow; they do not include queue time or measure production adoption, a host-vs-image comparison, or PR wall-clock gains.
