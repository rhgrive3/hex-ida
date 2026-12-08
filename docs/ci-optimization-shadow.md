# CI optimization candidate (shadow only)

This document describes experimental result reuse and toolchain verification. Production runner and shard changes are documented separately in `ci-runner-optimization.md`; required coverage, waivers and quality thresholds remain in force.
The shadow workflow cannot issue admission evidence. Do not activate result reuse until protected
workflow identity and independent artifact verification are deployed and tested.

## Components

- cache-contract: domain-separated digest keys; stage-specific G-RECOMPILE invalidation; receipt (including an independently authenticated whole-receipt digest)
  decision with trust, expiry, attempt, coverage and revocation requirements; adaptive shard planner.
- verify-receipt: Ed25519 verification against a pinned protected issuer, signed whole-receipt binding,
  result-byte SHA-256, actual archive digest and independent observed-run status. Key provisioning, protected signer and
  GitHub run observer deployment are not included in this candidate.
- observe-protected-run: read-only API contract for exact main push workflow, run attempt, artifact, revocation and recheck. The API transport, protected policy provisioning and verified artifact download remain deployment work.
- input-manifest: hashes real checkout bytes, validates Git object identity, tracks path and mode,
  rejects dirty, unresolved LFS, symlink/gitlink and untracked input roots. Caller must establish
  complete closure, immutable execution environment and actual external input digests.
- compiler-cache: opt-in local compiler caching, strict preprocessor mode and compiler-content check.
  HEX_CI_CCACHE=1 enables explicit single-object invocations; HEX_CI_SPLIT_NATIVE=1 or
  HEX_CI_SPLIT_WASM=1 additionally enables the corresponding split build experiment. Unset these
  switches for the original commands. Production native and quality workflows now opt into compiler caching; PRs restore only and main push warms the shared cache. No trusted CI result reuse is enabled.
- toolchains: image recipe requires an immutable Ubuntu base digest, signed apt snapshot and exact
  package versions plus a complete installed-package inventory digest. The image recipe covers native/WASM tooling; Node setup remains separate and pinned. Build and publish only in protected workflow; verify full package closure and
  actual installed compiler binaries, image digest, runtime, oracle and fixture hashes.
- shadow-plan: estimates shard schedules from the existing timing table; not real p95 and not an
  execution manifest. It is advisory; production uses three pr-fast shards and one pr-full shard.

## Deployment gates (not yet satisfied)

1. Run Node tests and full registry; cold/warm builds and artifact equivalence for native and WASM,
   including ASan/UBSan; verify flags, linker ordering, exports, bytes, differential oracle and failure behavior.
2. Establish protected producer and verifier identities; validate GitHub run/attempt/check status,
   artifact digest, exact test coverage, policy, expiry and revocation independently. No PR-controlled
   source may mint trusted receipts. Do not read executable cache from untrusted PR into main.
3. Resolve and record the toolchain base digest, signed snapshot, complete package versions, image
   digest, and measure startup cost. Do not invent these values.
4. Integrate quality keys with the actual G-RECOMPILE native/chunk/Clang/report storage, including
   exact output bytes, full dependency closure, fixture and toolchain digests, and exact current
   base comparison. Existing measurement and baseline policy remains unchanged until then.
5. Integrate shard plans with the current registry selector (including waiver/time-dependent rules,
   isolated serial entries, dynamic dependency discovery and exact manifest coverage), keep stable
   protected checks, and compare against real queue/runner telemetry.
6. Run independent adversarial review and cold-vs-warm CI in shadow, then enable features separately.
   Any missing or ambiguous evidence reruns the original check. Cancellation and final-head
   admission stay fail closed.

Do not treat the presence of the prototype policy functions or this document as evidence that
production CI is already accelerated or that independent review has passed.

The signer must issue a detached receipt after upload, outside the artifact it authenticates; the artifact ID is signed and the API-reported archive digest must match actual bytes. The protected caller still needs a bounded archive reader and trust-policy provisioning. No production reuse is enabled.

Clang syntax memoization (both process-local and persistent) is disabled in the corpus meter: the fixed stdint prelude resolves mutable headers, and compiler/executable identity alone does not bind them. Native chunk storage and compiler-object caching remain available. A complete immutable header closure must be demonstrated before restoring syntax reuse.

The shadow workflow now runs uncached/cold/warm native and sanitizer suites, byte equality for known generated WASM projections, and exact comparison of G-RECOMPILE report fields over the full 5,000-function corpus. These jobs are not required production gates and intentionally do not share cache across runs. Runner time and cache stats must be inspected before activation.

The advisory plan uses the real registry selector and validates the exact union of selected test identities against the existing lane. It reports executable --shard i/n arguments only when the actual partition satisfies the estimated budget. It still does not alter required check names or the production matrix.

Shadow corpus equality includes one record per corpus function (native status, tier, SHA-256 of exact emitted C and Clang outcome). Native chunk parsing rejects missing, duplicate or foreign indexes. Aggregate metrics alone cannot certify equivalence. Every declared manifest root is mandatory; optional roots must be explicitly modeled in future policy, never silently ignored.

WASM equivalence now consumes a producer-emitted inventory (explicit optional group presence and both binary/JS hashes); the registry planner evaluates every feasible actual runner partition, not just a hypothetical LPT recommendation. Docker recipe syntax has a preflight regression test; actual image build remains outstanding.

Every inventory-enabled shadow build removes declared generated outputs before invoking the compiler and refuses a pre-existing inventory file. A successful no-op build cannot inherit reference output bytes. Default production builds do not remove outputs in advance.

G-RECOMPILE native chunk storage is wired behind a same-job ephemeral cache directory/scope. Keys bind executable bytes, exact input, timeout and runner environment; cached native records are parsed and coverage-checked again, corrupt entries rerun. Clang outcomes are always evaluated fresh. The shadow job exercises the native store. No result store is restored from PRs or used to admit a protected check. The production gate rebuilds and remeasures exact base and head in one job, records matching compiler/flags provenance, and does not reuse historical reports without immutable toolchain/header evidence.

Protected-result reader implementation: read-only gh API transport, strict bounded single-result ZIP extraction, detached signature and archive-byte verification, and post-download run-attempt recheck. It returns only authenticated result bytes, never executes an artifact. Protected issuer configuration and deployment into admission remain outstanding.

The toolchain-image shadow job resolves the real Ubuntu base digest, a signed dated Ubuntu archive snapshot, exact direct package versions and the complete dpkg inventory, then rebuilds the image from those pins and runs offline native, AArch64/QEMU and WASM smoke checks. It uploads the lock information and CA bundle for reproducibility, not an executable image or registry publication. The public CA bundle is hashed; APT signatures remain required. Reference: https://ubuntu.com/server/docs/how-to/software/snapshot-service/.

The separate CI optimization shadow workflow runs weekly or by manual dispatch; it does not run automatically on pull requests or workload-file changes. The pinned toolchain image workflow has its own manual dispatch. Qualifying path-filtered pull requests run a read-only exact-head shadow proof, and qualifying pushes to `main` can publish; ordinary pushes to `ci/optimize-*` no longer start a duplicate proof. Neither workflow is a second automatic production gate on every PR. GitHub requires the workflow file on the default branch for manual dispatch, and weekly schedules also run from the default branch. The existing production gates continue to test ordinary source and registry changes.

Observed toolchain build at 46bdc68: https://github.com/rhgrive3/hex-ida/actions/runs/47867632978/job/146798160163, lock artifact 16081551905. Base ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391, snapshot 20261205T000000Z, package closure ade277ee5dd272efd2b666918731edb679591e2b7828a2fcdeca7a688d159c0b. Image was built and offline smoke checks passed; this is not a registry-published image or a production runner deployment.
