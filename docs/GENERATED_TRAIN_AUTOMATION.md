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
  builds and stages the projection in the `sync` job, which G-RED-FREEZE reads,
  but it opens no PR. The daily schedule or a manual dispatch of
  `Generated userscript main sync` publishes the then-current main. A generated
  merge therefore puts open PRs behind main at most once per publication. The
  committed WASM can lag main by up to a day (longer if main moves during the
  run); dispatch the workflow before a deploy that needs newer source.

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

Source PR CI can rebuild and test an exact-head `registry-current-source-wasm` artifact without updating the tracked release files. Passing that job or merging the source PR does not publish a browser build. The main-sync workflow builds the canonical outputs when needed. With the publisher credential configured, a changed projection for the still-current main SHA is published via a separate, protected `generated-train` PR by the daily or a manually dispatched run.

Before deploying from a clean checkout of the current `main`, run `node tools/validation/generated-train.mjs plan`. A result of `true` means the committed projection is missing or stale; dispatch the main-sync workflow (or wait for its daily run), let the matching generated-train PR merge and recheck. The one exception is a provenance-only rebuild: if the main-sync run of that exact main SHA succeeded and its stage step logged `Rebuilt artifacts equal HEAD`, the committed artifacts are current and no PR will follow. `npm run deploy:production` builds the browser bundle from the checkout's existing WASM, not from C++ source. After publication, verify the active deployment identity.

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
schedule. A publishing failure is visible as a failed `publish` job, but does
not turn the independently verified `sync` job red in G-RED-FREEZE. Rerun
failed publishing jobs or dispatch on current main to recover publication.
If `sync` itself failed on a main push, dispatch does not replace push-history
evidence: rerun that push workflow (on the current main revision) or wait for
a newer successful main push. The release workflow re-evaluates all required
main jobs before rerunning freeze-only PR failures, including after a generated
sync workflow completes with a publishing failure. A completed manual main
sync dispatch can also wake this re-evaluation; it does not replace required
push-history evidence. A full rerun can rebuild
after interruption, so the guarantee is one canonical publication per source
SHA, not exactly-once CPU execution.
