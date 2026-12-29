# x86-64 discovery and whole-program analysis

## Reproduction and scope

Run `npm ci`, then `npm run quality:metrics -- --check-gates` at
`908d8107d1431d0801c8d35b62828b9b07099c43`. The scorecard completes
3/5 valid inputs, including all 3 ARM64 inputs. Both x86-64 cases open
and pass worker metadata analysis. Both stop short of complete discovery
and program analysis. The JS changes here preserve those outcomes.
`node --test tests/x86-64-analysis-completion.test.mjs` exercises the two
product routes and a truncated instruction. Source locations below refer
to the implementation accompanying this report, except where marked base.

The platform worker returned the following evidence with automatic WASM
enabled. Each exact seed has a known exclusive end.

| Case | Executable region | Seed source | Function range | Region bytes |
| --- | --- | --- | --- | ---: |
| elf-x64 | p0_s1 | symbol | [0x401000, 0x401010) | 16 |
| pe-x64 | p0_s0 | exception | [0x140001000, 0x140001010) | 256 |

Both functions contain 15 NOPs followed by RET. PE has another 240 bytes
of zeros inside the executable virtual section. Its raw section is 512
bytes. See `tests/universal-binary.mjs:157-180,185-206`. A zero byte can
start a real x86 instruction. Treating all trailing zeros as padding would
make an unsound absence claim. Replacing the last ELF byte with E8 leaves a
truncated CALL and exactly the same symbol extent.

## Where completion stops

1. `tools/validation/quality-metrics/product.mjs:82-89` checks metadata,
   discovery and program results independently. `js/platform/analysis-result.js:1231-1237`
   distinguishes exact known seeds from exhaustive discovery.
   `js/app.js:1716-1718,1762,1788-1801` asks for regional discovery.
   `js/app.js:1912-1929,1954-1958` also requests a program scan. The
   installed UX uses `js/analysis/demand-driven-runtime.js:646-684,733-738`
   and `js/analysis/shared-app-artifacts.js:683-716` with the same backend.
2. `js/backend.js:631-637,855,1349-1359,1515-1531` sends x86-64 ELF
   and PE to the platform worker. Routing is correct. The classic scanner
   iterates four-byte words and invokes ARM64-specific engine methods
   (`js/worker-legacy.js:1783-1790,2502-2510,2569-2578`).
3. `js/platform/worker.js:342,666-702` passes image function records
   to `hex_auto_structure` operation 21. `cpp/src/analysis/auto_structure.cpp:870-889,1835`
   checks confidence, sorts and deduplicates addresses. It receives no
   instructions. Both replies have `allSeedsExact: true` and
   `discoveryComplete: false`. The gap classifier also leaves non-AArch64
   gaps unknown (`js/analysis/discovery/executable-coverage.js:135-140`).
4. `js/platform/worker.js:344,705-712` immediately returns
   `unsupported-program-analysis` with zero words, calls and references.
   No region bytes are read for this operation. `js/program.js:291-296,438-443,579-592`
   correctly keeps the merged index unsupported. Empty arrays cannot prove
   absence of callers or references.
5. A separate base shortcut at `js/app.js:1729-1734` bypassed the
   producer for 500 starts and 256 KiB even with incomplete metadata.
   Both paths now retain the seeds and report a partial result when a
   scan is deferred. The ARM64 budget applies above 32 MiB of combined
   executable regions with at least 500 exact seeds. This conservative
   scheduling limit prevents the 128 MiB regression before worker reads or
   gap classification start. It makes no claim about instruction coverage.
   See `js/analysis/discovery/function-discovery.js:3-27`,
   `js/app.js:1736` and `js/analysis/demand-driven-runtime.js:580`.
6. `js/symbols.js:138-154` rejects obsolete `skippedLargeExactSeeds`
   claims. `js/cache/analysis-resume.js:191-211` keeps observed edges but
   downgrades the cached scan and the live graph if exhaustive discovery
   cannot be established. Direct program scans also record incomplete
   discovery before merging results (`js/app.js:1954-1958`).
   When discovery finishes, both cache paths check the cause of the
   partial result even if the symbol generation stayed the same. The
   direct path requests a new scan if discovery was the only blocker.
   Independent scan limits keep the result partial
   (`js/cache/analysis-resume.js:113-133`, `js/app.js:1845-1856,3330-3331`).
7. The region-qualified worker reason now reaches both function query
   paths. Graph queries prioritize the unsupported program operation
   (`js/analysis/query/app-adapter.js:2458,2488,2564,2608,2653`).
   A miss in a partial Explorer index has an unknown total
   (`js/ui/explorer-index.js:581-589`). `js/ui/primitives.js:109-120`
   explains the scan limit, metadata limitation and unavailable graph in
   Japanese and English.

## Engine boundary

The checked-in module has SHA-256
`7b45d3a7ba82492f9d52cba3f2075f6fd50f7c0fafed9161d86cc2c933428388`.
Inspect its actual exports with

```sh
node --input-type=module -e '
import { readFileSync } from "node:fs";
const module = new WebAssembly.Module(readFileSync("wasm/hex_engine.wasm"));
console.log(WebAssembly.Module.exports(module).map(e => e.name)
  .filter(name => /x86|program_scan|discovery|auto_structure/.test(name)));'
```

The shared engine is C++20. Only ARM64 exports instruction discovery
and program scanning (`cpp/src/analysis/function_discovery.cpp:63-64`,
`cpp/src/analysis/arm64_program_scan.cpp:887-888,992-993`).
`hex_discovery_records` handles metadata lists
(`cpp/src/analysis/function_discovery.cpp:375-401`). The x86-64 RMW
scanner handles a subset of field accesses
(`cpp/src/analysis/x86_64_rmw_scanner.cpp:1025-1038`).
`hex_x86_64_decode_batch` returns instruction records and can stop at an
invalid record with HEX_OK (`cpp/src/targets/x86_64_decode.cpp:1190-1218`).
None supplies a complete start set or region-wide call and reference index.

The architecture plugin lives at `js/targets/architecture/index.js:311-323`.
Phase 5 exercises 144 compiler cases starting from decoded functions
(`tests/phase5/verification/compiler-corpus-pipeline.test.mjs:137-164`).
The semantic worker request at `js/platform/worker.js:277-292` already
takes a function as input. Experimental browser Pseudo-C and the A1/A6
maturity distinction remain unchanged (`docs/SUPPORT_MATRIX.md:24,32-34`).
Implementing instruction classification or graph decisions in JS on the
automatic path would violate `AGENTS.md:24-34`.

## Proposed engine work and acceptance

1. Add a bounded C++20 region scanner under `cpp/src/analysis/` using
   the existing x86 decoder. Supply validated, file-backed executable
   ranges, exact seed provenance, relocations and limits. Maintain a
   worklist of entries, direct internal call targets and basic blocks.
   Follow branch successors without promoting every branch to a function.
   Track conflicting instruction boundaries and unclassified gaps.
   Report consumed bytes, instruction spans, starts, call sites and
   RIP-relative references with explicit per-region completion and reasons.
   A decoded function alone cannot certify a region. Keep ambiguous PE
   padding partial until a sound classification rule has independent tests.
2. Add a versioned WASM batch interface and bind it through the platform
   worker. Share the scan between discovery and program requests for the
   same binary, slice, region, engine version, inputs and budget. Retain
   instruction boundaries across pages. Check cancellation and generation
   before publishing. Reject short reads, truncation, unsupported encodings,
   unresolved control flow, budget exhaustion and unclassified bytes as
   incomplete. A missing required export must raise AUTO_WASM_REQUIRED.
3. Carry explicit byte offsets and instruction lengths through merge,
   persistence and statistics. `js/program.js:560-572,1794-1815` currently
   converts word counts to addresses using four-byte strides. Preserve
   ARM64 behavior. Require positive evidence for both stages and all
   requested regions before publishing complete results.
4. Verify native and sanitized tests, ephemeral WASM builds via
   `scripts/build-wasm.mjs:393,627-690`, and worker parity against linked
   ELF and PE compiler samples with independent symbol and LLVM disassembly
   oracles. Include direct calls, branches, RIP-relative loads/stores,
   multi-region edges, overlapping starts, indirect calls, truncated pages,
   cancellation, stale generation, caps and missing-engine controls.
   Exercise the installed UX and scorecard paths. Keep the original gates,
   denominators and experimental capability contract. Publish generated
   assets only through the repository's generated train.
