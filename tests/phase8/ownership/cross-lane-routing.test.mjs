import assert from 'node:assert/strict';
import test from 'node:test';
import { BASE, HEAD, LANE, githubWorkflow, ownershipLaneTrace, runOwnershipLane } from '../../ci/support/ownership-lane.mjs';

import {
  CROSS_LANE_ROUTES,
  validateCrossLaneInventory,
} from '../../../tools/validation/phase8/cross-lane-inventory.mjs';

const BRANCH = 'fix/main-gate-recovery-20260913';
const PHASE8_FILES = [
  '.github/workflows/phase8-ownership.yml',
  'tests/phase8/abi/hex-c3-02-boundaries.test.mjs',
  'tests/phase8/corpus/explicit-compiler-abi.test.mjs',
  'tests/phase8/ownership/cross-lane-routing.test.mjs',
  'tools/validation/phase8/cross-lane-inventory.mjs',
  'tools/validation/phase8/decoded-function-adapter.mjs',
  'tools/validation/phase8/decompile-corpus.mjs',
  'tools/validation/phase8/metrics.mjs',
  'tools/validation/phase8/verify.mjs',
  'userscript/hex.user.template.js',
  'userscript/release-version.json',
];

test('the gate-repair route admits only its Phase 8 subset', () => {
  const inventory = [...CROSS_LANE_ROUTES[BRANCH], ...PHASE8_FILES];
  const owned = validateCrossLaneInventory(BRANCH, inventory);
  assert.deepEqual(owned, [...PHASE8_FILES].sort((left, right) => Buffer.from(left).compare(Buffer.from(right))));
});

test('the gate-repair route rejects an unregistered or extra foreign path', () => {
  assert.throws(
    () => validateCrossLaneInventory('fix/unregistered-route', PHASE8_FILES),
    /no exact Phase 8 cross-lane route/,
  );
  assert.throws(
    () => validateCrossLaneInventory(BRANCH, [...CROSS_LANE_ROUTES[BRANCH], ...PHASE8_FILES, 'js/semantics/ssa/build.js']),
    /unexpected foreign paths: js\/semantics\/ssa\/build\.js/,
  );
  assert.throws(
    () => validateCrossLaneInventory(BRANCH, CROSS_LANE_ROUTES[BRANCH]),
    /no Phase 8-owned paths/,
  );
});

test('the Phase 8 subset is derived through the exact route helper', () => {
  for (const via of [LANE, githubWorkflow(8)]) {
    const trace = ownershipLaneTrace(8, BRANCH, via);
    const helper = trace.indexOf(`node tools/validation/phase8/cross-lane-inventory.mjs --branch "${BRANCH}" --base-sha "${BASE}" --head-sha "${HEAD}"`);
    const validator = trace.indexOf('node tools/validation/phase8-ownership.mjs --files-json "PROJECTED"');
    assert.notEqual(helper, -1);
    assert.ok(helper >= 0);
    assert.ok(validator > helper, 'the complete inventory is validated before its projection');
    assert.equal(runOwnershipLane(8, BRANCH, { via, fail: 'cross-lane-inventory.mjs' }).status, 1);
    assert.equal(runOwnershipLane(8, 'feature/ordinary', { via, fail: '--base-sha' }).status, 1, 'an ownership violation must fail the lane');
  }
  for (const route of Object.keys(CROSS_LANE_ROUTES)) {
    assert.ok(ownershipLaneTrace(8, route).includes(`cross-lane-inventory.mjs --branch "${route}"`), `${route} must be wired`);
  }
});

console.log('phase8 cross-lane ownership routing: PASS');

test('Jev real-game integration projects its native repair and rejects foreign drift', () => {
  const branch = 'integration/jev-realgame-final';
  const owned = [
    '.github/workflows/phase8-ownership.yml',
    'js/decompiler/pipeline-core.js',
    'js/decompiler/value-dependency.js',
    'package.json',
    'tests/phase8/ownership/cross-lane-routing.test.mjs',
    'tools/validation/phase8/cross-lane-inventory.mjs',
    'userscript/hex.user.template.js',
    'userscript/release-version.json',
  ];
  const foreign = CROSS_LANE_ROUTES[branch];
  assert.ok(foreign.includes('js/analysis/cxx/query-recovery.js'));
  assert.deepEqual(validateCrossLaneInventory(branch, [...owned, ...foreign]),
    [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))));
  assert.throws(() => validateCrossLaneInventory(branch, [...owned, ...foreign, 'js/ui/unreviewed-jev.js']),
    /unexpected foreign paths/);
  assert.throws(() => validateCrossLaneInventory(branch + '-similar', [...owned, ...foreign]),
    /no exact Phase 8 cross-lane route/);
  assert.throws(() => validateCrossLaneInventory(branch, foreign), /no Phase 8-owned paths/);
});

test('Jev real-game ownership uses the same projection in the lane and GitHub fallback', () => {
  const branch = 'integration/jev-realgame-final';
  for (const via of [LANE, githubWorkflow(8)]) {
    const trace = ownershipLaneTrace(8, branch, via);
    const helper = trace.indexOf(`node tools/validation/phase8/cross-lane-inventory.mjs --branch "${branch}" --base-sha "${BASE}" --head-sha "${HEAD}"`);
    const validator = trace.indexOf('node tools/validation/phase8-ownership.mjs --files-json "PROJECTED"');
    assert.notEqual(helper, -1);
    assert.ok(helper >= 0);
    assert.ok(validator > helper, 'the complete inventory is validated before its projection');
  }
});


test('#8936 issue batch uses an exact Phase 8 cross-lane route', () => {
  const branch = 'fix/batch-10-issues-20260915';
  const owned = [
    '.github/workflows/phase8-ownership.yml',
    'js/decompiler/idioms/arm64-clang.js',
    'tests/phase8/abi/hex-c3-02-boundaries.test.mjs',
    'tests/phase8/ownership/cross-lane-routing.test.mjs',
    'tools/validation/phase8/cross-lane-inventory.mjs',
  ];
  const foreign = CROSS_LANE_ROUTES[branch];
  const inventory = [...owned, ...foreign];
  assert.deepEqual(
    validateCrossLaneInventory(branch, inventory),
    [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))),
    'the #8936 route must return only the Phase 8-owned decompiler/ABI subset',
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, [...inventory, 'js/ui/__undeclared_8936.js']),
    /unexpected foreign paths|outside-lane|forbidden/,
    'the #8936 route must reject an undeclared foreign path',
  );
  assert.throws(
    () => validateCrossLaneInventory(`${branch}-similar`, inventory),
    /no exact Phase 8 cross-lane route/,
    'a similar batch branch name must not activate the #8936 route',
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, foreign),
    /no Phase 8-owned paths/,
    'the #8936 route must fail closed without Phase 8 evidence',
  );
  assert.ok(ownershipLaneTrace(8, branch).includes(`cross-lane-inventory.mjs --branch "${branch}"`), 'the lane must route the #8936 subset');
  const fallback = ownershipLaneTrace(8, branch, githubWorkflow(8));
  assert.ok(fallback.includes(`cross-lane-inventory.mjs --branch "${branch}"`), 'the GitHub fallback must route the #8936 subset');
});

test('#8702 root regression runner uses an exact Phase 8 cross-lane route', () => {
  const branch = 'fix/issue-8702-canonical-root-regressions';
  const owned = [
    'js/decompiler/pretty/c.js',
    'package.json',
    'tests/phase8/ownership/cross-lane-routing.test.mjs',
    'tools/validation/phase8/cross-lane-inventory.mjs',
  ];
  const foreign = CROSS_LANE_ROUTES[branch];
  const inventory = [...owned, ...foreign];
  assert.deepEqual(
    validateCrossLaneInventory(branch, inventory),
    [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))),
    'the #8702 route must return only the Phase 8-owned printer/routing subset',
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, [...inventory, 'js/ui/__undeclared_8702.js']),
    /unexpected foreign paths|outside-lane|forbidden/,
    'the #8702 route must reject an undeclared foreign path',
  );
  assert.throws(
    () => validateCrossLaneInventory(`${branch}-similar`, inventory),
    /no exact Phase 8 cross-lane route/,
    'a similar branch name must not activate the #8702 route',
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, foreign),
    /no Phase 8-owned paths/,
    'the #8702 route must fail closed without Phase 8 evidence',
  );
  assert.ok(ownershipLaneTrace(8, branch).includes(`cross-lane-inventory.mjs --branch "${branch}"`), 'the lane must route the #8702 subset');
  const fallback = ownershipLaneTrace(8, branch, githubWorkflow(8));
  assert.ok(fallback.includes(`cross-lane-inventory.mjs --branch "${branch}"`), 'the GitHub fallback must route the #8702 subset');
});

test('agy issue follow-up uses an exact Phase 8 cross-lane route', () => {
  const branch = 'codex/agy-issue-followup-20260918';
  const owned = [
    '.github/workflows/phase8-ownership.yml',
    'js/decompiler/pretty/c.js',
    'js/decompiler/truth/integer.js',
    'package.json',
    'tests/phase8/ownership/cross-lane-routing.test.mjs',
    'tools/validation/phase8/cross-lane-inventory.mjs',
  ];
  const foreign = CROSS_LANE_ROUTES[branch];
  const inventory = [...owned, ...foreign];
  assert.deepEqual(
    validateCrossLaneInventory(branch, inventory),
    [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))),
    'the agy follow-up route must return only the Phase 8-owned subset',
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, [...inventory, 'js/ui/__undeclared_agy.js']),
    /unexpected foreign paths|outside-lane|forbidden/,
    'the agy follow-up route must reject an undeclared foreign path',
  );
  assert.throws(
    () => validateCrossLaneInventory(`${branch}-similar`, inventory),
    /no exact Phase 8 cross-lane route/,
    'a similar branch name must not activate the agy route',
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, foreign),
    /no Phase 8-owned paths/,
    'the agy route must fail closed without Phase 8 evidence',
  );
  assert.ok(ownershipLaneTrace(8, branch).includes(`cross-lane-inventory.mjs --branch "${branch}"`), 'the lane must route the agy subset');
  const fallback = ownershipLaneTrace(8, branch, githubWorkflow(8));
  assert.ok(fallback.includes(`cross-lane-inventory.mjs --branch "${branch}"`), 'the GitHub fallback must route the agy subset');
});

test('Dependabot workflow group uses an exact Phase 8 cross-lane route', () => {
  const branch = "dependabot/github_actions/github-actions-436ea2ae3a";
  const owned = [
    '.github/workflows/phase8-ownership.yml',
    '.github/workflows/phase8-release-validation.yml',
    'tests/phase8/ownership/cross-lane-routing.test.mjs',
    'tools/validation/phase8/cross-lane-inventory.mjs',
  ];
  const inventory = [...owned, ...CROSS_LANE_ROUTES[branch]];
  assert.deepEqual(
    validateCrossLaneInventory(branch, inventory),
    [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))),
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, [...inventory, 'js/ui/unrelated.js']),
    /unexpected foreign paths|outside-lane|forbidden/,
  );
  assert.ok(ownershipLaneTrace(8, branch).includes(`cross-lane-inventory.mjs --branch "${branch}"`));
  const fallback = ownershipLaneTrace(8, branch, githubWorkflow(8));
  assert.ok(fallback.includes(`cross-lane-inventory.mjs --branch "${branch}"`));
});


test('#9229 G emitter repair uses an exact Phase 8 cross-lane route', () => {
  const branch = "fix/g-recompilability-production-20260919";
  const owned = [
  ".github/workflows/phase8-ownership.yml",
  "js/decompiler/pipeline-core.js",
  "js/decompiler/semantic-core.js",
  "tests/phase8/ownership/cross-lane-routing.test.mjs",
  "tools/validation/phase8/cross-lane-inventory.mjs"
];
  const foreign = CROSS_LANE_ROUTES[branch];
  assert.deepEqual(
    validateCrossLaneInventory(branch, [...owned, ...foreign]),
    [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))),
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, [...owned, ...foreign, 'js/ui/__undeclared_9229.js']),
    /unexpected foreign paths/,
  );
  assert.ok(ownershipLaneTrace(8, branch).includes(`cross-lane-inventory.mjs --branch "${branch}"`));
  const fallback = ownershipLaneTrace(8, branch, githubWorkflow(8));
  assert.ok(fallback.includes(`cross-lane-inventory.mjs --branch "${branch}"`));
});


test('#9263 performance indexing branch uses an exact Phase 8 cross-lane route', () => {
  const branch = "perf/index-repeated-semantic-lookups";
  const owned = [
  "js/decompiler/ast/nodes.js",
  "js/decompiler/phase8/aggregates.js",
  "js/decompiler/phase8/conditional-region-reachability.js",
  "js/decompiler/phase8/projection.js",
  "js/decompiler/phase8/providers.js",
  "js/decompiler/phase8/render-provenance.js",
  "js/decompiler/phase8/sccp.js",
  "js/decompiler/phase8/structuring.js",
  "tests/phase8/memory/c2-byte-forwarding-matrix.test.mjs",
  "tests/phase8/ownership/cross-lane-routing.test.mjs",
  "tests/phase8/scalar/sccp.test.mjs",
  "tools/validation/phase8/cross-lane-inventory.mjs",
];
  const foreign = CROSS_LANE_ROUTES[branch];
  assert.deepEqual(foreign, [
  ".circleci/config.yml",
  "js/analysis/summary/interprocedural.js",
  "js/schema.js",
  "js/semantics/cfg/index.js",
  "js/semantics/compat/semantic-ir-v2-to-v1-memory.js",
  "js/semantics/compat/semantic-ir-v2-to-v1-nodes.js",
  "js/semantics/compat/semantic-ir-v2-to-v1.js",
  "js/semantics/ir/from-machine-effects.js",
  "js/semantics/memoryssa/build.js",
  "js/semantics/memoryssa/contract.js",
  "js/semantics/memoryssa/operand-forwarding.js",
  "js/semantics/memoryssa/queries.js",
  "js/semantics/ssa/build.js",
  "js/semantics/ssa/contract.js",
  "js/semantics/ssa/queries.js",
  "js/semantics/ssa/validate.js",
  "tests/performance/aggregate-origin-indexing.test.mjs",
  "tests/performance/ast-source-dedup-indexing.test.mjs",
  "tests/performance/cfg-query-indexing.test.mjs",
  "tests/performance/compat-memory-definition-indexing.test.mjs",
  "tests/performance/compat-memory-region-indexing.test.mjs",
  "tests/performance/compat-projection-node-indexing.test.mjs",
  "tests/performance/conditional-region-reachability-indexing.test.mjs",
  "tests/performance/interprocedural-return-provenance-indexing.test.mjs",
  "tests/performance/machine-effect-lowering-value-indexing.test.mjs",
  "tests/performance/memoryssa-contract-validation-indexing.test.mjs",
  "tests/performance/memoryssa-operand-forwarding-indexing.test.mjs",
  "tests/performance/memoryssa-query-indexing.test.mjs",
  "tests/performance/memoryssa-stack-escape-indexing.test.mjs",
  "tests/performance/phase8-cse-instruction-position-indexing.test.mjs",
  "tests/performance/provider-region-indexing.test.mjs",
  "tests/performance/render-provenance-record-index.test.mjs",
  "tests/performance/sccp-switch-case-indexing.test.mjs",
  "tests/performance/schema-fact-indexing.test.mjs",
  "tests/performance/ssa-contract-validation-indexing.test.mjs",
  "tests/performance/ssa-query-indexing.test.mjs",
  "tests/performance/structuring-edge-indexing.test.mjs",
  "tests/phase7/ownership/cross-lane-routing.test.mjs",
  "tools/validation/phase7/cross-lane-inventory.mjs",
], 'the #9263 Phase 8 route must enumerate every foreign path exactly');
  assert.deepEqual(
    validateCrossLaneInventory(branch, [...owned, ...foreign]),
    [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))),
    'the #9263 route must project only its Phase 8-owned subset',
  );
  assert.throws(
    () => validateCrossLaneInventory(branch, [...owned, ...foreign, 'js/ui/__undeclared_9263.js']),
    /unexpected foreign paths/,
  );
  assert.ok(ownershipLaneTrace(8, branch).includes(`cross-lane-inventory.mjs --branch "${branch}"`), 'the lane must route the #9263 Phase 8 subset');
});
