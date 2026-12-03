# WO-2 Stage C Known-Failing Test Registry

- **Triaged on**: 2026-12-03 (Node v22.14.0)
- **Total discovered & registered**: 4889 (unregistered: **0**)
- **Unwired standalone tests executed**: 777 (passed: 626, env-needs: 2, known-failing: 149)
- **Policy**: Every `known-failing` entry has an explicit owner and deadline (`2026-12-31`). Expired entries fail `G-REGISTERED` and `run-registry.mjs` automatically.

| Test Path | Owner | Expires | First Observed Error |
|---|---|---|---|
| `tests/accuracy-merge.mjs` | WO-3 | 2026-12-31 | `exit=2` |
| `tests/accuracy-pseudoc-shard-merge.mjs` | WO-3 | 2026-12-31 | `exit=2` |
| `tests/ai-lossless-data-plane.mjs` | WO-4 | 2026-12-31 | `Timeout (>15s)` |
| `tests/ai/ai-ux-bridge.test.mjs` | WO-4 | 2026-12-31 | `not ok 9 - Review Finding 5: local-engine-base treats beginner chips as function-scoped and calls streamGemini instead of falsely returning ` |
| `tests/ai/open-issue-session-capability-regressions.test.mjs` | WO-4 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:` |
| `tests/ai/session-hydration-regressions.test.mjs` | WO-4 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:` |
| `tests/analysis-resume-persistence.test.mjs` | COMMON | 2026-12-31 | `not ok 8 - app waits for resume completion before starting Swift metadata warmup` |
| `tests/apple-knowledge-x02.test.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: format 9 must retain its ABI stride` |
| `tests/arm64-pauth-presentation-semantics.test.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: retaasppc: presentation category must cover canonical PAuth inventory` |
| `tests/audit-10parallel-decompiler-regressions.test.mjs` | WO-1 | 2026-12-31 | `Timeout (>15s)` |
| `tests/audit-abi-backend-worker-fixes.test.mjs` | COMMON | 2026-12-31 | `not ok 5 - 4. panels-base.js has no broken no-arg cancelSearch() calls and guards showFunctionSummary & showStrings` |
| `tests/audit-binary-loaders-fixes.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - PE parseCHPELoadConfig rejects low VA (< imageBase) instead of aliasing it as an RVA` |
| `tests/audit-swarm-eval-harness.test.mjs` | COMMON | 2026-12-31 | `not ok 5 - run-exebench --merge validates receipt id, opt, and provenance.git SHA consistency` |
| `tests/audit-swarm-js-boundary.test.mjs` | COMMON | 2026-12-31 | `not ok 6 - EXPLICIT_UNSUPPORTED_ARM64_MNEMONICS omits mneg and smull and WASM general emitter handles both` |
| `tests/audit-track-6.test.mjs` | COMMON | 2026-12-31 | `not ok 4 - [T6-P1-4] vendors.js: vendorInText avoids generic game string false positives while vendorOf keeps compatibility` |
| `tests/audit-track-r2-09-app-report-gemini.test.mjs` | WO-4 | 2026-12-31 | `not ok 1 - Bug 1a: ensureObjc guards EMPTY_INDEX and never mutates the shared singleton` |
| `tests/backend-open-race.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: backend must create legacy and platform workers` |
| `tests/battlecats-faithful-tu.test.mjs` | COMMON | 2026-12-31 | `not ok 4 - §1.2 accepts uint128/int128/vector128 with FIXED_WIDTH_PRELUDE_COMMENT, rejects bare uint128 without leaking typedef, and hoists ` |
| `tests/battlecats-objc-c-query.test.mjs` | WO-5 | 2026-12-31 | `not ok 2 - 2. query.decompile forwards objcSyntax="c" while default decompile() preserves ObjC bracket syntax` |
| `tests/battlecats-zero-errors-closure.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - RC \#1: bitwise ops wrap pointer and float operands while preserving string literals` |
| `tests/blind200-aggregate.test.mjs` | COMMON | 2026-12-31 | `not ok 7 - CLI end-to-end produces valid JSON summary and Markdown report` |
| `tests/build-web-bundle.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - tests/build-web-bundle.test.mjs` |
| `tests/c2-c3-c5-c6-regressions.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/ci/circleci-impact.test.mjs` | WO-2 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:` |
| `tests/class-tree-filters.test.mjs` | COMMON | 2026-12-31 | `not ok 8 - does not falsely flag common app/game names, nested leaf names, or cluster-only app prefixes as SDKs` |
| `tests/claude-review-agent-d.test.mjs` | WO-4 | 2026-12-31 | `Timeout (>15s)` |
| `tests/claude-review-agent-e.test.mjs` | WO-4 | 2026-12-31 | `Timeout (>15s)` |
| `tests/compiler-truth/extended.mjs` | WO-1 | 2026-12-31 | `Timeout (>15s)` |
| `tests/compiler-truth/language-matrix.mjs` | WO-1 | 2026-12-31 | `Timeout (>15s)` |
| `tests/compiler-truth/run-core.mjs` | WO-1 | 2026-12-31 | `Timeout (>15s)` |
| `tests/deep-audit-r11.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - classifies BRAAZ/BRABZ/BLRAAZ/BLRABZ across Rn = X7, X8, X16, X30` |
| `tests/deep-audit-r15.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - R15-T03-1: arm64_ir_pipeline decodes 64-bit SDIV via SSA-IR instead of bailing to general fallback` |
| `tests/deep-audit-r16.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - R16-T03-1: rejects unallocated GPR Load/Store, PRFM variants, reg-offset bit14==0, and FP unprivileged` |
| `tests/deep-audit-r17.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - R17-T09-1: A4 cross-block NZCV elimination preserves __hex_nzcv for unfused intra-block consumers while still eliminating NZCV on` |
| `tests/deep-audit-r19.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - R19-T05-1: huge SUB SP allocation saturates to 16 MiB instead of wrapping to __hex_stack_frame[0]` |
| `tests/deep-audit-r2-track-01.test.mjs` | COMMON | 2026-12-31 | `not ok 6 - R2-T1-4: js/userscript/loader.js cancels response.body in try/catch on non-200 status` |
| `tests/deep-audit-r2-track-03.test.mjs` | COMMON | 2026-12-31 | `not ok 2 - R2-T3-2: probeAppleLanguageMetadata(image, objc) decodes arm64e chained rebase class/protocol pointers` |
| `tests/deep-audit-r2-track-10.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - WASM 0-import constraint and size budget` |
| `tests/deep-audit-r24.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - R24: consumed bare ADRP page base in x0 does not override double return (he-032-O2/O3)` |
| `tests/deep-audit-r25.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/deep-audit-r3-track-10.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - WASM 0-import constraint and size budget` |
| `tests/deep-audit-r5-group-b.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - R5-T05-1: TST with bitwise & preserves parentheses and 32-bit width` |
| `tests/deep-audit-track-03.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - N3-3: parseMachO clears Thumb bit (bit 0) for 32-bit ARM LC_UNIXTHREAD entrypoint` |
| `tests/deep-audit-track-10.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - WASM 0-import constraint and size budget` |
| `tests/deep-audit-wasm-10swarm.test.mjs` | COMMON | 2026-12-31 | `not ok 2 - WS-1: ARM64 general emitter — LDR reg SXTW, LDRSB Wt, SDIV INT32_MIN/-1, RORV, LSE LDSMAX, NEON MUL V17, SYSL` |
| `tests/direct-recompilability-emitter-phase1.test.mjs` | COMMON | 2026-12-31 | `not ok 7 - final C AST preserves the declared stack identity through expression rewriting` |
| `tests/fe-sweep-r1-track-03.test.mjs` | COMMON | 2026-12-31 | `not ok 8 - [T3-04, T3-07, T3-08, T3-11, T3-15, T3-16, T3-17] targeted source invariants for product-base and product-hardened` |
| `tests/fe-sweep-r1-track-10.test.mjs` | COMMON | 2026-12-31 | `not ok 4 - T10-04: renderProposal disables buttons and shows status for failed and applying states` |
| `tests/fe-sweep-r4-track-03.test.mjs` | COMMON | 2026-12-31 | `not ok 2 - R4-T3-01: repeated in-place pseudocode refreshes do not leak document capture pointerdown listeners` |
| `tests/field-access-artifact.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - one consumer abort does not cancel a shared region request still used by another consumer` |
| `tests/full-fix-track-10.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/full-fix-track-3.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - [FF-T3-\#1] TieredBvBackend providerEligible honors limits (exhaustiveMaxAssignments / exhaustiveMaxBvWidth) so narrow does not p` |
| `tests/global-ref-stats.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - global reference aggregation counts data targets once and reuses the completed artifact` |
| `tests/ida-supremacy-completeness.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - wasmDecompileArm64Function: resolved libc call clears stale rawLossFlags bit 2 and reports complete` |
| `tests/ida-supremacy-differential.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - demoteAliasedStackSlots restores memory reads when wide sp stores overlap local_sp_* slots` |
| `tests/ida-supremacy-dwarf-structs.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/ida-supremacy-expr-names.test.mjs` | COMMON | 2026-12-31 | `not ok 2 - tidyExpressions in reexecutable mode removes redundant casts while preserving ABI, standard C types, and (uint64)(uintptr_t)` |
| `tests/ida-supremacy-frame.test.mjs` | COMMON | 2026-12-31 | `not ok 4 - promotes compound sp -= / += adjustments and paren-free ((uintptr_t)sp + C) dereferences` |
| `tests/ida-supremacy-helper-cap.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - postprocessWasmGeneralC: inlines small static helper (<= 64 insns) and caps huge helper (> 64 insns) to extern` |
| `tests/issue-9257-build-userscript-comments.test.mjs` | WO-2 | 2026-12-31 | `exit=1` |
| `tests/issue-9298-build-userscript-member-importscripts.test.mjs` | WO-2 | 2026-12-31 | `not ok 1 - tests/issue-9298-build-userscript-member-importscripts.test.mjs` |
| `tests/issue-9308-build-userscript-template-interpolation.test.mjs` | WO-2 | 2026-12-31 | `not ok 1 - tests/issue-9308-build-userscript-template-interpolation.test.mjs` |
| `tests/issue-9339-classic-source-containment.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - tests/issue-9339-classic-source-containment.test.mjs` |
| `tests/issue-9342-build-userscript-regex-importscripts.test.mjs` | WO-2 | 2026-12-31 | `not ok 1 - tests/issue-9342-build-userscript-regex-importscripts.test.mjs` |
| `tests/issue-9344-protected-import-meta-containment.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - tests/issue-9344-protected-import-meta-containment.test.mjs` |
| `tests/issue-9345-importscripts-root-relative.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - tests/issue-9345-importscripts-root-relative.test.mjs` |
| `tests/issue-9465-classic-source-stable-read.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - tests/issue-9465-classic-source-stable-read.test.mjs` |
| `tests/issue-9569-userscript-build-bound-provenance.test.mjs` | WO-2 | 2026-12-31 | `not ok 1 - tests/issue-9569-userscript-build-bound-provenance.test.mjs` |
| `tests/issue-arm64-ldp-pair-offset.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/issue-bainary-test-10lane-audit.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/issue-indirect-call-and-toolbar-addr.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/issues-173-255-540-542.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /confirmedCompleteReplayable/. Input:` |
| `tests/issues-2117.mjs` | COMMON | 2026-12-31 | `TypeError: Words.pairedOffset is not a function` |
| `tests/issues-300-349.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /independentEvidenceGroups/. Input:` |
| `tests/issues-496-519-520.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /f\.size > MAX_IL2CPP_METADATA_BYTES/. Input:` |
| `tests/issues-526-537-538-539.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:` |
| `tests/issues-529-531-541-543-544-545-546.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /instructionBytes\(app\)/. Input:` |
| `tests/issues-531-541-product-intelligence.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: symbol-ready path must start ObjC, Swift and global recognition` |
| `tests/issues-547-548-workspace-product.mjs` | COMMON | 2026-12-31 | `ReferenceError: Worker is not defined` |
| `tests/issues-549-561-562.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /names:\s*sorted\.map\(\(x\) => String\(x\.name \?\? ''\)\)/.` |
| `tests/issues-566-567-568-elf-trust.mjs` | WO-5 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /mappedELFFileSpanForVa\(image, strtab, strSize\)/. Input:` |
| `tests/issues-925-926-932-935-948.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:` |
| `tests/issues-decompiler-ir-open-1.mjs` | WO-1 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /succ\.length !== 2/. Input:` |
| `tests/issues-lowest-20-20260815.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:` |
| `tests/issues-reopened-binary-80-112.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:` |
| `tests/legacy-value-sink-integrity.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: /* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */` |
| `tests/objc-issues-2373-2374-2375.test.mjs` | WO-5 | 2026-12-31 | `not ok 3 - \#2374 runtime facade propagates arm64e chained-pointer decoding to categories and protocols` |
| `tests/open-issues-analysis-wiring-20260830.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:` |
| `tests/open-issues-script-wiring-20260830.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:` |
| `tests/p2-p3-p4-pipeline-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/pass3-track-d-targets-abi.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - P3-S08-001: MICROSOFT_VECTORCALL_ABI.classifyEntryRegister recognizes ymm0-ymm5 and xmm0-xmm5` |
| `tests/phase7-new-issues-2369-2370.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - Issue \#2369: call node recovers return pointer provenance from complete callee summary` |
| `tests/plugin-sandbox-cancellation-20260830.mjs` | WO-2 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /controller\.signal\.aborted \\|\\| !sheet\.root\.isConnected/.` |
| `tests/product-surface-canonical.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - string query returns first page before scanning unrelated later regions and marks it partial` |
| `tests/reopened-ai-project-contracts.mjs` | WO-4 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:` |
| `tests/reopened-final-seven-contracts.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /createChildTaskScope\(routeSignal\)/. Input:` |
| `tests/reopened-metadata-runtime-contracts.mjs` | WO-5 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Swift metadata pages must be background priority` |
| `tests/reopened-program-capability-contract.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /reference coverage unknown/. Input:` |
| `tests/reopened-route-diff-contracts.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /onRoute: \(route, routeContext = \{\}\) =>/. Input:` |
| `tests/review-923-shard-01.test.mjs` | COMMON | 2026-12-31 | `not ok 9 - P1-S07-007/P2-S07-001/P2-S07-003/P2-S07-013: ToolRegistry concurrent signal isolation, neighborhood scope, and cycle safety` |
| `tests/review-923-shard-06.test.mjs` | COMMON | 2026-12-31 | `not ok 13 - P2-S15-004 & P1-S15-023: Win64 conservative args unique indices, >8B padded return, non-string entry reg` |
| `tests/review-923-shard-08.test.mjs` | COMMON | 2026-12-31 | `not ok 12 - P1-S10-009: routeIntent matches Japanese SOV prompts` |
| `tests/review-fix-track-1.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - P1-S11-001: stale in-flight refresh() cannot revive Admin after call() timeout` |
| `tests/review-fix-track-5.test.mjs` | COMMON | 2026-12-31 | `not ok 6 - P1-S03-002: plain OP.SEL (sel/csel/fcsel/undefined) still folds to min/max when pattern matches` |
| `tests/sandbox-opaque-output-budget-5493.test.mjs` | WO-2 | 2026-12-31 | `# SyntaxError: Unexpected token 'export'` |
| `tests/swift-abi-ir.test.mjs` | WO-5 | 2026-12-31 | `Timeout (>15s)` |
| `tests/tempo-startup-cache.test.mjs` | COMMON | 2026-12-31 | `not ok 4 - Goal 3: AnalysisResumeStore.updateLastFileMeta avoids rewriting the multi-MB Blob and app.js skips saveLastFile on restore` |
| `tests/test-diff-features-auto-perf.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: groupByFeature on 60k strings took 633ms (expected < 500ms)` |
| `tests/ui/decompiler-provenance-initial-jump.test.mjs` | WO-1 | 2026-12-31 | `Timeout (>15s)` |
| `tests/userscript-version.mjs` | WO-2 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: userscript must contain a numeric 1.0.<source epoch> version` |
| `tests/ux-review-54-candidate-summary.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/ux-review-55-search-relevance.test.mjs` | COMMON | 2026-12-31 | `not ok 7 - top Omnibox dropdown prepends goal bridge row at top and ranks matched functions by 5.5 relevance scorer` |
| `tests/v6-auto-beginner-e2e.test.mjs` | COMMON | 2026-12-31 | `not ok 2 - onBinaryReady has +0 ms synchronous overhead and enforces 4-case matrix, binaryKey & lazy hexdb` |
| `tests/v6-auto-hexsig-scanner.test.mjs` | COMMON | 2026-12-31 | `not ok 5 - selects real x64 packs from dist/hexsig-hub/manifest.json when binaryMeta.arch === "amd64"` |
| `tests/v6-auto-til-loader.test.mjs` | COMMON | 2026-12-31 | `# Error: ENOENT: no such file or directory, open '/working_dir/c_1be31357d37b7edd/repo/dist/til-hub/manifest.json'` |
| `tests/v6-clean-view-ui.test.mjs` | WO-1 | 2026-12-31 | `AssertionError [ERR_ASSERTION]: showDecompiler copy button must copy the active view text (Clean View or raw)` |
| `tests/v6-ios-beyond-ida.test.mjs` | COMMON | 2026-12-31 | `FAIL  Track 2: iOS Mach-O fingerprint auto-selects ios-sdk-core + apple-darwin-full & mounts live in WASM: AssertionError [ERR_ASSERTION]: d` |
| `tests/v6-oss-ghidra-til.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/v6-oss-llvm-demangle.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/v6-reactive-explorer-and-pseudocode-ux.test.mjs` | COMMON | 2026-12-31 | `not ok 5 - Track 2: renderPseudocodeTab awaits analysisBaseSymbolsReady, cleans up abort listener, and renders localized emptyState without ` |
| `tests/v6-track02-struct-hexsig.test.mjs` | COMMON | 2026-12-31 | `exit=1` |
| `tests/v6-track04-region-stack-asm.test.mjs` | COMMON | 2026-12-31 | `AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:` |
| `tests/v6-track05-deobf-emu.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/v6-track06-til-hub.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/v6-track08-sig-slice-deobf.test.mjs` | COMMON | 2026-12-31 | `FAIL: Value Slicing: Intra-SSA, Cross-Func inner branchFactor/edge_budget, & ARM64 dstPort kill` |
| `tests/v6-track09-hexdb-budgets.test.mjs` | COMMON | 2026-12-31 | `FAIL  OpfsBackend: crash-safe checkpoint ordering (shard -> checkpoint -> WAL replace) & replay LSN skip` |
| `tests/validation/wo2-gates.test.mjs` | WO-2 | 2026-12-31 | `not ok 1 - G-REGISTERED: passes on current repo and catches expired known-failing deadlines` |
| `tests/w-port-regressions.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/w12-w13-selective-port.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-c2-c3-c5-perfection.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-func-fingerprint.test.mjs` | COMMON | 2026-12-31 | `not ok 5 - randomized instruction streams maintain 100% bit-exact WASM === JS parity` |
| `tests/wasm-loader-init-order.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - discovers all 34 js/ files referencing getHexEngineExports (1 canonical loader + 33 callers)` |
| `tests/wasm-phase10-ida-structure-full-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-phase11-ida-webs-full-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-phase12-ida-frame-full-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-phase3-ida-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-phase5-ida-style-parity.test.mjs` | WO-1 | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-phase6-ida-structure-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-phase7-ida-expr-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-phase8-ida-stages-parity.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-refine-metrics.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wasm-streaming-loader.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - scripts/build-wasm.mjs template and index.html include streaming preload support` |
| `tests/wasm-trap-recovery-and-engine-fixes.test.mjs` | COMMON | 2026-12-31 | `Timeout (>15s)` |
| `tests/wave1-track-3.test.mjs` | COMMON | 2026-12-31 | `not ok 4 - W1-T3-4: ccmp fails closed and findCompare stops at NZCV clobbers` |
| `tests/wave1-track-5.test.mjs` | COMMON | 2026-12-31 | `not ok 3 - W1-T5-3: compileGoal reflects ENTITY_EXTRA entityGoal, entityTerms, and expects into query.goal` |
| `tests/wave1-track-9.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - [W1-T9-1][app.js] reset aborts objcBusyState and sampleOpen guide timer checks openEpoch` |
| `tests/wave2-area-e.test.mjs` | COMMON | 2026-12-31 | `not ok 8 - [E-8 P2] recognizeClamp excludes non-clamp min(x, max(x, y)) and uses sameExpr` |
| `tests/wave2-full-c.test.mjs` | COMMON | 2026-12-31 | `not ok 4 - 4. [P2] admitBoundedProposalState rejects oversized Map and Set in O(1) and charges per element` |
| `tests/wave2-full-h.test.mjs` | COMMON | 2026-12-31 | `not ok 1 - [W2-H-1a][P1] JVM iinc is stack-neutral and does not shift stackFacts before invokespecial <init>` |
