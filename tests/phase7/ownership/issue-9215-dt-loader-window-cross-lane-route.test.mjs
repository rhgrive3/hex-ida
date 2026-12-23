import assert from 'node:assert/strict';
import { githubWorkflow, ownershipLaneTrace } from '../../ci/support/ownership-lane.mjs';

import {
  CROSS_LANE_ROUTES,
  validateCrossLaneInventory,
} from '../../../tools/validation/phase7/cross-lane-inventory.mjs';

const branch = 'fix/arm64-dt-init-fini-analysis-window';
const expectedForeign = [
  ".circleci/config.yml",
  "js/binary/elf-core-original.js",
  "js/binary/elf-dynamic-original.js",
  "js/binary/elf-mapping.js",
  "js/binary/model.js",
  "js/platform/analysis-result.js",
  "js/symbols.js",
  "tests/issue-2409-function-extent-boundary.mjs",
  "tests/issue-9203-elf-loader-entry-analysis-window.mjs"
];
const owned = [
  ".github/workflows/phase7-ownership.yml",
  "js/analysis/discovery/producers.js",
  "js/analysis/query/app-adapter.js",
  "js/app.js",
  "tests/phase7/ownership/issue-9215-dt-loader-window-cross-lane-route.test.mjs",
  "tools/validation/phase7/cross-lane-inventory.mjs"
];

assert.deepEqual(
  [...CROSS_LANE_ROUTES[branch]],
  expectedForeign,
  'PR #9215 foreign allowlist must remain the exact reviewed owner surface',
);

const inventory = [...owned, ...expectedForeign];
assert.deepEqual(
  validateCrossLaneInventory(branch, inventory),
  [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))),
  'PR #9215 route must project only the Phase 7-owned subset',
);
assert.throws(
  () => validateCrossLaneInventory(branch, [...inventory, 'js/ui/__undeclared_9215.js']),
  /unexpected foreign paths/,
  'PR #9215 route must fail closed on undeclared foreign expansion',
);
assert.throws(
  () => validateCrossLaneInventory(`${branch}-similar`, inventory),
  /no exact Phase 7 cross-lane route/,
  'similar branch names must not inherit PR #9215 ownership authority',
);
assert.throws(
  () => validateCrossLaneInventory(branch, expectedForeign),
  /no Phase 7-owned paths/,
  'foreign-only inventory must not become ownership-green',
);

const laneRoute = ownershipLaneTrace(7, branch);
assert.ok(laneRoute.includes('node tools/validation/phase7/cross-lane-inventory.mjs'));
assert.ok(laneRoute.includes(`--branch "${branch}"`));
assert.ok(laneRoute.includes('node tools/validation/phase7-ownership.mjs --files-json "PROJECTED"'));
assert.ok(!ownershipLaneTrace(7, `${branch}-similar`).includes('cross-lane-inventory.mjs'), 'a similar branch must take the default route');

const githubRoute = ownershipLaneTrace(7, branch, githubWorkflow(7));
assert.ok(githubRoute.includes('node tools/validation/phase7/cross-lane-inventory.mjs'));
assert.ok(githubRoute.includes(`--branch "${branch}"`));
assert.ok(githubRoute.includes('node tools/validation/phase7-ownership.mjs --files-json "PROJECTED"'));
assert.equal(githubRoute, laneRoute, 'both entry points must run the same commands');

console.log('issue #9215 Phase 7 cross-lane ownership routing: PASS');
