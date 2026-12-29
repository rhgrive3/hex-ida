# Plan

## Data flow after the change

```
file ──chunks──► worker ──blocks──► C++ (image store, scanners) ─► packets
                                                                     │
question ─► rankQueryDictionary ─► hex_auto_rank_text ─► hex_auto_rank_score
                                        │                       │
                        members/owners/lanes            state keys, labels,
                        hex_auto_fusion 26/28/40        value forms, operations
                                        └──────────┬────────────┘
                                                   ▼
                              hex_auto_verify (SSA proof of every write)
                                                   ▼
                      answer = class or object + offset + write instruction
                                                   ▼
                                          JavaScript draws it
```

## Work packages

| Package | Files | Why the fallback is gone |
|---|---|---|
| Memory and traps | `scripts/build-wasm.mjs`, `js/core/hex-engine-wasm.js` template, `js/core/wasm-telemetry.js`, `js/core/wasm-scratch.js` | A trapped instance is retired, so a retry uses the engine again instead of staying in JavaScript |
| I/O | `js/apple/pointer-window.js`, `js/platform/worker.js`, `js/bytesource/range-reader.js`, `js/analysis/producer-wait.js` | Blocks of pointer words are resolved in one message |
| Question matching | `cpp/src/analysis/auto_rank_text.cpp`, `auto_rank_score.cpp`, `auto_operation.cpp`, `js/analysis/auto-rank-*.js`, `auto-query.js` | The words of a typed question become a dictionary that the same matcher as the presets reads |
| Members | `cpp/src/analysis/auto_fusion.cpp`, `js/analysis/auto-fusion-wasm.js`, `js/pinpoint/*` | Evidence, lanes and decisions of typed members use the preset path |
| Service | `js/analysis/investigation-service.js`, `investigation-rtti.js`, `investigation-string-search.js` | ARM64 requests are strict. Every caught error lets `AUTO_WASM_REQUIRED` through |
| Screens | `js/core/hex-engine-bridge.js` (`engineRequired`), `js/app.js`, `demand-driven-runtime.js`, `shared-app-artifacts.js`, `product-surface.js` | One engine producer for strings, functions, program and references |
| Verifier | `cpp/src/analysis/auto_verify_ssa.hpp`, `js/pinpoint/location-function.js` | Shrink-wrapped prologues keep their proof, and register-offset writes are listed |
| References | `cpp/src/analysis/function_discovery.cpp`, `js/chained.js`, `js/analysis/query/app-adapter.js` | Pointer and relative tables are scanned by the engine for one exact address |

## Risks

- **A stricter failure is visible.** When WebAssembly is missing, ARM64 screens now show the reason instead of a slow answer. This is requirement 2 of the constitution.
- **Two modes diverge.** The differential tests compare every packet kind with the JavaScript mode, which stays unchanged.
