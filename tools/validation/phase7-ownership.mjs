import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inventoryDigest, inventoryFromGit, regexFor } from './phase5-ownership.mjs';

/**
 * Phase 7 ownership gate.
 *
 * Phase 7 has one owner and one living integration branch, so there is no lane
 * race to police. The manifest still earns its place: it makes "may this change
 * touch that file" a checkable property, and it is what stops a precision
 * change from quietly editing the semantic IR contract, an architecture
 * decoder, or an earlier phase's frozen evidence in order to make itself pass.
 *
 * The glob and git-inventory helpers are imported from the Phase 5 gate rather
 * than reimplemented, so every phase agrees on what a path pattern means.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFEST_PATH = path.join(ROOT, 'tools/validation/phase-ownership/phase7.json');
const EXPECTED_LANES = Object.freeze(['p7']);
const EXACT_CROSS_LANE_BRANCHES = Object.freeze({
  'fix/audit-rescue-semantics-targets': Object.freeze({
    inventory: Object.freeze([
      'js/patch-arm64-asm.js',
      'js/patch-files.js',
      'js/patch.js',
      'js/semantics/cfg/index.js',
      'js/semantics/compat/index.js',
      'js/semantics/compat/legacy-value-ranges.js',
      'js/semantics/compat/machine-effects-to-v1.js',
      'js/semantics/compat/semantic-ir-v2-to-v1-finalize.js',
      'js/semantics/compat/semantic-ir-v2-to-v1-nodes.js',
      'js/semantics/effects/index.js',
      'js/semantics/ir/from-machine-effects.js',
      'js/semantics/ir/types.js',
      'js/semantics/memoryssa/build.js',
      'js/semantics/memoryssa/contract.js',
      'js/semantics/memoryssa/operand-forwarding.js',
      'js/semantics/memoryssa/queries.js',
      'js/semantics/memoryssa/validate.js',
      'js/semantics/ssa/validate.js',
      'js/semantics/ssa/value-slice.js',
      'js/targets/architecture/arm64/effects/atomic.js',
      'js/targets/architecture/arm64/effects/simd.js',
      'js/targets/architecture/arm64/effects/system.js',
      'js/targets/architecture/arm64/hexsig-norm.js',
      'js/targets/architecture/arm64e/effects.js',
      'js/targets/architecture/riscv64/decoded-instruction.js',
      'js/targets/architecture/x86_64/capstone-structured.js',
      'js/targets/architecture/x86_64/decoded-instruction.js',
      'js/targets/architecture/x86_64/effects/extended-state-helpers.js',
      'js/targets/architecture/x86_64/effects/simd.js',
      'js/targets/architecture/x86_64/hexsig-norm.js',
      'js/targets/architecture/x86_64/semantic-revalidation-worker.js',
      'js/words.js',
      'tests/machine-effects/arm64-system-barrier-domain.test.mjs',
      'tests/machine-effects/issue-8603-arm64-atomic-zr-acquire.test.mjs',
      'tests/semantic-v2/lowering-memory-control.test.mjs',
      'tools/validation/phase7-ownership.mjs',
    ]),
    owned: Object.freeze([
      'js/semantics/compat/index.js',
    ]),
  }),
  'fix/audit-rescue-analysis': Object.freeze({
    inventory: Object.freeze([
      'cpp/src/analysis/bridge_phase1_wasm.cpp',
      'cpp/src/analysis/call_abi_table_wasm.cpp',
      'cpp/src/analysis/callgraph_metrics_wasm.cpp',
      'cpp/src/analysis/hexsig_engine.cpp',
      'cpp/src/analysis/jumptable_scanner.cpp',
      'cpp/src/analysis/llvm_demangle_wasm.cpp',
      'cpp/src/analysis/msvc_demangle_wasm.cpp',
      'cpp/src/analysis/sig_prop_wasm.cpp',
      'cpp/src/analysis/swift_demangle_wasm.cpp',
      'cpp/src/analysis/til_engine.cpp',
      'cpp/src/analysis/type_arena.cpp',
      'js/analysis/alias/canonical-address-v2-core.js',
      'js/analysis/alias/legacy-safety-floor.js',
      'js/analysis/arm64-insn-bits.js',
      'js/analysis/cxx/stl-pattern-recognizer.js',
      'js/analysis/debug/dwarf.js',
      'js/analysis/debug/pdb.js',
      'js/analysis/discovery/candidates.js',
      'js/analysis/discovery/executable-coverage.js',
      'js/analysis/discovery/topology-refinement-transaction.js',
      'js/analysis/function-end-proof.js',
      'js/analysis/pinpoint-worker.js',
      'js/analysis/recovery/func-chunk-table.js',
      'js/analysis/signature/delta-porting.js',
      'js/analysis/signature/hex-sig-index.js',
      'js/analysis/signature/hex-sig-pack.js',
      'js/analysis/signature/hexsig-auto-scanner.js',
      'js/analysis/signature/hexsig-hub-loader.js',
      'js/analysis/types/constraints.js',
      'js/analysis/types/core/c11-header-parser.js',
      'js/analysis/types/core/dirty-cone.js',
      'js/analysis/types/core/global-type-map.js',
      'js/analysis/types/core/post-emit-overlay.js',
      'js/analysis/types/core/safe-type-promote.js',
      'js/analysis/types/core/sdk-batch-compiler.js',
      'js/analysis/types/core/sdk-fingerprint.js',
      'js/analysis/types/core/sdk-matcher.js',
      'js/analysis/types/core/struct-recovery.js',
      'js/analysis/types/core/swiftinterface-parser.js',
      'js/analysis/types/core/symbol-demangler.js',
      'js/analysis/types/core/tbd-parser.js',
      'js/analysis/types/core/til-auto-loader.js',
      'js/analysis/types/core/til-binary-compiler.js',
      'js/analysis/types/core/til-lite-resolver.js',
      'js/analysis/types/core/til-pack-manager.js',
      'js/analysis/types/core/til-storage.js',
      'js/analysis/types/core/type-transaction.js',
      'js/analysis/types/graph.js',
      'js/analysis/wasm-abi-scanner.js',
      'js/analysis/wasm-behavior-classifier.js',
      'js/analysis/wasm-const-table-scanner.js',
      'js/analysis/wasm-func-fingerprint.js',
      'js/analysis/wasm-jumptable-scanner.js',
      'js/analysis/wasm-objc-swift-scanner.js',
      'js/analysis/wasm-suite.js',
      'js/analysis/wasm-vtable-scanner.js',
      'js/analysis/wasm-x86-64-rmw-scanner.js',
      'js/analysis/wasm-xref-linker.js',
      'js/analyze.js',
      'js/names.js',
      'js/objc-legacy.js',
      'js/program.js',
      'js/symbols.js',
      'js/types-legacy.js',
      'tests/wave3-hexsig-til-analyze.test.mjs',
      'tools/validation/phase7-ownership.mjs',
    ]),
    owned: Object.freeze([
      'js/analysis/alias/canonical-address-v2-core.js',
      'js/analysis/alias/legacy-safety-floor.js',
      'js/analysis/arm64-insn-bits.js',
      'js/analysis/cxx/stl-pattern-recognizer.js',
      'js/analysis/debug/dwarf.js',
      'js/analysis/debug/pdb.js',
      'js/analysis/discovery/candidates.js',
      'js/analysis/discovery/executable-coverage.js',
      'js/analysis/discovery/topology-refinement-transaction.js',
      'js/analysis/function-end-proof.js',
      'js/analysis/pinpoint-worker.js',
      'js/analysis/recovery/func-chunk-table.js',
      'js/analysis/signature/delta-porting.js',
      'js/analysis/signature/hex-sig-index.js',
      'js/analysis/signature/hex-sig-pack.js',
      'js/analysis/signature/hexsig-auto-scanner.js',
      'js/analysis/signature/hexsig-hub-loader.js',
      'js/analysis/types/constraints.js',
      'js/analysis/types/core/c11-header-parser.js',
      'js/analysis/types/core/dirty-cone.js',
      'js/analysis/types/core/global-type-map.js',
      'js/analysis/types/core/post-emit-overlay.js',
      'js/analysis/types/core/safe-type-promote.js',
      'js/analysis/types/core/sdk-batch-compiler.js',
      'js/analysis/types/core/sdk-fingerprint.js',
      'js/analysis/types/core/sdk-matcher.js',
      'js/analysis/types/core/struct-recovery.js',
      'js/analysis/types/core/swiftinterface-parser.js',
      'js/analysis/types/core/symbol-demangler.js',
      'js/analysis/types/core/tbd-parser.js',
      'js/analysis/types/core/til-auto-loader.js',
      'js/analysis/types/core/til-binary-compiler.js',
      'js/analysis/types/core/til-lite-resolver.js',
      'js/analysis/types/core/til-pack-manager.js',
      'js/analysis/types/core/til-storage.js',
      'js/analysis/types/core/type-transaction.js',
      'js/analysis/types/graph.js',
      'js/analysis/wasm-abi-scanner.js',
      'js/analysis/wasm-behavior-classifier.js',
      'js/analysis/wasm-const-table-scanner.js',
      'js/analysis/wasm-func-fingerprint.js',
      'js/analysis/wasm-jumptable-scanner.js',
      'js/analysis/wasm-objc-swift-scanner.js',
      'js/analysis/wasm-suite.js',
      'js/analysis/wasm-vtable-scanner.js',
      'js/analysis/wasm-x86-64-rmw-scanner.js',
      'js/analysis/wasm-xref-linker.js',
    ]),
  }),
  'fix/ux-type-var-edit-undo': Object.freeze({
    inventory: Object.freeze([
      'css/shell.css',
      'js/analysis/query/app-adapter.js',
      'js/app.js',
      'js/ui/product-base.js',
      'js/ui/type-edit-popover.js',
      'js/ui/v6-workbench-bridge.js',
      'tests/a3-type-var-edit-undo.test.mjs',
      'tests/registry/common.json',
      'tools/validation/phase7-ownership.mjs',
    ]),
    owned: Object.freeze([
      'js/analysis/query/app-adapter.js',
      'js/app.js',
      'tools/validation/phase7-ownership.mjs',
    ]),
  }),
  // PR #9961: exact A5 UI cancellation and class-tree inventory.
  'fix/ux-analysis-cancel-and-classtree': Object.freeze({
    inventory: Object.freeze([
      '.github/workflows/phase7-ownership.yml',
      'js/app.js',
      'js/ui/panels/investigation.js',
      'js/ui/primitives.js',
      'js/ui/product-base.js',
      'js/ui/v6-workbench-bridge.js',
      'tests/phase4/issue-4631-app-function-discovery-retry.test.mjs',
      'tests/registry/common.json',
      'tests/ux-a5-cancel-classtree-pinpoint.test.mjs',
      'tools/validation/phase7-ownership.mjs',
    ]),
    owned: Object.freeze([
      '.github/workflows/phase7-ownership.yml',
      'js/app.js',
      'tools/validation/phase7-ownership.mjs',
    ]),
  }),
  'feat/wo3-evidence-graph-pinpoint': Object.freeze({
    inventory: Object.freeze([
      '.github/workflows/cpp-native-tests.yml',
      '.github/workflows/pr-fast-gate.yml',
      '.github/workflows/test-registry.yml',
      'cpp/src/decompiler/ir/ir_c_backend.cpp',
      'cpp/src/decompiler/ir/ir_c_backend.hpp',
      'cpp/src/decompiler/ir/ir_c_validate.cpp',
      'cpp/src/decompiler/ir/ir_c_validate.hpp',
      'cpp/src/decompiler/ir/ir_decompile.cpp',
      'cpp/src/decompiler/ir/ir_decompile.hpp',
      'cpp/src/decompiler/ir/ir_expr_simplify.cpp',
      'cpp/src/decompiler/ir/ir_naming.cpp',
      'cpp/src/decompiler/ir/ir_ssa.cpp',
      'cpp/tests/test_engine_runtime_native.cpp',
      'cpp/tests/test_ir_c_backend_native.cpp',
      'cpp/tests/test_ir_decompile_native.cpp',
      'docs/BRANCH_PROTECTION_WO2.md',
      'docs/generated/FACTS.md',
      'docs/generated/facts.json',
      'docs/ledger/phases.json',
      'docs/work-orders/REVIEW_2026-12-03.md',
      'docs/work-orders/WO1_F_VALIDATOR_RESULT_2026-12-03.md',
      'js/agent/tools-core.js',
      'js/analysis/cocitation-clusters.js',
      'js/analysis/cxx/class-field-aggregator.js',
      'js/analysis/cxx/object-evidence.js',
      'js/analysis/cxx/project.js',
      'js/analysis/cxx/query-recovery.js',
      'js/analysis/demand-driven-runtime.js',
      'js/analysis/entry-paths.js',
      'js/analysis/query/app-adapter.js',
      'js/analysis/semantic-namer.js',
      'js/analysis/virtual-tree.js',
      'js/auto.js',
      'js/evidence.js',
      'js/goals.js',
      'js/graphview-base.js',
      'js/pinpoint.js',
      'js/pinpoint/location-function.js',
      'js/platform/work-budget.js',
      'js/program.js',
      'js/rank.js',
      'js/report-legacy.js',
      'js/role.js',
      'js/ui/product-base.js',
      'js/vendors.js',
      'package.json',
      'tests/indirect-callers.test.mjs',
      'tests/issue-bainary-L4-pinpoint.test.mjs',
      'tests/platform/work-budget.test.mjs',
      'tests/registry/common.json',
      'tests/registry/wo1.json',
      'tests/registry/wo2.json',
      'tests/registry/wo3.json',
      'tests/registry/wo4.json',
      'tests/registry/wo5.json',
      'tests/validation/no-clock-decisions.test.mjs',
      'tests/validation/wo2-gates.test.mjs',
      'tests/wo3-evidence-graph.test.mjs',
      'tests/wo3-holdout-eval.test.mjs',
      'tests/wo3-stage-b-contracts.test.mjs',
      'tests/wo3-stage-c.test.mjs',
      'tools/pinpoint/evaluate-wo3.mjs',
      'tools/pinpoint/fit-evidence.mjs',
      'tools/validation/assert-strength-baseline.json',
      'tools/validation/clock-decisions-baseline.json',
      'tools/validation/generated-output-policy.mjs',
      'tools/validation/ledger-evidence.mjs',
      'tools/validation/no-clock-decisions.mjs',
      'tools/validation/phase-order.mjs',
      'tools/validation/phase-path-rules.json',
      'tools/validation/phase7-ownership.mjs',
      'tools/validation/prove-wo2-gates-fail-closed.mjs',
      'tools/validation/run-registry.mjs',
      'tools/validation/silent-catch-baseline.json',
      'tools/validation/silent-catch-baseline.wo3.json',
    ]),
    owned: Object.freeze([
      'js/analysis/cocitation-clusters.js',
      'js/analysis/cxx/class-field-aggregator.js',
      'js/analysis/cxx/object-evidence.js',
      'js/analysis/cxx/project.js',
      'js/analysis/cxx/query-recovery.js',
      'js/analysis/demand-driven-runtime.js',
      'js/analysis/entry-paths.js',
      'js/analysis/query/app-adapter.js',
      'js/analysis/semantic-namer.js',
      'js/analysis/virtual-tree.js',
      'tools/validation/phase7-ownership.mjs',
    ]),
  }),
  'codex/issue-campaign-20260914-lane-12-batch-05': Object.freeze({
    inventory: Object.freeze([
      'js/ai/proposals.js',
      'js/analysis/discovery/candidates.js',
      'js/analysis/discovery/producers.js',
      'js/semantics/memoryssa/proof-core.js',
      'tests/phase12/adversarial/issue-8973-proposal-typed-state-pre-admission-budget.test.mjs',
      'tests/phase7/discovery/issue-8846-loader-start-not-authorize-inferred-extent.test.mjs',
      'tests/semantic-v2/issue-8740-memoryssa-access-provider-architecture-neutrality.test.mjs',
      'tools/validation/phase7-ownership.mjs',
    ]),
    owned: Object.freeze([
      'js/analysis/discovery/candidates.js',
      'js/analysis/discovery/producers.js',
      'tests/phase7/discovery/issue-8846-loader-start-not-authorize-inferred-extent.test.mjs',
      'tools/validation/phase7-ownership.mjs',
    ]),
  }),
});

export { inventoryDigest, inventoryFromGit, regexFor };

function matches(file, patterns) {
  return patterns.some((pattern) => regexFor(pattern).test(file));
}

function sameMembers(actual, expected) {
  return actual.length === expected.length && expected.every((value) => actual.includes(value));
}

export function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['manifest must be an object'];
  if (manifest.phase !== 7) errors.push('phase must be 7');
  if (!Number.isSafeInteger(manifest.version) || manifest.version < 1) errors.push('version must be a positive integer');
  if (manifest.singleOwnerLane !== 'p7') errors.push('singleOwnerLane must be p7');
  if (!manifest.lanes || typeof manifest.lanes !== 'object' || Array.isArray(manifest.lanes)) {
    errors.push('lanes must be an object');
  } else if (!sameMembers(Object.keys(manifest.lanes), EXPECTED_LANES)) {
    errors.push(`lanes must be exactly: ${EXPECTED_LANES.join(', ')}`);
  } else if (!Array.isArray(manifest.lanes.p7) || manifest.lanes.p7.length === 0) {
    errors.push('p7 must own at least one path');
  }
  for (const field of ['contractPaths', 'sharedIntegrationPaths', 'generatedPaths', 'releaseOnlyPaths', 'forbiddenPaths']) {
    if (!Array.isArray(manifest[field]) || manifest[field].length === 0) errors.push(`${field} must be a non-empty array`);
  }
  // A forbidden path that the lane also owns would be silently contradictory.
  for (const forbidden of manifest.forbiddenPaths ?? []) {
    if ((manifest.lanes?.p7 ?? []).includes(forbidden)) errors.push(`path is both owned and forbidden: ${forbidden}`);
  }
  // A manifest that declares a generated or release-only path the lane cannot
  // write is self-contradictory: the only lane there is would be blocked from
  // completing its own generated-output transaction. Phase 4 shipped exactly
  // this contradiction, so it is checked rather than trusted.
  const owned = manifest.lanes?.p7 ?? [];
  for (const field of ['generatedPaths', 'releaseOnlyPaths']) {
    for (const declared of manifest[field] ?? []) {
      if (!owned.includes(declared)) errors.push(`${field} declares a path the lane does not own: ${declared}`);
    }
  }
  for (const field of ['generatedWriteOwners', 'releaseWriteOwners']) {
    const owners = manifest[field];
    if (!Array.isArray(owners) || owners.length === 0) errors.push(`${field} must name at least one lane`);
    else for (const lane of owners) if (!manifest.lanes?.[lane]) errors.push(`${field} names unknown lane: ${lane}`);
  }
  return errors;
}

export function loadManifest(manifestPath = MANIFEST_PATH) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const errors = validateManifest(manifest);
  if (errors.length) throw new TypeError(`invalid Phase 7 ownership manifest: ${errors.join('; ')}`);
  return manifest;
}

function validateRepositoryPath(file) {
  if (typeof file !== 'string' || file.length === 0) return 'path must be a non-empty string';
  if (file.includes('\0')) return 'path must not contain NUL';
  if (file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file)) return 'path must be repository-relative';
  const segments = file.split('/');
  if (segments.includes('..') || segments.includes('.')) return 'path must not contain traversal segments';
  return null;
}

export function validateFiles(manifest, files, { allowEmpty = false } = {}) {
  if (!Array.isArray(files)) throw new TypeError('changed-file inventory must be an array');
  if (!allowEmpty && files.length === 0) throw new TypeError('changed-file inventory must not be empty');
  const unique = Array.from(new Set(files)).sort((left, right) => Buffer.from(left).compare(Buffer.from(right)));
  const violations = [];
  for (const file of unique) {
    const invalid = validateRepositoryPath(file);
    if (invalid) { violations.push({ file, category: 'invalid-path', detail: invalid }); continue; }
    if (matches(file, manifest.forbiddenPaths)) {
      const rationale = Object.entries(manifest.forbiddenRationale ?? {})
        .find(([pattern]) => regexFor(pattern).test(file))?.[1] ?? 'path is forbidden to Phase 7';
      violations.push({ file, category: 'forbidden', detail: rationale });
    }
    if (!matches(file, manifest.lanes.p7)) {
      violations.push({ file, category: 'outside-lane', detail: 'p7 owns no matching path' });
    }
  }
  return Object.freeze({ lane: 'p7', files: Object.freeze(unique), violations: Object.freeze(violations), valid: violations.length === 0 });
}

function parseArguments(argv) {
  const allowed = new Set(['--files-json', '--base-sha', '--head-sha', '--check-manifest']);
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!allowed.has(token)) throw new TypeError(`unknown argument: ${token}`);
    if (values.has(token)) throw new TypeError(`duplicate argument: ${token}`);
    if (token === '--check-manifest') values.set(token, true);
    else {
      const value = argv[index + 1];
      if (value == null || value.startsWith('--')) throw new TypeError(`missing value for ${token}`);
      values.set(token, value);
      index += 1;
    }
  }
  return values;
}

export function runCli(argv = process.argv.slice(2), { root = ROOT, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const args = parseArguments(argv);
    const manifest = loadManifest();
    if (args.has('--check-manifest')) {
      if (args.size !== 1) throw new TypeError('--check-manifest cannot be combined with inventory arguments');
      stdout.write(`${JSON.stringify({ phase: 7, manifestVersion: manifest.version, lanes: EXPECTED_LANES, valid: true })}\n`);
      return 0;
    }
    const usesJson = args.has('--files-json');
    const usesGit = args.has('--base-sha') || args.has('--head-sha');
    if (usesJson === usesGit) throw new TypeError('choose exactly one inventory source: --files-json or --base-sha with --head-sha');
    let files;
    let baseSha = null;
    let headSha = null;
    if (usesJson) {
      const parsed = JSON.parse(args.get('--files-json'));
      if (!Array.isArray(parsed)) throw new TypeError('--files-json must encode an array');
      files = parsed;
    } else {
      if (!args.has('--base-sha') || !args.has('--head-sha')) throw new TypeError('--base-sha and --head-sha are both required');
      const inventory = inventoryFromGit(root, args.get('--base-sha'), args.get('--head-sha'));
      ({ files, baseSha, headSha } = inventory);
      const exactRoute = EXACT_CROSS_LANE_BRANCHES[process.env.CIRCLE_BRANCH ?? ''];
      if (exactRoute) {
        const actual = [...new Set(files)].sort((left, right) => Buffer.from(left).compare(Buffer.from(right)));
        const expected = [...exactRoute.inventory].sort((left, right) => Buffer.from(left).compare(Buffer.from(right)));
        if (!sameMembers(actual, expected)) {
          throw new TypeError(`exact cross-lane inventory mismatch for ${process.env.CIRCLE_BRANCH}: ${JSON.stringify({ actual, expected })}`);
        }
        files = [...exactRoute.owned];
      }
    }
    const validation = validateFiles(manifest, files);
    if (!validation.valid) {
      for (const item of validation.violations) stderr.write(`phase7 ownership: ${item.category}: ${JSON.stringify(item.file)}: ${item.detail}\n`);
      return 1;
    }
    stdout.write(`${JSON.stringify({ phase: 7, manifestVersion: manifest.version, lane: 'p7', baseSha, headSha, changedFiles: validation.files.length, inventoryDigest: inventoryDigest(validation.files), violations: 0 })}\n`);
    return 0;
  } catch (error) {
    stderr.write(`phase7 ownership: ${error.message}\n`);
    return 2;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = runCli();
