# ARM64 renderer dependencies

[Master invariant 12](HEX_MASTER_ARCHITECTURE.md) defines the engine used by
the browser. [WO1 §7](work-orders/WO1_DECOMPILER_CORE.md) separately requires
reviewed G15 evidence on two distinct exact SHAs before full retirement.
A rejection test or a zero JS result count alone cannot close that gate.

## Product call graph

Paths below are relative to `js/`. An arrow represents a call or request.
The first branch covers interactive queries and translation units.

```text
app.js (browser sets app.engineOnly)
  → ui/product-base.js, ai/ui/hex-context*.js
    → AnalysisQueryAPI → analysis/query/app-adapter.js
      → platform/decompile-rpc.js decompileOffThread
  → script.js and tools → decompileOffThread
  → direct viewers with arm64DisplayOptions → decompile.js decompile

decompileOffThread
  → main thread decompile or tryDecompileFastPath
  → platform/engine-worker.js
    → decompile → decompile.js decompile
    → decompile.fallback → runDecompileFallbackInWorker
      → engine request → tryDecompileFastPath
      → compatibility request → decompileJsFallback

decompile → tryDecompileFastPath
  → tryWasmDecompile → core/hex-engine-bridge.js wasmDecompileArm64Function
    → native output → native coverage and presentation → result
    → strict rejection → AUTO_WASM_REQUIRED → caller or Assembly
```

In strict mode (`engineOnly` or `autoWasm`) the fast path ignores cached
compatibility presentations. A decline throws before the JS renderer can
run. The Worker RPC named `decompile.fallback` also handles large native
requests and fresh-memory retries. Its name alone does not identify a JS
result. The Worker reconstructs symbols, notes and binary state for the same
request. Keep that transport and its cancellation and retry behaviour.

## Non-product call graph

```text
decompile → tryDecompileFastPath → existing canonical presentation or native result
  → on decline → decompileJsFallback → decompile-base.js decompile
    → decompiler/semantic.js decompileSemantic → semantic-core.js
    → decompile-legacy.js decompile → expr.js, type and control-flow helpers

analysis/semantic-function.js → semantic-function-base.js decompileSemanticProjection
  → decompiler/semantic.js → semantic-core.js → shared semantic rendering

report-legacy.js → decompile.js → decompile-base.js → decompile-legacy.js stackNaming
script.js and UI → same re-export chain → decompiledText
```

The synchronous facade still exposes shared helpers and renderer APIs.
A static import of that facade is insufficient evidence of JS rendering.
The base, legacy, semantic and semantic-core renderer entries reject strict
requests directly. `forceLegacyDecompiler` and `semanticIR:false` select
the legacy renderer for compatibility. `_engine:'js'` and `HEX_ENGINE=js`
can select manual JS, including semantic IR. They cannot turn a strict
decompile request into a JS result.

## Disposition

| Dependency | Decision and evidence |
| --- | --- |
| Three conditional calls to the legacy renderer in `decompile-base.js` | Removed. Each private caller already supplies the cached provider. Keep the semantic and compatibility decisions. |
| JS lift admission over native C | Removed. `hex_ida_cleanup` operation 17 decides. A non-strict caller keeps native C with a skipped-style warning if unavailable. |
| JS landing-pad recount over native C | Removed. `hex_auto_structure` operation 23 counts calls in detached blocks. A non-strict caller keeps native C with explicit partial coverage if unavailable. Strict callers reject. |
| Standalone `unshownEntryBlocks` | Its only in-tree consumers outside the native producer are two tests. Preserve its explicit JS mode as an independent witness using `expr.js` graph facts. The native producer uses `landingPadCount` directly. The standalone numeric helper rejects an unavailable native scanner instead of silently retrying in JS. Differential checks and hand-counted examples live in `tests/wasm-pseudoc-batch.test.mjs`. |
| RET classification, aliases, layouts and formatting | Use the shared classifier and native batches for strict output. Keep manual style and layout compatibility for embedders with the engine disabled. Both producers reuse publication code. Manual alias normalization reuses the overlay lexer. |
| Legacy and semantic emitters, stack naming, text export and bit transfer | Keep explicit compatibility, including `tests/decompiler/arm64-scalar-entry-bits.test.mjs`. Removing these static imports would break synchronous exports. |
| Other architectures | Keep x86-64 byte and ABI dispatch, ARM64 ILP32 width handling and shared semantic projections including RISC-V. See `tests/decompiler/decompile-engine-field.test.mjs` and `tests/decompiler/x86_64-wasm-coverage.test.mjs`. |

## Validation dependencies

- `tools/validation/arm64-projection-probe.mjs` imports legacy flag and
  vector rendering directly. `tools/validation/phase8/decoded-function-adapter.mjs`
  requests semantic rendering and enhancement. The explicit
  `decompileWithProof` entry also needs semantic proof inputs. Keep these
  paths separate from product attribution.
- `scripts/benchmark-final-e2e.mjs` exercises explicit engine modes.
  `scripts/bainary-test-audit.mjs` observes fallback. Product reexecution
  uses `openEngineOnlyProduct` from `tools/validation/reexec/subject.mjs`.
  None of those selectors supplies an independent expected result.
- `tests/decompiler/wasm-first-migration.test.mjs` injects secondary engine
  failures and calls compatibility entry points directly.
  `tests/platform/decompile-offthread-fallback.test.mjs`,
  `tests/arm64-engine-policy.test.mjs` and `tests/style-engine-only.test.mjs`
  exercise Worker, query and style policy. `tests/issue-bainary-call-conservation.test.mjs`
  checks detached calls against expected counts.
