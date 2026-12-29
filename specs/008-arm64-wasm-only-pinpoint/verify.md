# Verification: ARM64 automatic analysis without a JavaScript fallback

Before: `1874caef6` (#10227). After: this branch. Same machine, same browser, same probe (`tests/perf/bainary-ux-probe.mjs`, the repaired one), one run after the other. The file is `bainary-test` (46,402,912 bytes, arm64). The "after" run used `--no-js-fallback`: an engine event that JavaScript would answer throws in the page and in every worker. All nine scenarios ended without an error.

| Metric | Baseline of 4c50d85 | Before | After |
|---|---|---|---|
| `readAt` calls (load) | 68,258 | 212 | 212 |
| `abort` listeners added (load) | 68,271 | 643 | 326 |
| `resolvePointer` round trips | 9,995 | 9,995 | 56 (`resolvePointers`, one per block) |
| functions-search, early | 0 hits, 30,776 ms | 2 hits, 8,306 ms | 2 hits, 6,322 ms |
| functions-search, late | 20 hits, 2,288 ms | 1 hit, 326 ms | 1 hit, 283 ms |
| strings-scan | 2/15 regions, not effective | 15/15 after a press | 15/15 by itself |
| xrefs-stress | empty 20, non-empty 0 | empty 17, non-empty 3 | empty 0, non-empty 20 |
| pinpoint `writeEvidence` (20 goals, 10 candidates each) | 0 | 61 | 49, plus 4 answers by saved value |
| pinpoint `maxHop` | 0 | 3 | 1 |
| pinpoint answers with offset and write instruction | not measured | 11 | 14 |
| pinpoint, median time per goal | not measured | 4,780 ms | 1,631 ms |
| pinpoint goals that ended in an error | not measured | 1 | 0 |
| decompile-sample, shown by the JavaScript renderer | 200/200 | 5/200 | 0/200 |
| decompile-sample, rejected by the engine | not measured | 15/200 | 2/200 |
| `unknown-call-arguments` | 33 | 128 | 132 |
| `function-end-unproven` | 7 | 2 | 2 |
| functions of 40 B to 16 KB styled by the engine, of those it decompiles | not measured | not measured | 766 of 766 |
| engine events answered by JavaScript, all scenarios | not measured | 1,115 | 0 |
| JavaScript heap peak (load) | 109.3 MB | 302.2 MB | 322.7 MB |
| Browser private memory peak (load) | not measured | 1,421 MB | 1,407 MB |
| Browser private memory peak (pinpoint) | not measured | 2,397 MB | 2,211 MB |

How to read it:

- Part of the zeros of the 4c50d85 baseline were faults of the probe: it read rendered rows instead of results, looked for texts that newer reasons no longer contain, and took a notice for a fallback. The repaired probe runs on both versions, so compare "Before" with "After".
- `writeEvidence` and `maxHop` fall because four goals (money, score, medal, level) now have one answer instead of ten candidates. The probe counts candidates. Their answer names the place and the writing instruction, which the row below counts. The 3 hops of "before" belonged to the ten medal candidates.
- `unknown-call-arguments` counts functions that say so. The engine now shows 13 functions that it rejected before (5 of them came from the JavaScript renderer), and each says what it does not know.
- The 14 answers are 8 different places. Seven goals without a saved value of their own (HP, attack, defense, damage, stamina, speed, cooldown) share one ambiguous candidate, and the screen calls it a candidate. Money, medal, level, score and login are `likely`.
- Memory peaks vary by 10 to 20% between runs. An earlier run of this branch had 290.8 MB of heap on load and 2,724 MB in pinpoint.
- The probe reports 2 timeouts in decompile-sample. They are the two rejected functions: the screen says why at once and offers Assembly, but the probe does not know that page.

## Ground truth

`scripts/eval-pinpoint-ground-truth.mjs`, six known functions: rank 1 for all six before and after (MRR 1.000). 4.6 to 14.2 s per question before, 1.4 to 3.5 s after. The automatic overview ranks money, medal, level and score first (score was second) and takes 30.5 s (31.9 s before).

## Tests

- `tests/`: 1,931 files around the change, run one by one. No file is worse than `main`. About 95 files fail on both here, for want of WebKit, a cross compiler, QEMU or fixtures. CI runs the whole registry.
- `scripts/run-quiet-command.mjs`: `bainary-remediation:test`, `core:test` and `wasm-memory:test` pass. `invariants:test` stops at `machine-effects`, which needs WebKit; its Chromium half passes.
- `cpp/tests`: 126 of 129. The other three need an ARM64 cross toolchain or a sanitizer runtime that this machine lacks, and fail on `main` as well.

## Review

Nine rounds by readers who had not written the code (memory safety, boundary round trips, fallback residue, overfitting). Every finding was reproduced, fixed and given a test. Round 8 found that JavaScript still laid out the larger functions without saying so. The cause was an inline `union` taken for a declaration, and structuring passes that never gave their space back. Round 9 stressed the new reclaiming with poisoned memory (20,159 reclaims, same output). The findings of the automatic review on the pull request were fixed too: the verdict on a saved value is now the engine's.

## Open

- A function over the engine's work budget (from about 1,500 lines) is shown with less folding. One that finds no room is shown unstyled, and the screen says so. None of 766 sampled functions was.
- 2 of 200 functions are rejected by the engine. The screen offers Assembly.
- Early function search takes 6 s, nearly all of it for reading the file's symbols.
- WebKit and a real iPad were not available here. CI covers WebKit.
