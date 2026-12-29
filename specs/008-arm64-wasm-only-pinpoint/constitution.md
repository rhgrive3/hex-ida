# Constitution: ARM64 analysis runs in the engine only

**Feature**: `008-arm64-wasm-only-pinpoint`

These rules decide every design question below. A change that breaks one is wrong even when a number improves.

1. **One producer.** `cpp/src/analysis/` is the only implementation that computes an ARM64 or ARM64e result shown by the product. JavaScript opens files, runs workers, keeps the state of the screen and draws.
2. **Fail closed, with a code.** A step that the engine cannot do ends in `AUTO_WASM_REQUIRED` (with `domain` and `operation`) or in a named incompleteness reason. It never continues in JavaScript.
3. **The JavaScript mode stays explicit.** `HEX_ENGINE=js` keeps the manual tools and is the oracle of the differential tests. Nothing selects it silently.
4. **No fact about one binary.** Addresses, symbols, strings, class names and counts of a test binary appear in tests and reports only.
5. **Incomplete is said.** A result says `complete` only when everything that could change it was read.
6. **Numbers are measured.** Before and after use the same machine, binary, seed and probe. A probe that measures the wrong moment is fixed first, and both sides are measured again.

Out of scope: new x86_64 or RISC-V features.
