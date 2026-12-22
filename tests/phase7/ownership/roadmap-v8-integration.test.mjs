import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { BASE, HEAD, LANE, githubWorkflow, ownershipLaneTrace, runOwnershipLane } from '../../ci/support/ownership-lane.mjs';
import { BRANCH, BRANCH_ALIAS, loadRoadmapManifest, validateRoadmapManifest, validateRoadmapInventory } from '../../../tools/validation/analysis-roadmap/ownership.mjs';

test('v8 ownership validates the complete declared component union before selecting either phase', () => {
  const manifest = loadRoadmapManifest();
  const files = [...validateRoadmapManifest(manifest).keys()];
  for (const phase of ['phase7', 'phase8']) {
    assert.deepEqual(validateRoadmapInventory(BRANCH, phase, files), [...manifest.owners[phase]].sort());
    for (const foreign of ['js/semantics/ssa/validate.js', 'js/core/identity/index.js', 'js/targets/abi/registry.js',
      'js/symbolic/unreviewed.js', 'tests/phase9/unknown.test.mjs', 'package.json', '../js/analysis/index.js']) {
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, [...files, foreign]), /undeclared/);
    }
  }
});

test('C4 terminal observations and reconciled typed SSA identity regression have exact symbolic ownership', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const union = [...assignments.keys()];
  for (const file of ['js/symbolic/memory/terminal-control.js', 'tests/phase9/memory/terminal-control.test.mjs',
    'tests/phase9/translate/issue-4690-structured-ssa-id-memo-collision.test.mjs']) {
    assert.equal(assignments.get(file), 'symbolic');
    const missing = structuredClone(manifest);
    missing.owners.symbolic = missing.owners.symbolic.filter(path => path !== file);
    for (const phase of ['phase7', 'phase8']) {
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, union, missing), /undeclared/);
    }
  }
});

test('main reconciliation regression changes require their exact existing owners', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const union = [...assignments.keys()];
  for (const [file, owner] of [
    ['js/symbolic/translate/completeness.js', 'symbolic'],
    ['js/symbolic/solver/worker-protocol.js', 'symbolic'],
    ['tests/phase9/solver/worker-import-boundary.test.mjs', 'symbolic'],
    ['js/arm64.js', 'integration'],
    ['js/analyze.js', 'integration'],
    ['js/blocks-base.js', 'integration'],
    ['tests/phase4/issue-3911-blocks-base-call-arg-provenance.test.mjs', 'integration'],
    ['docs/analysis-remaining-20260914.md', 'integration'],
    ['tests/phase7/integration/analysis-entrypoint-dependencies.test.mjs', 'phase7'],
    ['tests/machine-effects/x86-long64-integer-denominator.test.mjs', 'integration'],
    ['tests/issue-4957-worker-budget-type-contract.mjs', 'integration'],
    ['tests/issue-4961-worker-request-id-identity.mjs', 'integration'],
    ['tests/phase11/jvm/issue-8724-control-overlay-order.test.mjs', 'integration'],
    ['tests/architecture-abi.mjs', 'integration'],
    ['.github/workflows/ghidra-differential.yml', 'integration'],
    ['tests/machine-effects/issue-6079-vblendmx-blend-category.test.mjs', 'integration'],
    ['tests/issue-4135-pe-section-virtual-layout.mjs', 'integration'],
    ['tests/semantic-v2/issue-c2-01-byte-exact-forwarding.test.mjs', 'integration'],
    ['tests/phase7/summary/issue-6208-local-summary-identity.test.mjs', 'phase7'],
    ['tests/phase7/types/issue-5184-structural-member-order.test.mjs', 'phase7'],
  ]) {
    assert.equal(assignments.get(file), owner);
    const missing = structuredClone(manifest);
    missing.owners[owner] = missing.owners[owner].filter(path => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase7', union, missing), /undeclared/);
  }
});

test('v8 ownership rejects blanket allowances, duplicate owners and relabeled frozen contracts', () => {
  for (const [owner, file] of [['symbolic', 'js/symbolic/**'], ['phase7', 'js/semantics/ir/nodes.js'],
    ['phase8', 'js/analysis/status.js'], ['integration', 'js/targets/abi/registry.js'], ['symbolic', 'js/ir-core.js']]) {
    const manifest = loadRoadmapManifest(); manifest.owners[owner].push(file);
    assert.throws(() => validateRoadmapManifest(manifest));
  }
  const manifest = loadRoadmapManifest(); manifest.owners.phase7.push(manifest.owners.phase7[0]);
  assert.throws(() => validateRoadmapManifest(manifest), /duplicate/);
});

test('concurrent binary work has exact ownership without granting benchmark threshold ownership', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const union = [...assignments.keys()];
  for (const file of ['js/binary/macho-indirect-symbols.js','js/binary/model.js',
    'js/binary/reader.js','js/binary/source-reader.js',
    'tests/universal-binary-benchmark.mjs','tests/universal-binary-source.mjs']) {
    assert.equal(assignments.get(file),'integration');
    const missing = structuredClone(manifest);
    missing.owners.integration = missing.owners.integration.filter(path => path !== file);
    for (const phase of ['phase7','phase8']) {
      assert.throws(() => validateRoadmapInventory(BRANCH,phase,union,missing),/undeclared/);
    }
  }
  for (const file of ['tools/benchmark/compare.mjs','js/binary/unreviewed.js']) {
    const widened = structuredClone(manifest);
    widened.owners.integration.push(file);
    assert.throws(() => validateRoadmapManifest(widened),/outside integration owner/);
  }
});

test('v8 ownership fails closed on wrong branch, missing phase and incomplete inventory', () => {
  const files = Object.values(loadRoadmapManifest().owners).flat();
  assert.throws(() => validateRoadmapInventory(`${BRANCH}-other`, 'phase7', files));
  assert.throws(() => validateRoadmapInventory(BRANCH, 'phase9', files));
  assert.throws(() => validateRoadmapInventory(BRANCH, 'phase7', []));
  assert.throws(() => validateRoadmapInventory(BRANCH, 'phase8', ['js/analysis/index.js']));
});

const CONTINUATION_BRANCH = 'codex/analysis-remaining-20260914';

test('the exact backup integration alias uses the canonical manifest and rejects sibling names', () => {
  const manifest = loadRoadmapManifest();
  const files = [...validateRoadmapManifest(manifest).keys()];
  assert.equal(manifest.branch, BRANCH);
  for (const phase of ['phase7', 'phase8']) {
    const canonical = validateRoadmapInventory(BRANCH, phase, files, manifest);
    for (const branch of [BRANCH_ALIAS, CONTINUATION_BRANCH]) {
      assert.deepEqual(validateRoadmapInventory(branch, phase, files, manifest), canonical);
      assert.throws(() => validateRoadmapInventory(branch, phase, [...files, 'js/analysis/unreviewed.js'], manifest), /undeclared/);
    }
  }
  for (const branch of [`${BRANCH_ALIAS}-other`, 'integration-candidate/local-handover-20260914-child',
    `${CONTINUATION_BRANCH}-other`, 'codex/analysis-remaining-20260915']) {
    assert.throws(() => validateRoadmapInventory(branch, 'phase7', files, manifest), /no exact roadmap integration route/);
    assert.throws(() => validateRoadmapInventory(branch, 'phase8', files, manifest), /no exact roadmap integration route/);
  }
  const aliasManifest = structuredClone(manifest);
  aliasManifest.branch = BRANCH_ALIAS;
  assert.throws(() => validateRoadmapManifest(aliasManifest), /invalid roadmap manifest identity/);
});

test('C4 conditional predicate proof and its real projection regression have exact Phase 8 ownership', () => {
  const assignments = validateRoadmapManifest(loadRoadmapManifest());
  for (const file of ['js/decompiler/phase8/conditional-region-condition.js',
    'tests/phase8/structuring/conditional-region-condition.test.mjs']) assert.equal(assignments.get(file), 'phase8');
  assert.equal(assignments.has('js/decompiler/phase8/conditional-region-unreviewed.js'), false);
});

test('C4 CFG projection has an exact compatibility owner without widening canonical CFG ownership', () => {
  const manifest = loadRoadmapManifest(), file = 'js/semantics/compat/semantic-ir-v2-to-v1-core.js';
  const union = [...validateRoadmapManifest(manifest).keys()];
  assert.equal(validateRoadmapManifest(manifest).get(file), 'semanticCompat');
  const missing = structuredClone(manifest);
  missing.owners.semanticCompat = missing.owners.semanticCompat.filter(path => path !== file);
  assert.throws(() => validateRoadmapInventory(BRANCH, 'phase8', union, missing), /undeclared roadmap path/);
  missing.owners.phase8.push(file);
  assert.throws(() => validateRoadmapManifest(missing), /phase8 contract violations/);
  manifest.owners.semanticCompat.push('js/semantics/cfg/index.js');
  assert.throws(() => validateRoadmapManifest(manifest), /outside semanticCompat owner/);
});

test('C4 precondition storage owns exact origin implementation and regression paths only', () => {
  const manifest = loadRoadmapManifest(), assignment = validateRoadmapManifest(manifest);
  for (const file of ['js/core/identity/origin.js', 'tests/core-origin-canonical-reuse.test.mjs']) {
    assert.equal(assignment.get(file), 'semanticCompat');
    const moved = structuredClone(manifest);
    moved.owners.semanticCompat = moved.owners.semanticCompat.filter(path => path !== file);
    moved.owners.phase8.push(file);
    assert.throws(() => validateRoadmapManifest(moved));
  }
  manifest.owners.semanticCompat.push('js/core/identity/index.js');
  assert.throws(() => validateRoadmapManifest(manifest), /outside semanticCompat owner/);
});

test('C4 committed views own the exact existing writer and readonly history module, without a facade wildcard', () => {
  const manifest = loadRoadmapManifest(), assignment = validateRoadmapManifest(manifest);
  for (const file of ['js/decompiler/semantic.js','js/decompiler/semantic-views.js']) {
    assert.equal(assignment.get(file), 'semanticCompat');
    const moved = structuredClone(manifest);
    moved.owners.semanticCompat = moved.owners.semanticCompat.filter(path => path !== file);
    assert.throws(() => validateRoadmapManifest(moved), /committed view writer owner/);
    moved.owners.phase8.push(file);
    assert.throws(() => validateRoadmapManifest(moved), /committed view writer owner/);
  }
  manifest.owners.phase8 = manifest.owners.phase8.filter(file => file !== 'js/decompiler/semantic-core.js');
  manifest.owners.semanticCompat.push('js/decompiler/semantic-core.js');
  assert.throws(() => validateRoadmapManifest(manifest), /outside semanticCompat owner/);
});

test('v8 integration owns only the authorized MemorySSA builder repair, not its validation contract', () => {
  const manifest = loadRoadmapManifest();
  const assignments = validateRoadmapManifest(manifest);
  for (const file of ['js/semantics/memoryssa/build.js', 'tests/semantic-v2/memoryssa-cfg.test.mjs']) {
    assert.equal(assignments.get(file), 'integration');
  }
  manifest.owners.integration.push('js/semantics/memoryssa/contract.js');
  assert.throws(() => validateRoadmapManifest(manifest), /outside integration owner/);
});

test('canonical access-provider integration owns only its fixed target adapter and boundary', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const files = ["js/semantics/memory-access-provider.js", "js/targets/architecture/arm64/memory-access-qualifiers.js", "tests/semantic-v2/issue-4513-memoryssa-access-provider-completeness.test.mjs"];
  for (const file of files) {
    assert.equal(assignments.get(file), 'integration');
    const missing = structuredClone(manifest);
    missing.owners.integration = missing.owners.integration.filter(path => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase8', [...assignments.keys()], missing), /undeclared roadmap path/);
  }
  manifest.owners.integration.push('js/targets/architecture/x86_64/memory-access-qualifiers.js');
  assert.throws(() => validateRoadmapManifest(manifest), /outside integration owner/);
});

test('135-case import declares its exact compatibility, semantic-version and regression inventory', () => {
  const manifest = loadRoadmapManifest();
  const assignments = validateRoadmapManifest(manifest);
  const expected = {
    semanticCompat: ['js/semantics/compat/semantic-ir-v2-to-v1-nodes.js'],
    phase8: ['tests/phase8/provenance/arm64-expanded-semantic-denominator.test.mjs'],
    integration: [
      'js/targets/architecture/arm64/effects/control.js',
      'js/targets/architecture/arm64/effects/dispatcher.js',
      'tests/machine-effects/a2-denominator-inventory.json',
      'tests/machine-effects/arm64-a64-decoder-denominator.test.mjs',
      'tests/machine-effects/arm64-control-flow.test.mjs',
      'tests/machine-effects/arm64-direct-branch-operand-shape.test.mjs',
      'tests/machine-effects/arm64-memory-addressing.test.mjs',
      'tests/machine-effects/issue-957-bti-guarded-page.test.mjs',
      'tests/machine-effects/phase2-release-gate.test.mjs',
      'tools/validation/machine-effects/arm64-a64-decoder-denominator.mjs',
    ],
  };
  const union = [...assignments.keys()];
  for (const [owner, files] of Object.entries(expected)) for (const file of files) {
    assert.equal(assignments.get(file), owner, `${file}: exact import owner`);
    const missing = structuredClone(manifest);
    missing.owners[owner] = missing.owners[owner].filter(path => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase8', union, missing), /undeclared roadmap path/);
  }
  for (const file of ['js/targets/architecture/arm64/effects/flags.js',
    'js/semantics/ir/contract.js', 'tools/validation/machine-effects/unreviewed.mjs']) {
    const widened = structuredClone(manifest);
    widened.owners.integration.push(file);
    assert.throws(() => validateRoadmapManifest(widened), /outside integration owner/);
  }
});

test('v8 ownership is wired in the shared lane and permanent exact-SHA fallbacks', () => {
  for (const [phase, number] of [['phase7', 7], ['phase8', 8]]) {
    for (const branch of [BRANCH, BRANCH_ALIAS, CONTINUATION_BRANCH]) {
      const job = ownershipLaneTrace(number, branch);
      const projection = job.indexOf(`node tools/validation/analysis-roadmap/ownership.mjs --branch "${branch}" --phase "${phase}"`);
      assert.ok(projection >= 0);
      assert.ok(job.includes(`--base-sha "${BASE}" --head-sha "${HEAD}"`));
      const validator = job.indexOf(`node tools/validation/${phase}-ownership.mjs --files-json "PROJECTED"`);
      assert.ok(validator >= 0);
      assert.ok(validator > projection);
      assert.ok(!job.includes(`node tools/validation/${phase}-ownership.mjs --base-sha`), 'no second route may run');
      const fallback = ownershipLaneTrace(number, branch, githubWorkflow(number));
      assert.ok(fallback.includes(`--branch "${branch}"`));
      assert.ok(fallback.includes(`--phase "${phase}"`));
      assert.ok(fallback.includes(`node tools/validation/${phase}-ownership.mjs --files-json "PROJECTED"`));
      assert.equal(fallback, job);
      for (const via of [LANE, githubWorkflow(number)]) {
        const refused = runOwnershipLane(number, branch, { via, fail: 'analysis-roadmap/ownership.mjs' });
        assert.equal(refused.status, 1, 'an undeclared roadmap path must fail the lane');
        assert.ok(!refused.trace.includes('--files-json'), 'nothing may be projected after a refusal');
      }
    }
    const similar = ownershipLaneTrace(number, `${BRANCH}-similar`);
    assert.ok(!similar.includes('analysis-roadmap/ownership.mjs'));
    assert.ok(similar.includes(`node tools/validation/${phase}-ownership.mjs --base-sha`));
    assert.ok(!similar.includes('PROJECTED'));
    assert.equal(ownershipLaneTrace(number, ''), similar, 'an unnamed head takes the same strict default route');
  }
});

test('ME-01 matrix owns exact validation paths without widening unassigned semantic contracts', () => {
  const manifest = loadRoadmapManifest();
  const assignments = validateRoadmapManifest(manifest);
  const files = [
    'tools/validation/machine-effects/ordering-undefined-matrix.mjs',
    'tests/machine-effects/ordering-undefined-matrix.test.mjs',
    'docs/analysis-improvement-finding-ledger.md',
    ...['spec', 'tasks', 'plan', 'research', 'data-model', 'quickstart']
      .map((name) => `specs/003-oracle-mask-matrix/${name}.md`),
  ];
  for (const file of files) {
    assert.equal(assignments.get(file), 'integration');
    const missing = structuredClone(manifest);
    missing.owners.integration = missing.owners.integration.filter((path) => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase8', [...assignments.keys()], missing), /undeclared roadmap path/);
  }
  for (const file of ['tools/validation/machine-effects/external-oracles.mjs',
    'js/semantics/ir/types.js', 'specs/003-oracle-mask-matrix/unreviewed.md']) {
    const widened = structuredClone(manifest);
    widened.owners.integration.push(file);
    assert.throws(() => validateRoadmapManifest(widened), /outside integration owner/);
  }
});

test('ME-01 production subject owns only its adapter and comparison tests', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  for (const file of ['tools/validation/machine-effects/production-subject.mjs',
    'tools/validation/machine-effects/minimize-mismatch.mjs', 'tests/machine-effects/mismatch-minimization.test.mjs',
    'tools/validation/machine-effects/minimize-sequence-mismatch.mjs', 'tests/machine-effects/sequence-mismatch-minimization.test.mjs',
    'tests/machine-effects/production-formal-subject.test.mjs', 'tests/machine-effects/generated-formal-evidence.test.mjs']) {
    assert.equal(assignments.get(file), 'integration');
    const missing = structuredClone(manifest);
    missing.owners.integration = missing.owners.integration.filter(path => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase8', [...assignments.keys()], missing), /undeclared roadmap path/);
  }
  manifest.owners.integration.push('js/targets/architecture/riscv64/effects/integer.js');
  assert.throws(() => validateRoadmapManifest(manifest), /outside integration owner/);
});


test('combined SYM-01 and X-03 declare exact worker, rebuild and verifier paths', () => {
  const manifest = loadRoadmapManifest(), assignment = validateRoadmapManifest(manifest);
  const expected = {
    symbolic: ['js/symbolic/solver/worker-backend.js', 'tests/phase9/solver/tiered-sym01-rescue.test.mjs'],
    phase7: ['js/analysis/discovery/artifact.js', 'tests/phase7/discovery/x03-ambiguity-artifact.test.mjs'],
    phase8: ['js/decompiler/phase8/transaction-core.js', 'js/decompiler/phase8/pass-validation-core.js'],
    integration: ['js/rebuild/format-safe.js', 'js/rebuild/transaction-v2.js',
      'tests/stage2/x03-rebuild-discovery.test.mjs', 'tools/validation/phase9/verify.mjs'],
  };
  for (const [owner, files] of Object.entries(expected)) for (const file of files) {
    assert.equal(assignment.get(file), owner);
    const missing = structuredClone(manifest);
    missing.owners[owner] = missing.owners[owner].filter(path => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase8', [...assignment.keys()], missing), /undeclared roadmap path/);
  }
  for (const foreign of ['js/rebuild/unreviewed.js', 'tools/validation/phase9/unreviewed.mjs', 'tests/scpa/unreviewed.test.mjs']) {
    const widened = structuredClone(manifest); widened.owners.integration.push(foreign);
    assert.throws(() => validateRoadmapManifest(widened), /outside integration owner/);
  }
});

test('user C1 C3 and ME ZIP declares its cumulative 39-file union with exact shared ownership', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const expected = {
    "integration": [
        "docs/analysis-roadmap-v8-integration-checkpoint.md",
        "tests/machine-effects/production-formal-subject.test.mjs",
        "tools/validation/machine-effects/production-subject.mjs",
        "docs/analysis-c1-acceptance.md",
        "docs/analysis-c3-acceptance.md",
        "js/targets/abi/aapcs64.js",
        "js/targets/abi/darwin-arm64.js",
        "js/semantics/memoryssa/proof-core.js",
        "js/targets/abi/evidence.js",
        "js/targets/abi/riscv-lp64.js",
        "tests/semantic-v2/issue-5862-alias-proof-issuer-relation-strict.test.mjs"
    ],
    "phase7": [
        "js/analysis/pointsto/local.js",
        "tests/phase7/helpers/c1-acceptance.mjs",
        "tests/phase7/helpers/fixtures.mjs",
        "tests/phase7/pointsto/c1-combined-acceptance.test.mjs",
        "tests/phase7/pointsto/loaded-pointer-recovery.test.mjs",
        "tests/phase7/summary/c1-02-target-matrix.test.mjs",
        "tests/phase7/summary/c1-combined-acceptance.test.mjs",
        "tests/phase7/types/c3-combined-acceptance.test.mjs",
        "tests/phase7/types/c3-layout-review-v6.test.mjs",
        "tests/phase7/types/consolidated-source-regressions.test.mjs",
        "js/analysis/alias/solver.js",
        "js/analysis/pointsto/alias.js",
        "js/analysis/semantic-function-base.js",
        "tests/phase7/debug/issue-4630-pdb-proc32-id-namespace.test.mjs",
        "tests/phase7/issue-3749-semantic-cfg-callsite-noreturn.test.mjs",
        "tests/phase7/issue-4062-investigation-cache-lifetime.test.mjs",
        "tests/phase7/legacy-issues-2369-2370.test.mjs",
        "tests/phase7/pointsto/issue-4165-concrete-address-canonical.test.mjs",
        "tests/phase7/pointsto/issue-4515-absolute-wrap.test.mjs"
    ],
    "phase8": [
        "tests/phase8/abi/c3-combined-acceptance.test.mjs",
        "tests/phase8/abi/hex-c3-02-boundaries.test.mjs",
        "tests/phase8/abi/hex-c3-02-required-profile-matrix.mjs",
        "tests/phase8/helpers/canonical-load-fixture.mjs",
        "tests/phase8/memory/c2-byte-forwarding-matrix.test.mjs",
        "tests/phase8/provenance/committed-view-history.test.mjs",
        "tests/phase8/provenance/compat-operand-history.test.mjs",
        "tests/phase8/provenance/public-location-history.test.mjs",
        "tests/phase8/provenance/stack-escape-history.test.mjs"
    ]
};
  const union = Object.values(expected).flat();
  assert.equal(union.length, 39);
  for (const phase of ['phase7', 'phase8']) {
    validateRoadmapInventory(BRANCH, phase, union);
    for (const [owner, files] of Object.entries(expected)) for (const file of files) {
      assert.equal(assignments.get(file), owner, file);
      const missing = structuredClone(manifest);
      missing.owners[owner] = missing.owners[owner].filter(path => path !== file);
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, union, missing), /undeclared roadmap path/);
    }
  }
  for (const file of ['js/targets/abi/registry.js', 'js/semantics/memoryssa/contract.js',
    'docs/analysis-unreviewed.md']) {
    const widened = structuredClone(manifest); widened.owners.integration.push(file);
    assert.throws(() => validateRoadmapManifest(widened), /outside integration owner/);
  }
});

test('next C1 recursive lane uses the existing canonical summary inventory', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const files = [
    "js/analysis/summary/contract-core.js",
    "js/analysis/summary/contract.js",
    "js/analysis/summary/interprocedural.js",
    "js/analysis/summary/local-core.js",
    "js/analysis/summary/local.js",
    "js/analysis/summary/return-equations.js",
    "tests/phase7/summary/c1-02-recursive-return-discovery.test.mjs",
    "tests/phase7/summary/issue-5242-contract-version-source-of-truth.test.mjs"
];
  assert.deepEqual(validateRoadmapInventory(BRANCH, 'phase7', files), [...files].sort());
  for (const file of files) {
    assert.equal(assignments.get(file), 'phase7');
    const missing = structuredClone(manifest);
    missing.owners.phase7 = missing.owners.phase7.filter(path => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase7', files, missing), /undeclared roadmap path/);
  }
  assert.throws(() => validateRoadmapInventory(BRANCH, 'phase7', [...files, 'js/analysis/summary/alternate-equations.js']), /undeclared roadmap path/);
});


test('X-02 user acceptance reserves exact corpus paths without widening Apple runtime ownership', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const files = [
    'tests/scpa/x02-apple-version-matrix.test.mjs',
    'tests/scpa/fixtures/x02-apple-version-matrix.json',
    'tests/scpa/fixtures/x02-apple-version-fixtures.mjs',
    'tests/scpa/x02-prior120-apple-version-matrix.test.mjs',
    'tests/scpa/fixtures/x02-prior120-apple-version-matrix.json',
    'tests/scpa/fixtures/x02-prior120-apple-version-fixtures.mjs',
    'tests/phase4/binary/issue-4358-elf-dynamic-xindex-common.test.mjs',
    'js/binary/macho-core.js',
    'js/swift.js',
    'js/objc.js',
    'js/metadata/swift.js',
    'tests/scpa/portable-checker.test.mjs',
    'tests/scpa/x02-declared-metadata-boundaries.test.mjs',
    'tests/scpa/fixtures/x02-dyld-shared-cache.mjs',
    'js/binary/detect.js',
    'js/binary/dyld-shared-cache-core.js',
    'js/binary/dyld-shared-cache.js',
    'js/binary/index.js',
    'js/binary/source-loaders.js',
    'tests/phase4/binary/issue-7036-dyld-shared-cache-public-input.test.mjs',
    'docs/analysis-x02-acceptance.md',
  ];
  const union = [...assignments.keys()];
  for (const phase of ['phase7', 'phase8']) {
    assert.deepEqual(validateRoadmapInventory(BRANCH, phase, union), [...manifest.owners[phase]].sort());
    for (const file of files) {
      assert.equal(assignments.get(file), 'integration');
      const missing = structuredClone(manifest);
      missing.owners.integration = missing.owners.integration.filter(path => path !== file);
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, union, missing), /undeclared roadmap path/);
    }
    for (const foreign of ['js/binary/macho-dyld.js', 'js/metadata/swift-unreviewed.js',
      'tests/scpa/fixtures/x02-unreviewed.mjs']) {
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, [...union, foreign]), /undeclared roadmap path/);
      const widened = structuredClone(manifest); widened.owners.integration.push(foreign);
      assert.throws(() => validateRoadmapManifest(widened), /outside integration owner/);
    }
  }
});


test('C4 return-target integration owns its exact canonical boundary without widening other contracts', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const files = [
    'js/semantics/ir/nodes.js', 'js/semantics/ir/function.js',
    'js/semantics/ir/from-machine-effects.js', 'js/semantics/ir/normalize-effects.js',
    'js/semantics/ssa/build.js', 'tests/semantic-v2/c4-return-control-target.test.mjs',
    'js/decompiler/phase8/analysis-identity.js',
  ];
  const union = [...assignments.keys()];
  for (const phase of ['phase7', 'phase8']) {
    assert.deepEqual(validateRoadmapInventory(BRANCH, phase, union), [...manifest.owners[phase]].sort());
    for (const file of files) {
      const owner = file === 'js/decompiler/phase8/analysis-identity.js' ? 'phase8' : 'integration';
      assert.equal(assignments.get(file), owner);
      const missing = structuredClone(manifest);
      missing.owners[owner] = missing.owners[owner].filter(path => path !== file);
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, union, missing), /undeclared roadmap path/);
    }
    for (const foreign of ['js/semantics/ir/types.js', 'js/semantics/ssa/validate.js', 'js/semantics/cfg/index.js']) {
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, [...union, foreign]), /undeclared roadmap path/);
      const widened = structuredClone(manifest); widened.owners.integration.push(foreign);
      assert.throws(() => validateRoadmapManifest(widened), /outside integration owner/);
    }
  }
});

// Imported runtime, tests and acceptance records form one checked inventory.
test('local handover and ARM64 import require every exact path without broadening sibling ownership', () => {
  const manifest = loadRoadmapManifest(), assignments = validateRoadmapManifest(manifest);
  const expected = {
  "integration": [
    "docs/解析ツール改善.md.txt",
    "js/metadata/objc.js",
    "js/targets/architecture/arm64/effects/common.js",
    "js/targets/architecture/arm64/effects/integer.js",
    "js/targets/architecture/x86_64/effects/integer.js",
    "tests/arm64-direct-branch-target-alignment.test.mjs",
    "tests/machine-effects/arm64-adr-strict-address-evidence.test.mjs",
    "tests/machine-effects/arm64-literal-memory-encoding.test.mjs",
    "docs/analysis-local-acceptance-audit.json",
    "docs/analysis-local-handover.md",
    "docs/解析ツール改善.md",
    "tests/semantic-v2/repair-v1-add-with-carry-def-use.test.mjs"
  ],
  "symbolic": [
    "tests/phase9/memory/terminal-control-equivalence.test.mjs"
  ]
};
  const union = [...assignments.keys()];
  for (const [owner, files] of Object.entries(expected)) for (const file of files) {
    assert.equal(assignments.get(file), owner);
    const missing = structuredClone(manifest);
    missing.owners[owner] = missing.owners[owner].filter(path => path !== file);
    for (const phase of ['phase7', 'phase8']) {
      assert.throws(() => validateRoadmapInventory(BRANCH, phase, union, missing), /undeclared roadmap path/);
    }
  }
  for (const file of ['js/metadata/swift-unreviewed.js', 'js/targets/architecture/arm64/effects/flags.js',
    'js/targets/architecture/x86_64/effects/simd.js',
    'tests/semantic-v2/unreviewed.test.mjs', 'docs/analysis-unreviewed.md']) {
    const widened = structuredClone(manifest);
    widened.owners.integration.push(file);
    assert.throws(() => validateRoadmapManifest(widened), /outside integration owner/);
  }
});

test('C1 corpus erratum and baseline paths require exact Phase 7 ownership', () => {
  const manifest = loadRoadmapManifest();
  const assignments = validateRoadmapManifest(manifest);
  const union = [...assignments.keys()];
  for (const file of [
    "tests/phase7/alias/issue-4777-forged-scalar-ssa-rename.test.mjs",
    "tests/phase7/alias/issue-5215-stale-escape-cache.test.mjs",
    "tools/validation/phase7/corpus-manifest.mjs",
    "tests/phase7/foundation/corpus-manifest.test.mjs",
    "tests/phase7/helpers/fixtures.mjs",
    "tests/phase7/corpus/fixtures.mjs",
    "tests/phase7/corpus/manifest.json",
    "tools/validation/phase7/scoring.mjs",
    "reports/phase7/baseline-metrics.json",
    "tests/phase7/summary/escape.test.mjs",
    "tests/phase7/alias/precision-v2.test.mjs",
    "tests/phase7/alias/c1-frame-truth-erratum.test.mjs"
]) {
    assert.equal(assignments.get(file), 'phase7');
    const missing = structuredClone(manifest);
    missing.owners.phase7 = missing.owners.phase7.filter(path => path !== file);
    assert.throws(() => validateRoadmapInventory(BRANCH, 'phase7', union, missing), /undeclared/);
  }
});
