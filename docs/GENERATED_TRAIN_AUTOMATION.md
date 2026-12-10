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
