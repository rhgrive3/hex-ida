# WO-2 Required GitHub Branch Protection Settings for `main`

Per `docs/work-orders/WO2_REPO_INTEGRITY.md` (§4.6 & §7), GitHub branch protection rules on `main` must be configured by a repository administrator in **Settings → Branches → Branch protection rules** (or **Rules → Rulesets**).

## Recommended Ruleset for `refs/heads/main`

1. **Require a pull request before merging**
   - Dismiss stale pull request approvals when new commits are pushed.
   - Require conversation resolution before merging.
2. **Require status checks to pass before merging**
   - Enable **Require branches to be up to date before merging** (exact-head verification).
   - Required status checks:
     - `fast` (`PR fast gate` — includes `G-REGISTERED`, `G-STRENGTH`, `G-EVIDENCE`, `G-SILENT`, `runtime-size-gate`)
     - `PR metadata` (`PR metadata validation` runs `G-ORDER` and `G-GENERATED` on source and metadata events, with additional live WO-2 base checks on edits)
     - `registry pr-fast (1/3)` … `registry pr-fast (3/3)` (`pr-fast-gate.yml` — runs the `pr-fast` lane of `tests/registry/*.json`; known-failing entries fail once their deadline passes)
     - `registry pr-full` (`pr-fast-gate.yml` on PRs, `test-registry.yml` on main and manual runs)
     - `Run C++20 native unit tests` (`cpp-native-tests.yml` — includes ASan+UBSan)
     - `invariant-gates` (`invariant-gates.yml` — once Stage A/WO-1/WO-3/WO-4/WO-5 regressions are green)
     - `browser-matrix` (`ui-regression.yml` — Chromium + WebKit)
     - `userscript` & `embed-browser` (`userscript-host.yml`)
     - `sync` (`generated-sync.yml`)
3. **Restrict direct pushes & force pushes**
   - Block force pushes and branch deletions on `main`.
   - Generated outputs (`wasm/hex_engine.wasm`, `js/core/hex-engine-wasm.js`, `userscript/*`, `MANIFEST.json`) enter `main` exclusively via `generated-train`-labeled PRs.

When changing shard counts, verify the active ruleset against the reported check names before merging; do not remove required coverage or disable conversation resolution.
