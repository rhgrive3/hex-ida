# x86-64 semantic route: can the C++ x86 decompiler serve it?

Status: read-only study. No code changed. No tests run (this worktree has no built `hex-engine` `.wasm`; all findings are from reading code).
Branch: `semantic-study` from `origin/ccr-e560c2b4-tbohfq` (HEAD `9c5d2c2`).
Paths below are relative to the repo root.

## 0. Short answer

- **No part of the route output can be served by the existing C++ x86-64 decompiler without changing the route's output contract.**
- The JS route output has JS-only fields (`pipeline.ssa`, `semanticIr`, `signature`, `coverage`, `renderProvenance`). C++ cannot produce them.
- The C++ text uses other names (`v<N>`, `rax`, `sub_<UPPER>`), other memory and flag models, and other ABI rules. Replacing the JS text would break parity and UI behavior.
- Safe today: keep the export fail-closed (status quo). Use the C++ CPU oracle and C++ CFG as test-only cross-checks. These do not change output.

## 1. Route output contract (JS owner)

Route id: `js/analysis/semantic-function-base.js:39` (`SEMANTIC_FUNCTION_ROUTE = 'phase5-shadow-v2'`).

There are two result shapes in `js/analysis/semantic-function.js`.

**A. WASM shortcut** (unnamed x86_64, engine not `js`), lines 402-436:
- Top level: `route, version, architectureId, architectureSemanticVersion, abiId, abiSemanticVersion, decoderSemanticVersion, analysisContext{dataEndianness, instructionEndianness, architectureProfile}`.
- `pipeline: { cfg }` only. The CFG is computed in JS at `:370` and `:404-410` as `{entryBlockId, blocks[{id, successors[{to, kind}]}]}`.
- `decompiler: { semantic:true, wasmAccelerated:true, pseudocode, lines, sourceMap, warnings:[], evidence:[], labels:[], unknownInstructions:[] }`.
- Gate: `:372-379` (`x86FastPathEligible`: no `functionPrototype`, `callPrototype`, `memorySegments`, `cxxEvidence`; no `canonicalProjectionOnly`). Name gate: `:392-401` (WASM only when `input.name` is empty).

**B. JS semantic pipeline** (everything else), lines 514-529:
- `decompiler = decompilerSnapshot(...)` (`js/analysis/semantic-function-base.js:1325-1339`): `semantic, signature, summary, pseudocode, lines, evidence, warnings, labels[], coverage, renderProvenance?, unknownInstructions (number)`. **No `sourceMap` key.**
- `pipeline = pipelineSnapshot(...)` (`semantic-function-base.js:1298-1321`): `mode, pipelineVersion, path, semanticSchemaVersion, ..., machineEffects, semanticIr, cfg, ssa, regions, memorySsa, legacyV1, instrumentation`.
- Completeness input: `:465-466` (`'partial'` if control unknowns exist, else `'complete'`).

**Text conventions (JS)**
| Item | Convention | Where |
|---|---|---|
| Default function name | `sub_` + lowercase hex | `js/analysis/semantic-function.js:630` |
| Parameters | `a<n>` | `js/decompiler/semantic-core.js:2020, 2027` |
| Unnamed SSA value | `v<id>` | `semantic-core.js:2008` |
| Load across barrier | `load_<id>` | `semantic-core.js:3882` |
| Locals | `local_<n>` | `js/decompiler/ida-names.js:1036` |
| Stack variables | `var_<hex>` / `var_m<hex>` | `semantic-core.js:1566` |
| Globals | `global_<HEX>` (`hex()` uppercases) | `semantic-core.js:551, 1109, 1915` |
| Labels | `loc_<HEX>` | `semantic-core.js:5205` |
| Unknown memory / call arg | `memory_unknown`, `unknown` | `semantic-core.js:1883, 2002, 2722` |
| `bit_extract` / `bit_insert` | ARM64 bitfield intrinsics only | `semantic-core.js:3087-3090`, `js/decompiler/pipeline-core.js:2279, 2287` |
| Prelude | `/* hex: fixed-width integer types ... */` + typedefs | `js/decompiler/c-output-closure.js:78-93` (helpers at `:99`) |
| Line object | `{kind(sig/decl/ctrl/stmt), indent, text, row, addr, note, source, block?}` | `js/decompiler/phase8/projection.js:1215-1224` |
| sourceMap entry | `{outputStartLine, outputEndLine, source, kind}` | `js/decompiler/pretty/c.js:813`; merged at `projection.js:1244-1256` |
| `source` | `{addresses, rows, ir, ssaDefs, ssaUses, evidence}` | `js/decompiler/ast/nodes.js:52-57` |

## 2. C++ x86-64 decompiler contract (candidate)

**Exports**
- `hex_engine_decompile_x86_64(bytes, byte_len, base_addr, func_name, func_name_len, abi_id, emit_flags)`: `cpp/src/targets/x86_64_decomp.cpp:5198-5258`. Tries strict (≤4096 B, `:16`), then general (≤32768 B, `cpp/src/targets/x86_64_decomp.cpp:1402`).
- Getters: `x86_64_decomp.cpp:5260-5283` (text ptr/len, linemap ptr/count, `was_user_ctx_applied`).
- Semantic export `hex_engine_decompile_x86_64_semantic`: `cpp/src/targets/x86_64_semantic_emit.cpp:36-50`. Valid args always return `HEX_ERR_UNSUPPORTED` (`:49`). `byte_len > 1024` is `INVALID_ARG` (`:46`).
- Status codes: `cpp/include/hex_abi.hpp:18-23` (OK 0, INVALID_ARG 1, OOM 2, RESOURCE_LIMIT 3, UNSUPPORTED 4, INTERNAL 5). Loss flags `hex_abi.hpp:24-30` are not used by the x86 code (0 references in `x86_64_decomp.cpp`).
- ABI ids: `cpp/src/targets/x86_64_decomp.hpp:12-13` (SysV 0, Microsoft 1; same as JS).

**Strict path** (`try_emit_x86_64_strict`, `x86_64_decomp.cpp:1062-1396`)
- Limits: 4096 B, 128 insns, 64 blocks, 32 stack slots (`:16-19`).
- Rejects: `CALL` (`:1113`), no `ret` (`:1126`), undecodable or truncated insn (`:1102-1110`), jump target outside function (`:1137-1139`), `Jcc` without an immediately preceding `CMP` (`:1333`).
- Lifts into the CEMIT POD IR (`CEmitInst`, `cpp/src/decompiler/c_emitter.hpp:142-160`) through `LiftBuilder` (`x86_64_decomp.cpp:182+`). Memory uses `LOAD`/`STORE` and stack slots (`:432-455`).
- Emits with `hex_decomp_emit_c_ex` (`cpp/src/decompiler/c_emitter.cpp:1902`; called at `x86_64_decomp.cpp:1378`), then validates (`:1386`).
- Output style: SSA temps `v<N>` (`c_emitter.cpp:601, 841`); `goto L_bb<N>` (`:1129-1131, 1352-1354`); default name `sub_<UPPER HEX>` (`:1616`; `x86_64_decomp.cpp:912-941`); params `uint64 a<n>` (`c_emitter.cpp:1625-1627`).
- Prelude comment and typedefs only with `HEX_EMIT_FLAG_JS_PARITY` (`c_emitter.hpp:17`; `c_emitter.cpp:1573-1595, 1840-1841`).
- Linemap entry: `{line_no, block_id, addr}` (`c_emitter.hpp:184-188`).

**General path** (`try_emit_x86_64_general`, `x86_64_decomp.cpp:2819-5191`)
- Limits: 32768 B, 4096 insns, 512 KiB text, 4096 linemap entries, 512 callees, 512 globals (`:1402-1407`).
- Prelude: typedefs `uint8..int64, uint8_t, uintptr_t`, no comment (`:3787-3798`); `__hex_fs_base`/`__hex_gs_base` decls (`:3807-3808`); `static uint64 global_<HEX> = 0;` (`:3811-3816`); callee prototypes `uint64 sub_<HEX>(__HEX_ANY_ARGS);` (`:3822-3837`); signature `uint64 <name>(uint64 a1, ...)` or `int main(int a1, char **a2)` (`:3840-3862`).
- Register variables: `uint64 rax` ... `r15` (`kGpr64Names` `:1409-1412`; declarations `:3881-3935`).
- Flags: `__hex_cf, __hex_zf, __hex_sf, __hex_of, __hex_pf`, plus `__hex_fa/fb/fr` (`:2110-2113`).
- Stack: `static uint8_t __hex_stack[4096];` (`:3885`). Memory: `*(uint64*)(uintptr_t)addr` (`:1762, 4117`). Branches: `goto loc_<HEX>` (`:4303-4306`). State machine for some CFGs (`:3513-3527`).
- Fail-closed: undecodable insn ends decode (`:3019-3042`); undefined flag read (`:3754-3756`); non-trap raw bytes (`:4097-4107`). Traps emit `__builtin_trap(); /* int3 */` (`:4101-4103`).
- Truncation: text budget reached (`:4029`) emits `/* x86_64 output truncated at buffer limit */` (`:5082, 5112-5121`) but still returns `HEX_OK` (`:5187-5191`).
- Linemap: one record per insn (`:1505-1515`), `block_id = 0`. Silently dropped at cap 4096 (`:1506`).
- User context: after success, text may be rewritten by the active overlay (`:5225-5240, 5247, 5256`).

## 3. Difference table

| Dimension | JS semantic route | C++ x86 (strict / general) | Blocks serving? |
|---|---|---|---|
| Default name | `sub_` lowercase (`semantic-function.js:630`) | `sub_` UPPER (`x86_64_decomp.cpp:912-941`) | Yes (text) |
| Params | `a<n>` | `a<n>` | No |
| Values | `v<id>`, `load_<id>`, `local_<n>` (pipeline-numbered) | `v<N>` (strict); `rax`..`r15` mutable vars (general) | Yes |
| Stack / locals | `var_<hex>` | `__hex_stack[4096]` (general); stack slots as SSA (strict) | Yes |
| Globals | `global_<HEX>` | `global_<HEX>` | No |
| Labels | `loc_<HEX>` | `L_bb<N>` (strict); `loc_<HEX>` (general) | Yes (strict) |
| Types / prelude | typedefs + comment; `bit_extract` helpers | typedefs; comment only with JS_PARITY (strict) | Minor |
| Memory model | MemorySSA; `load_<id>`; `memory_unknown` | raw pointer casts `*(uint64*)(uintptr_t)` | Yes |
| Flags | full x86 flag effects via machine effects | strict: CMP→Jcc only, ALU clears CMP state (`:470, :671`); general: `__hex_cf..pf` vars with liveness | Yes |
| Calls / ABI | `callPrototypeAuthority` + `semanticAbiAdapter` (`semantic-function.js:365-368, 453`) | strict: reject CALL; general: `sub_` prototypes + register args, no prototype authority | Yes |
| Completeness | `completeness`, `unknowns`, `unknownInstructions` (count), `warnings/evidence/labels` | none; all-or-nothing status; truncation still `HEX_OK` | Yes |
| Lines / sourceMap | per statement `source{addresses, rows, ir, ssaDefs, ssaUses, evidence}` | per insn: `addresses/rows` only; `ir/ssa` empty (`js/core/hex-engine-bridge.js:6532-6544`) | Yes |
| renderProvenance | present | absent; UI navigation needs it (`js/ui/decompiler-provenance.js:460-470`) | Yes |
| Determinism | SSA ids numbered by pipeline; test canonicalizes them by first appearance (`wave12 test :2-56`) | pure in (bytes, abi, name, flags) except user-context overlay (`:5225-5240`) | Overlay: yes |
| Route flags | `semantic` (true) | WASM shortcut: `semantic:true, wasmAccelerated:true`; UI reads `wasmAccelerated` as "native engine" (`js/ui/product-base.js:4846-4849`) | Yes |
| `pipeline` | full snapshot | cfg only (WASM shortcut) | Yes |

Note: the current WASM shortcut already differs from the JS contract (`pipeline` has only `cfg`; `unknownInstructions` is an array; `sourceMap` exists). So the route has never been contract-equal on that path. The fail-closed export is what keeps the JS contract.

## 4. Consumers that depend on semantic-route x86 pseudocode

**Tests**
- `tests/performance/wave12-x86-semantic-100pct.test.mjs`
  - `:2-56` canonicalizer: renames only `load_N` and `local_N`. It cannot map `v<N>`, `rax`, or `sub_<UPPER>`.
  - `:216-229` 0-diff pseudocode parity, JS vs auto. **Breaks if C++ text is served.**
  - `:209` and `:237-241` expect exactly 1 / at least 3 `x86_64_decompile` WASM calls. `recordWasmCall` runs only on success (`js/core/hex-engine-bridge.js:6799`). Under fail-closed these cannot pass. **Stale test. Static reading; not run.**
  - `:257-258` non-empty JS pseudocode under JS isolation; `:283-285` named input must contain `custom_fn_name`; `:295` truncated input returns string.
- `tests/performance/e2e-decompile-differential.test.mjs:416-421` reads top-level `semAuto.pseudocode ?? semAuto.text`. The route has no top-level pseudocode (`semantic-function.js:411-436, 514-529`). So `assertValidCPseudocode` never runs for x86 semantic results. **Vacuous check.**
- `tests/phase5/vertical/backend-shadow-route.test.mjs:101, 135`: named input, JS path. Unaffected.
- `tests/phase6/cross-architecture/same-middle-end.test.mjs:251`: route identity only.
- `tests/phase7/analysis-query/analysis-query-decompiler-dto.test.mjs:88-94`: `unknownInstructions` as number (arch-neutral).
- `cpp/tests/test_x86_64_semantic_emit_native.cpp:36-81`: pins the fail-closed contract. Must be rewritten if the export changes.
- `scripts/benchmark-final-e2e.mjs:386-388`: reads `pipeline.cfg` only. Not text-dependent.
- C++ generic-text tests (not the route): `tests/deep-audit-wasm-10swarm.test.mjs:133-160`.

**JS and UI consumers**
- `js/analysis/query/app-adapter.js:1646-1690`: x86 producer for unnamed functions; spreads the canonical result.
- `js/analysis/query/app-adapter.js:1300-1305`: publish allowlist (includes `signature`, `coverage`, `renderProvenance`, `unknownInstructions`, `wasmAccelerated`). `:1315`: `sourceMap` is internal (not published).
- `js/ui/function-analysis-presentation.js:139`: reads `decompiler.signature` (null on the WASM shortcut).
- `js/ui/product-base.js:4846-4849`: `wasmAccelerated` labels the native engine.
- `js/ui/decompiler-provenance.js:460-470`: navigation requires complete `renderProvenance`. `:823`: falls back to line-address map.
- `js/decompile.js:388-420`: the product x86 decompile already serves C++ generic text (`semantic:false, wasmAccelerated:true`). This is a different route and contract. Do not reuse it for the semantic route.

**What would break if C++ text replaced the route pseudocode**
1. Parity test `wave12:216-229` fails (names).
2. `decompiler.signature` becomes null (`function-analysis-presentation.js:139`).
3. Provenance navigation turns off (`decompiler-provenance.js:460-470`).
4. Native-engine label flips (`product-base.js:4846-4849`).
5. Publish fields `renderProvenance`, `signature`, `coverage` are missing (`app-adapter.js:1300-1305`).
6. Any consumer that reads `unknownInstructions` as a number gets an array.

## 5. Verdicts per candidate subset

| Subset | Verdict | Reason |
|---|---|---|
| A. All unnamed x86-64 (route domain) | **Not safe** | Contract (fields, naming, provenance). |
| B. Leaf functions, only MOV/ALU/LEA/ret, no CALL or branch | **Not safe to serve.** Safe as oracle. | JS-only fields cannot come from C++. Names differ. 0-diff fails. |
| C. Strict-accepted (adds CMP/Jcc, memory, stack slots, ≤4 KiB, no CALL) | **Not safe to serve.** | Same as B. Flag model is CMP-only. Non-CMP flag consumers fail closed (good). |
| D. General-accepted (≤32 KiB, calls, SSE, state machine) | **Not safe** | Truncation returns `HEX_OK` (`:5112-5121, 5187-5191`). Calls ignore prototype authority. No completeness. |
| E. Any function containing CALL | **Not safe** | Strict rejects (`:1113`). General call model is register-ABI only. |
| F. Any unnamed function while a user context is active | **Not safe** | Overlay rewrites text (`:5225-5240`). |
| G. CFG cross-check (C++ block leaders vs `pipeline.cfg`) | **Safe now (test only)** | No output change. Leaders at `x86_64_decomp.cpp:1128-1160`. |
| H. CPU oracle on strict/general output | **Safe now (test only)** | `cpp/tests/test_x86_64_isa_exec_oracle_native.cpp` already exists. No route change. |

**Safe with an adapter?** Only subset B could be adapted, and only by changing the contract:
- rename `v<N>` / `rax` to JS names (text rewrite, brittle);
- build sourceMap from the linemap (no `ir`/`ssa` refs);
- fill `signature` and `coverage` (no JS IR, so `pipeline.ssa` and `renderProvenance` cannot be filled honestly).
The result would be a new contract, not the route's output. Not allowed under the no-contract-change rule.

## 6. Staged plan

**Stage 0 (now; no output change)**
- 0a. Keep the export fail-closed. The JS route stays the owner.
- 0b. Repair stale tests (test change, not run here): `wave12:209, 237-241` should assert no WASM call and JS fallback. `e2e:419-421` should read `decompiler.pseudocode`.
- 0c. Add test-only shadow checks: C++ strict/general output vs CPU oracle (`cpp/tests/test_x86_64_isa_exec_oracle_native.cpp`); C++ block count vs `pipeline.cfg` on strict-accepted functions.

**Stage 1 (only if the owner accepts a C++ x86 SSA)**
- Reusable: generic `IrOp`/`IrInst` (`cpp/src/decompiler/ir/ir_core.hpp:177-200, 306-332`); SSA optimizer (`ir_ssa.hpp:166-168`); C backend `run_ir_c_backend` (`ir_c_backend.hpp:109`).
- ARM64-only, must be extended: `RegClass` (`ir_core.hpp:15-21`) and `RegRef` (`:148-153`) have no x86 register space or RFLAGS; NZCV handling in `ir_c_backend.cpp:532, 734, 743`; call ABI is AAPCS (`ir_call_abi.hpp:9, 22-26`).
- There is no generic lifter interface. The only SSA builder entry is `build_arm64_ssa(words, ...)` (`ir_ssa.hpp:155-160`), which takes ARM64 words. The x86 strict path uses a different IR (CEMIT, `c_emitter.hpp:142-160`), not `ir/`.
- Governance: `docs/ENGINEERING_PROCESS_GUARDRAILS.md:17` says "One semantic truth ... Never create a second semantic engine." A C++ x86 SSA is a second semantic engine unless the owner decides otherwise.

**Stage 2 (owner decision on contract)**
- (a) Keep JS as the only semantic owner; C++ stays an oracle. Recommended.
- (b) Add a separate native field (for example `decompiler.native`) instead of changing `decompiler.pseudocode` on the semantic route.

**Stage 3 (acceptance tests before any serving)**
- CPU oracle: every served case PASS. No `UNSUPPORTED` inside the served subset; zero `MISMATCH`.
- JS parity: 0-diff on the served subset, with a canonicalizer that maps `v<N>`, `rax`, `sub_<UPPER>`. Fix `e2e:416-421` so the check runs.
- Contract: same key set as the JS route; `renderProvenance` present or navigation explicitly unavailable; `unknownInstructions` numeric; completeness reported.
- Fail-closed: CALL, undecodable bytes, truncation (must return non-OK, not `HEX_OK`), active user context, undefined flag read.
- Telemetry: `wasmAccelerated` only when served from C++.
- Determinism: same bytes give same text and same ids on two runs.

## 7. Findings to act on

1. `wave12` call-count asserts (`:209, 237-241`) cannot pass under the fail-closed export. Stale.
2. `e2e-decompile-differential` x86 validity check is vacuous (`:416-421`).
3. General emitter returns `HEX_OK` on truncated text (`x86_64_decomp.cpp:5112-5121, 5187-5191`).
4. Linemap silently drops entries above 4096 (`x86_64_decomp.cpp:1506`).
5. Default name case differs: JS lowercase (`semantic-function.js:630`), C++ uppercase (`x86_64_decomp.cpp:912-941`). Matters only if ever served.
6. Each unnamed x86 call records `x86_64_decompile:wasm_status_4` fallback telemetry (`js/core/hex-engine-bridge.js:6759-6761`). Harmless.

## 8. Status of the findings (follow-up on this branch)

1. `wave12` call-count asserts: checked by running the test; it passes (3/3). The counter records the WASM call even when the export fails closed. No change needed.
2. `e2e-decompile-differential` x86 check: fixed. It now reads `decompiler.pseudocode`, requires a non-empty string and validates it. The x86 part passes. The same file has two failures that also fail on the base commit (ARM64 WASM decompile count 37/40, `reg_fmov_imm` telemetry); they are outside x86-64 scope.
3. Truncated text with `HEX_OK`: fixed. The general emitter returns `HEX_ERR_RESOURCE_LIMIT` with no text or line map (native test `round 2 ... truncation`).
4. Line map drop above 4096 entries: fixed. The cap is 8192 (above the 4096-instruction limit), and an overflow now fails closed with `HEX_ERR_RESOURCE_LIMIT` instead of dropping entries.
5. and 6.: unchanged (matter only if C++ text is ever served on the semantic route).

Decision for this round: no switch to option B. The semantic export stays fail-closed (option A); the JS route stays the only semantic owner.
