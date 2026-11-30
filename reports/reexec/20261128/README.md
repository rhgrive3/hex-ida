# HumanEval-Decompile re-executability — 2026-11-28

> **Historical baseline snapshot (prior to PR #9781)**: The numbers below record the 2026-11-28 measurement at `f71cfaddf954e2972a51ba22a8ae3a94485ce931` (`wasm-summary.json` / `ida-reference-summary.json`). For current re-executability and Gate E measurements on `main`, run `tools/validation/reexec/run.mjs` and `tools/validation/public-benchmark/run-gate-e-live.mjs`.

Measured commit: `f71cfaddf954e2972a51ba22a8ae3a94485ce931` (clean tree). WASM: `wasm/hex_engine.wasm` (SHA-256 in `wasm-summary.json`).
Toolchain: aarch64-linux-gnu-gcc 13.3.0, qemu-aarch64 8.2.2, Node v22.23.5.

| Lane | PASS / 656 | Rate |
|---|---|---|
| Hex ARM64 WASM, raw output | 555 | 84.6% |
| Hex ARM64 WASM, Clean View | 555 | 84.6% |
| Published IDA Pro x86-64 artifact (hex compat header v1, not native IDA, not ARM64) | 434 | 66.2% |

- Hex per opt (raw): O0 141, O1 138, O2 138, O3 138 (of 164). IDA: O0 132, O1 114, O2 101, O3 87.
- Hex engine: 653 WASM, 3 no result (he-079 O1–O3: the original program itself fails on AArch64).
- Hex failures: 92 RUN_FAIL (segfault), 6 COMPILE_FAIL. 48 of the 92 load the stack-protector guard through a GOT slot that is emitted as `static uint64 global_<addr> = 0`.
- Readability is **not** measured here: 622 / 653 WASM outputs are register-level (`uint64 x0 = …`) line-by-line C; Clean View changed 6 / 653 outputs.
- Gate E with this evidence: `humanEvalExecPassRate = 0.846037` → Axis 1 FAIL (needs 1.0); 9 axes UNMEASURED. Verdict: FAIL, not BEYOND_IDA.
