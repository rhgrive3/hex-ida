# Agent tooling

How to use the verification tools available on the development host. Pick
the cheapest tool that answers the question; do not install tools for their
own sake.

## Build and test

| Task | Command |
|---|---|
| Native C++ unit tests (96) | `node scripts/run-cpp-native-tests.mjs [--filter name]` |
| Same, under ASan + UBSan | `node scripts/run-cpp-native-tests.mjs --sanitize` |
| Rebuild WASM from source | `PATH=/usr/lib/llvm-18/bin:$PATH node scripts/build-wasm.mjs` (generated; do not commit in source PRs) |
| Registry lane locally | `CLANG=/usr/bin/clang-18 CLANGXX=/usr/bin/clang++-18 LD_LLD=/usr/bin/ld.lld-18 LLVM_OBJDUMP=/usr/bin/llvm-objdump-18 node tools/validation/run-registry.mjs --lane pr-fast --jobs 6` |
| Registry membership | `npm run registry:check` |
| Lint | `node tests/check.mjs` |

For source-only changes, `pr-fast-gate.yml` rebuilds WASM before the registry
lane. Also validate locally against rebuilt WASM when changing engine output.
`generated-sync` is a manually dispatched userscript workflow, not an automatic
WASM rebuild; publish updated WASM separately when required.

## G-RECOMPILE (5,000-function corpus)

1. `npm run fixtures:large && node tools/decompiler/corpus/build-corpus.mjs --verify-sha`
2. Native runner: `compileNativeRunner()` in `tools/decompiler/quality/measure.mjs`
   is one serial `clang++`. For iteration, write a ninja file that compiles
   each `cpp/src/**/*.cpp` (excluding `*_wasm.cpp` and `ida_*`) plus
   `tools/decompiler/quality/native-decompile-runner.cpp` with
   `sccache clang++-18 -std=c++20 -O2 -Icpp/include -Icpp/src`.
3. `PATH=/usr/lib/llvm-18/bin:$PATH node tools/decompiler/quality/measure.mjs --corpus tools/decompiler/corpus/corpus-v1.json --native-bin <runner> --out <report>`.
   Measure with **clang 18**: clang 14 accepts `-Wint-conversion`
   errors that CI rejects.

## Tool roles

| Need | Tool |
|---|---|
| Code search / structural search | `rg`; `sg` (ast-grep) for syntax-aware rewrites |
| Diff review | `difft` (difftastic) |
| Compiler cache | `sccache` (wrap `clang++-18`) |
| ARM64/x86 encodings | `llvm-mc-18 --triple=aarch64 -show-encoding`, `llvm-objdump-18`, `rz-asm` (rizin) |
| Reference disassembly / emulation / SMT | `/mnt/workspace/.local/venv-re/bin/python` with capstone, unicorn, z3, angr |
| Executing AArch64 code | `qemu-aarch64` + `aarch64-linux-gnu-gcc` or `clang-18 --target=aarch64-linux-gnu` |
| Reference decompiler | `ghidra-headless <projdir> <name> -import <bin> -deleteProject` |
| Sanitizers / fuzzing / coverage | `clang++-18 -fsanitize=address,undefined` (or `thread`, `fuzzer`); `llvm-cov-18`, `llvm-profdata-18` |
| C/C++ static analysis | `clang-tidy-18`, `clangd-18` |
| WASM inspection | `wasm-tools validate`, `wasm-objdump`/`wasm2wat` (WABT), `wasm-opt` (Binaryen), `wasmtime` |
| Heap profiling | `heaptrack` (`perf` is blocked by the container) |
| Workflow lint | `actionlint` |
| GitHub | `gh` (PRs, runs, logs: `gh run view <id> --log-failed`) |
| Library docs | Context7 MCP |
| Browser tests | Playwright (`npx playwright install chromium` when the pinned build is missing) |

Not installed: herdtools7 (no opam on the host); Sail ARM / Alive2 are not
set up. Check them before relying on them.
