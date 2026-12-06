# Independent ARM64 runtime oracle

This standalone diagnostic cross-checks C from a **freshly built candidate
WASM** against the same synthetic ARM64 instructions executed by QEMU. It
does not consume game or third-party binaries, modify tracked generated
artifacts in the product checkout, or report a hosted CI/hardware result.

Requirements: Node 22.12+, Clang and LLD with AArch64 and WASM support,
Binaryen (`wasm-opt`), `qemu-aarch64`, and a host C11 compiler with
UndefinedBehaviorSanitizer. A known working local setup was Clang/LLD
19.1.7, Binaryen 120, QEMU 10.0.13 and GCC 14.2.

```bash
oracle="$(realpath tools/validation/arm64-runtime-oracle/arm64-runtime.mjs)"
sha="$(git rev-parse HEAD)"
candidate="$(mktemp -d)"
evidence="$(mktemp -d)"
git worktree add --detach "$candidate" "$sha"
git -C "$candidate" rev-parse HEAD > "$evidence/source-sha.txt"
(cd "$candidate" && node scripts/build-wasm.mjs) > "$evidence/build.log" 2>&1
(cd "$candidate" && sha256sum wasm/hex_engine.wasm js/core/hex-engine-wasm.js) \
  > "$evidence/wasm-sha256.txt"
HEX_ORACLE_REQUIRE_PASS=1 node "$oracle" "$candidate" "$evidence"
# The generated WASM and embedded JS remain in the disposable worktree.
```

Set `HEX_ORACLE_PATTERN='^combo_'` to select a case-name regex (strict mode
rejects filtered runs unless `HEX_ORACLE_ALLOW_FILTERED=1` is explicitly set;
`HEX_ORACLE_REQUIRE_FULL_SUITE=1` always rejects filtered runs). Filtered
runs never report `fullSuitePass=true`. Set
`CC=clang` to override the host compiler. The ABI fixture wrapper compares
raw 64-bit results, preserving integer sign/zero extension, signed zero and
FMOV NaN payloads. Arithmetic-generated NaNs without a required payload
are canonicalized for comparison. Per-case ARM instruction words, input
results, WASM status/tier/emitter/loss, compiler failures, and output C
are kept beneath the evidence directory.

- `match` is execution evidence for the fixed specimens and inputs, not
  exhaustive proof. Most cases compare numeric values under default FPCR.
- `fail-closed` is accepted only for intentionally isolated specimens
  (portable monitor, explicitly accessed FP environment, or auth state)
  returning the WASM unsupported status. It is **not** executable C
  equivalence. `explicit-loss` is recorded separately, not numeric success.
- A false unqualified complete result, an unexpected error status, output
  mismatch, compiler failure, undefined behavior, or an empty strict
  selection makes `HEX_ORACLE_REQUIRE_PASS=1` fail. Omit that variable to
  collect regression diagnostics even on an older known-bad baseline.
- Ordered-memory specimens compare selected values and stores; this is not
  an inter-thread memory-model litmus suite.
