# Generated projection ownership

The protected main branch accepts source PRs without committed generated
artifacts. After a main push, the single main-sync workflow constructs
the complete canonical projection once (WASM, loader, manifest and facts).
It refuses source changes, deletions, untracked files and uncoupled outputs.
The manifest timestamp is derived from the exact source commit for deterministic
retries. A trusted train build records a source-tree fingerprint and canonical
artifact blob IDs in the manifest. Every main event reconciles against that
last merged projection, excluding live-synced facts from the fingerprint.
Missing or mismatched metadata requires a rebuild, so a facts-only event
cannot discard cancelled source work. A matching generated-only merge skips
the rebuild. Publication uses the exact source SHA and never force-pushes or
writes main. Retries verify and reuse identical existing branch trees.

### Fewer, equally strict trains

- **Publication is daily or manual (CI-TRAIN-DAILY).** A main push still plans,
  builds and stages the projection in the `sync` job,
  but it opens no PR. The daily schedule or a manual dispatch of
  `Generated userscript main sync` publishes the then-current main. A generated
  merge therefore puts open PRs behind main at most once per publication. The
  committed WASM can lag main by up to a day (longer if main moves during the
  run). Workers Builds on main compiles directly from source.

- **Provenance-only rebuilds are not published.** When a main push leaves every
  artifact byte-identical and the manifest differs only in `generatedAt`,
  `baseCommit` and `trainProjection.sourceFingerprint`, `stage` reports `false`
  and no PR is opened. The old fingerprint stays on main, so the next main push
  still rebuilds; nothing can become permanently stale.
- **Superseded trains are closed.** After its own PR is open and main has not
  moved, `publish` closes older `automation/generated-<sha>` PRs of this
  repository whose source is a proven ancestor. Strict up-to-date protection
  already prevents them from merging as they are.
- **Native C++ tests skip a head that changes only `wasm/hex_engine.wasm`.** The
  suites compile `cpp/` and `third_party/` and never read that file. The registry
  lanes still test the committed WASM on every generated head.

## Production handoff

For production, connect the `ida` Worker to this repository in Cloudflare
**Settings → Build**. Select `main` as the production branch, the repository
root and automatic builds on push. Leave the build command empty so the
deploy prebuild runs once. Include C++, headers and build scripts if
configuring watch paths. Use this entire line for **Deploy command** on the
production trigger. It must live in the dashboard, outside the checkout.

<!-- workers-main-command -->
```sh
test "$WORKERS_CI:$WORKERS_CI_BRANCH" = 1:main && test -f scripts/workers-build-wasm.sh && sha="$WORKERS_CI_COMMIT_SHA" && test -n "$sha" && test "$(git rev-parse HEAD)" = "$sha" && remote=$(git ls-remote --exit-code https://github.com/rhgrive3/hex-ida.git refs/heads/main) && test "$remote" = "$(printf '%s\trefs/heads/main' "$sha")" && npm run deploy:production
```

[Workers Builds retries](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#build-settings)
use the current trigger configuration. This command rejects checkouts from
before the in-tree guard existed, even if their old deploy script would
otherwise succeed. Save it as part of activation and verify it on the
production trigger. Keep one publisher for this Worker. The last ref
check and the upload are separate operations. Do not run overlapping
production deploys. On accounts with parallel builds, cancel any older
deployment before retrying the current main build.

On `WORKERS_CI=1` and `WORKERS_CI_BRANCH=main`, the userscript entry point
extracts checksum-pinned Ubuntu 24.04 amd64 build tools in temporary storage.
It rebuilds the engine and JS wrapper in a temporary archive of HEAD, verifies
the output inventory and runs bridge tests before bundling. A failure stops
publication. No git writes or GitHub deployment secrets are required.
Check the Cloudflare build log for the engine size and passing tests, then
confirm the deployed version in Workers Builds. Only the runtime outputs and
identity placeholder leave the temporary directory. The original checkout
stays clean for the existing commit identity check. Workers Builds must supply
`WORKERS_CI_COMMIT_SHA`. The identity step checks the clean checkout against
this SHA and the live GitHub main ref. The deploy command rechecks that ref
just before invoking Wrangler. Stale reruns and unavailable refs stop the
deployment. Retry the current main build if the ref lookup fails.

For the two production userscript routes, the manager's update number is
`2.1.<Unix seconds>.<nanoseconds>` from the immutable Cloudflare version
creation timestamp. It is independent of request order and the daily train.
The loader still uses its original 2.0 bootstrap and encrypted runtime pins.
This needs only the read-only version metadata binding. No storage or
Durable Object migrations are involved. Missing metadata stops the two
update routes with 503 rather than publishing a placeholder.

Use direct deployments of freshly built versions on main. An emergency
Cloudflare rollback restores an old version and its original update number.
Userscript managers do not automatically downgrade. To also update clients
that installed the reverted version, revert the source on main and let
Workers Builds publish a fresh version. Verify `/hex.meta.js` and
`/hex.user.js` report the same newer number.

The daily generated train still maintains tracked release artifacts for
other consumers. Local builds and preview branches use the checked-in WASM.
Local `npm run deploy:production` uses the same Worker timestamp for updates
as Workers Builds. A standalone `npm run userscript:build` keeps the local
release number. Always use the production wrapper for a manual deployment.

Before deploying locally from a clean checkout of the current `main`, run `node tools/validation/generated-train.mjs plan`. A result of `true` means the committed projection is missing or stale; dispatch the main-sync workflow (or wait for its daily run), let the matching generated-train PR merge and recheck. The one exception is a provenance-only rebuild: if the main-sync run of that exact main SHA succeeded and its stage step logged `Rebuilt artifacts equal HEAD`, the committed artifacts are current and no PR will follow. `npm run deploy:production` builds the browser bundle from the checkout's existing WASM, not from C++ source. After publication, verify the active deployment identity.

## One-time activation

Configure repository Actions secret `GENERATED_TRAIN_TOKEN` with a
dedicated machine account's fine-grained credential scoped to this repo,
contents and pull requests write, and issue label access. Do not use the
default workflow token for publishing: it may suppress downstream PR CI.
No token is passed to the build. The token is used only in the separate
`publish` job on trusted main. The `sync` job validates and uploads a binary
patch; `publish` checks out the same source SHA, applies the same-run patch,
and revalidates its tracked paths and coupling before any credential use. The existing `generated-train` label and strict
protected-main checks remain mandatory. Repository auto-merge is currently
disabled; do not bypass protection to publish.

## Contributor protocol

Do not hand-edit or commit generated artifacts, including in a generated
train. Build them ephemerally for source verification. Only the publisher
creates `automation/generated-<main SHA>` branches. Do not merge or rebase
an obsolete generated PR onto newer source; close it and regenerate from
the new main. Manual train exceptions in the existing G-GENERATED policy
are retained until the publisher credential and end-to-end CI have been
verified; therefore this is not yet an enforced bot-only authorization
boundary. The repository owner must explicitly activate that boundary
after proving the new train works. No branch protection changes are made.

Manual workflow dispatch on main provides publication recovery without a
schedule. Investigate a failed `sync` on main independently of open PRs.
A failed `publish` job can be retried without invalidating a successful
`sync`. A full rerun can rebuild
after interruption, so the guarantee is one canonical publication per source
SHA, not exactly-once CPU execution.

## Main CI inputs between publications

On each source push, the existing sync job stages the canonical build and
uploads the manifest and four runtime files for one day. Invariant Gates
uses these files for the analysis and repository lanes. The full registry
and both UI browser jobs take only the WASM binary and wrapper. Each
consumer checks the successful main push
run in this repository, full commit, source fingerprint and artifact blob
IDs. A matching merged train needs no download. The registry and UI jobs can
rebuild their exact checkout when a newer push cancels sync. Manual checks keep their exact
checkout. No test verdicts are reused, and publication remains separate.
