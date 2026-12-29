# Verification: ARM64 automatic analysis without a JavaScript fallback

Before: `1874caef6` (#10227). After: this branch. Same machine, same browser, same probe (`tests/perf/bainary-ux-probe.mjs`, the repaired one), one run after the other. The file is `bainary-test` (46,402,912 bytes, arm64). The "after" run used `--no-js-fallback`: an engine event that JavaScript would answer throws in the page and in every worker. All nine scenarios ended without an error.

| Metric | Baseline of 4c50d85 | Before | After |
|---|---|---|---|
| `readAt` calls (load) | 68,258 | 212 | 212 |
| `abort` listeners added (load) | 68,271 | 643 | 325 |
| `resolvePointer` round trips | 9,995 | 9,995 | 56 (`resolvePointers`, one per block) |
| functions-search, early | 0 hits, 30,776 ms | 2 hits, 8,306 ms | 2 hits, 6,862 ms |
| functions-search, late | 20 hits, 2,288 ms | 1 hit, 326 ms | 1 hit, 346 ms |
| strings-scan | 2/15 regions, not effective | 15/15 after a press | 15/15 by itself |
| xrefs-stress | empty 20, non-empty 0 | empty 17, non-empty 3 | empty 0, non-empty 20 |
| pinpoint `writeEvidence` (20 goals, 10 candidates each) | 0 | 61 | 49, plus 4 answers by saved value |
| pinpoint `maxHop` | 0 | 3 | 1 |
| pinpoint answers with offset and write instruction | not measured | 11 | 14 |
| pinpoint goals that ended in an error | not measured | 1 | 0 |
| decompile-sample, shown by the JavaScript renderer | 200/200 | 5/200 | 0/200 |
| decompile-sample, rejected by the engine | not measured | 15/200 | 2/200 |
| `unknown-call-arguments` | 33 | 128 | 132 |
| `function-end-unproven` | 7 | 2 | 2 |
| engine events answered by JavaScript, all scenarios | not measured | 1,115 | 0 |
| JavaScript heap peak (load) | 109.3 MB | 302.2 MB | 290.8 MB |
| Browser private memory peak (load) | not measured | 1,421 MB | 1,324 MB |
| Browser private memory peak (pinpoint) | not measured | 2,397 MB | 2,724 MB |

How to read it:

- Part of the zeros of the 4c50d85 baseline were faults of the probe: it read rendered rows instead of results, looked for texts that newer reasons no longer contain, and took a notice for a fallback. The repaired probe runs on both versions, so compare "Before" with "After".
- `writeEvidence` and `maxHop` fall because four goals (money, score, medal, level) now have one answer instead of ten candidates. The probe counts candidates. Their answer names the place and the writing instruction, which the row below counts. The 3 hops of "before" belonged to the ten medal candidates.
- `unknown-call-arguments` counts functions that say so. Ten more functions than before are shown by the engine at all, and each says what it does not know.
- The pinpoint peak rises by 327 MB. The engine keeps whole-program tables that JavaScript did not build, and each instance has a larger work area.

## Ground truth

`scripts/eval-pinpoint-ground-truth.mjs`, six known functions: rank 1 for all six before and after (MRR 1.000). 4.6 to 14.2 s per question before, 1.7 to 4.2 s after. The automatic overview ranks money, medal, level and score first (score was second). The overview itself takes 43.7 s instead of 31.9 s, because it now reads every code section and the saved values.

## Tests

- `tests/`: 1,158 files run one by one. No file is worse than `main`. About 80 files fail on both here, for want of WebKit, a cross compiler, QEMU or fixtures.
- `scripts/run-quiet-command.mjs`: `bainary-remediation:test`, `core:test` and `wasm-memory:test` pass. `invariants:test` stops at `machine-effects`, which needs WebKit; its Chromium half passes.
- `cpp/tests`: 126 of 129. The other three need an ARM64 cross toolchain or a sanitizer runtime that this machine lacks, and fail on `main` as well.

## Review

Seven rounds by readers who had not written the code (memory safety, boundary round trips, fallback residue, overfitting). Every finding was reproduced, fixed and given a test. The last round found nothing of high severity.

## Open

- Large functions: the engine leaves about 4% of the 1 to 16 KB functions of this file without the reading style, for want of room, and another 6% over its work budget. The screen shows the engine's plain text and says so.
- 2 of 200 functions are rejected by the engine. The screen offers Assembly.
- Early function search takes 7 s, nearly all of it for reading the file's symbols.
