# WO-2 Stage A Audit: `main` Red Check Inventory (`3b97ecdcb` / full suite `cb3f44a21`)

- **Audited `main` HEAD**: `3b97ecdcbad4aa86335e5699ee8e1d2f328bd41f` (`#9914`, docs/ledger only)
- **Latest code-touching `main` SHA**: `cb3f44a21f34e9cd42de3acf4386d647d5ad4746` (`#9913`)
- **Audit date**: 2026-12-03
- **Audit method**: `gh api repos/rhgrive3/hex-ida/commits/<sha>/check-runs?per_page=100` + `gh run view <run_id> --job <job_id> --log-failed` + local Node v22.14.0 reproduction.

## 1. Check Runs Summary (`main @ 3b97ecdcb` & `cb3f44a21`)

| Workflow / Check | Ref SHA | Run ID | Conclusion | Failed Step / First Diagnostic | Root Cause / PR | Owner | Action |
|---|---|---|---|---|---|---|---|
| `C++ Native Tests` | `821b85459` | `47065211251` | **success** | — | — | WO-1 / WO-2 | Green |
| `PR fast gate` | `d3bacc6d1` (PR #9914) | `47070302743` | **success** | — | — | WO-2 | Green (expanding in Stage B) |
| `userscript` (`userscript-host.yml`) | `cb3f44a21` | `47066412231` | **success** | — | Fixed in `#9913` | WO-2 | Green |
| `ai:browser` (inside `ui-regression.yml`) | `cb3f44a21` | `47066412230` | **success** | `agent turn` & `investigation cost` PASS | Fixed in `#9913` | WO-2 / WO-4 | Green |
| `sync` (`generated-sync.yml`) | `cb3f44a21` | `47066412324` | **failure** | `sync-generated-userscript.mjs:170` `refusing to discard local-only source commits before reset: README.md` | `#9376` (`e72db40d6`) diffed `remoteTip` vs `localTip` even when `commits.length === 0` (pure fast-forward) | **WO-2 (L3)** | **Fixed in Stage A PR** |
| `chromium-regressions` (`ui-regression.yml`) | `cb3f44a21` | `47066412230` | **failure** | `pseudocode-layout.browser.mjs`: `chromium/phone-small: pseudocode starts in the upper part of the screen — 0.33` (limit `0.32`) | `#9913` placed `@media (max-width: 899px)` `padding-top: var(--ui-space-1)` *before* base rule `padding-top: var(--ui-space-2)` (cascade override) | **WO-2 (L1)** | **Fixed in Stage A PR** |
| `webkit-regressions` (`ui-regression.yml`) | `cb3f44a21` | `47066412230` | **failure** | (1) `pseudocode-layout`: `webkit/phone-small` `0.33`; (2) `browser.mjs`: `webkit/phone-standard: no page errors — request failed .../js/...: Load request cancelled` | (1) Same CSS cascade bug; (2) WebKit navigation cancelling in-flight subrequests | **WO-2 (L1)** | (1) **Fixed in Stage A PR**; (2) Tracked for L1 follow-up |
| `browser-matrix` (`ui-regression.yml`) | `cb3f44a21` | `47066412230` | **failure** | Downstream aggregator of `chromium-regressions` + `webkit-regressions` | Follows above | **WO-2 (L1)** | Resolves with L1 |
| `embed-browser` (`userscript-host.yml`) | `cb3f44a21` | `47066412231` | **failure** | `userscript-sandbox-browser-e2e.mjs:220`: `iretq: no unproved terminal promotion` (`actual: 'exact-with-intrinsic'`, `expected: 'partial'`) | `trusted-decoder-terminal.js:296` promotes `iret` when `receiverAuthorized` is true in bundled protected worker (32 MiB error already resolved by `#9913`) | WO-1 / WO-4 (`x86_64/effects`) + WO-2 (`L3`) | Needs owner confirmation: revert `iretq` promotion vs update contract with proof |
| `Cross-binary accuracy` (`accuracy`) | `cb3f44a21` | `47066412277` | **failure** | **Sole failure**: `TsumTsum FAIL pinpoint: 97.500% (min 100.000%)` (BattleCats & YWP 100% PASS) | Pre-existing Pinpoint regression | **WO-3** | Confirmed per WO-2 §3.3 (sole failure is TsumTsum pinpoint) |
| `Invariant Gates` (`check-analysis-proof`) | `3b97ecdcb` / `cb3f44a21` | `47070638423` / `47066412292` | **failure** | `semantic-v2`: `integration-final-evidence.test.mjs:68` (`12 !== 14`, `decompiler-semantic.mjs` & `decompiler-switch.mjs` FAIL) | `#9912` ARM64 IR v2 cutover / decompiler output | **WO-1** | Handed to WO-1 |
| `Invariant Gates` (`check-phase45`) | `3b97ecdcb` / `cb3f44a21` | `47070638423` / `47066412292` | **failure** | (1) `tests/phase4/issue-4100-vendor-prefix-kind.test.mjs` (`expected vendor hit for MABanner`); (2) `memory rotate count rules` (test 241) | (1) `#9911` (`6cd54bb09`) added `p.length <= 2` corroboration gate in `js/vendors.js`; (2) `x86_64` rotate semantics | **WO-3** (`vendors.js`) / **WO-1** | Handed to owners |
| `Invariant Gates` (`check-phase8`) | `cb3f44a21` | `47066412292` | **failure** | `phase8`: `issue-4159-nested-clamp.test.mjs`, `committed-view-history.test.mjs` (`phi/8`), `switch-render.test.mjs` (`'incomplete'` vs `'complete'`) | Decompiler/IR provenance changes | **WO-1** | Handed to WO-1 |
| `Invariant Gates` (`check-repo-regression`) | `3b97ecdcb` / `cb3f44a21` | `47070638423` / `47066412292` | **failure** | `phase10` (`#4421`, `#4642`, `#4626`), `phase11` (`#7975` DEX `div-int`), `phase12`, `phase6`, `npm test` (`#2382`, `#3684` MTE `ldgfe`, `#5632` cancelled turn, `#6029` aggregate alignment, `#8309` Swift `arm64_32`) | Pre-existing / `#9906` regressions across runtime, DEX, Swift, ABI, MTE | **WO-1 / WO-4 / WO-5** | Classified by owner below |
| `ida-supremacy-bench` | `3b97ecdcb` | `47072014860` | **in_progress** | Dispatched on exact SHA `3b97ecdcb` to confirm `#9910` (`72b0cff54`) eliminated 10/10 shard timeout | `#9910` already merged on `main` | **WO-2 (L4)** | Monitoring run `47072014860` |

## 2. `exact-candidate` / Stage 1 & Stage 2 Release Blockers (WO-2 §3.2 L4)

Per WO-2 §3.2, `exact-candidate` (`stage1-release-validation.yml`, run `47058562791`) and `stage2-nonphysical-closure.yml` (`47050389267`) remain active release-blocking gates (`stage1-release-blocked: A2, A4, A5, A7`). These criteria MUST NOT be weakened or removed to turn CI green:

| Blocker | Scope | Owner WO |
|---|---|---|
| **A2** | Authoritative decompiler / semantic closure & non-fallback proof | **WO-1** |
| **A4** | Analysis plane / worker isolation & deterministic budget closure | **WO-4** |
| **A5** | Cross-binary evidence graph / Pinpoint accuracy closure (`TsumTsum` 100%) | **WO-3** |
| **A7** | Large-binary / physical-boundary streaming & memory closure | **WO-5** |

## 3. Additional WO-2 Stage A Hygiene Items

- `.tmp-lane1-cpp-L3Q1V4/` removed and `.tmp-*/` added to `.gitignore` (**Done in Stage A PR**).
- `js/userscript/loader.js` `isAllowedEmbedFrame()` changed from fail-open (`return true`) to fail-closed (`return false`) when parent origin cannot be verified, with unit regression in `tests/audit-fix-lane09.test.mjs` (**Done in Stage A PR**).
- `tools/validation/runtime-size-gate.mjs` added to enforce 95% ceiling of `MAX_RUNTIME_BYTES` (**Done in Stage A PR**).
- `tools/validation/no-silent-catch.mjs`: currently `1011` vs baseline `998` (`+13` across 9 files); split per-owner baselines and wired into `npm run check` in Stage B.
