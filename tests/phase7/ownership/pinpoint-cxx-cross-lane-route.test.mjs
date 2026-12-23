import assert from 'node:assert/strict';
import test from 'node:test';
import { BASE, HEAD, LANE, githubWorkflow, ownershipLaneTrace, runOwnershipLane } from '../../ci/support/ownership-lane.mjs';

import { CROSS_LANE_ROUTES, validateCrossLaneInventory } from '../../../tools/validation/phase7/cross-lane-inventory.mjs';
import { loadManifest, validateFiles } from '../../../tools/validation/phase7-ownership.mjs';

const branch = 'fix/pinpoint-cxx-member-candidates';
const foreign = [
  '.circleci/config.yml',
  'js/auto.js',
  'js/narrate.js',
  'js/panels-base.js',
  'js/pinpoint-fields.js',
  'js/pinpoint/rank-core.js',
  'js/pinpoint.js',
  'scripts/validate-pinpoint-cxx-members.mjs',
  'tests/auth/build-policy.test.mjs',
  'tests/issue-4964-raw-binary-egress-classification.mjs',
];
const owned = [
  '.github/workflows/phase7-ownership.yml',
  'js/analysis/cxx/member-index.js',
  'js/analysis/cxx/object-evidence.js',
  'js/analysis/cxx/project.js',
  'js/analysis/investigation-service.js',
  'js/analysis/query/app-adapter.js',
  'tests/phase7/cxx/pinpoint-member-index.test.mjs',
  'tests/phase7/cxx/pinpoint-publication.test.mjs',
  'tests/phase7/cxx/projection.test.mjs',
  'tests/phase7/ownership/pinpoint-cxx-cross-lane-route.test.mjs',
  'tools/validation/phase7/cross-lane-inventory.mjs',
  'userscript/hex.user.template.js',
  'userscript/release-version.json',
];

test('C++ publication routes its exact actual inventory without widening Phase 7 ownership', () => {
  assert.deepEqual([...CROSS_LANE_ROUTES[branch]], foreign);
  const projected = validateCrossLaneInventory(branch, [...owned, ...foreign, owned[0]]);
  assert.deepEqual(projected, [...owned].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))));
  const manifest = loadManifest();
  assert.equal(validateFiles(manifest, projected).violations.length, 0);
  assert.equal(validateFiles(manifest, foreign).violations.length, foreign.length);
});

test('C++ publication route rejects undeclared owners, lookalike branches, and foreign-only changes', () => {
  for (const file of ['js/semantics/ir/nodes.js', 'js/pinpoint-extra.js', 'scripts/unreviewed.mjs']) {
    assert.throws(() => validateCrossLaneInventory(branch, [...owned, ...foreign, file]), /unexpected foreign paths/);
  }
  assert.throws(() => validateCrossLaneInventory(`${branch}-similar`, [...owned, ...foreign]), /no exact Phase 7 cross-lane route/);
  assert.throws(() => validateCrossLaneInventory(branch, foreign), /no Phase 7-owned paths/);
});

test('real-game integration declares evaluation paths exactly and rejects unrelated source or reports', () => {
  const integration = 'integration/jev-realgame-final';
  const actual = [...owned, ...CROSS_LANE_ROUTES[integration]];
  assert.ok(validateCrossLaneInventory(integration, actual).length > 0);
  for (const path of ['js/decompiler/semantic-core.js','reports/unrelated/unreviewed.json','scripts/unreviewed.mjs']) {
    assert.throws(() => validateCrossLaneInventory(integration,[...actual,path]), /unexpected foreign paths/);
  }
  assert.throws(() => validateCrossLaneInventory(`${integration}-extra`,actual),/no exact Phase 7/);
  for (const via of [LANE, githubWorkflow(7)]) {
    assert.ok(ownershipLaneTrace(7, integration, via).includes(`cross-lane-inventory.mjs --branch "${integration}"`));
  }
});

test('shared lane C++ route validates the exact base/head inventory and canonical owned subset', () => {
  const route = ownershipLaneTrace(7, branch);
  const inventory = route.indexOf('node tools/validation/phase7/cross-lane-inventory.mjs');
  assert.ok(inventory >= 0);
  for (const argument of [`--branch "${branch}"`, `--base-sha "${BASE}"`, `--head-sha "${HEAD}"`]) {
    assert.ok(route.includes(argument), `missing exact inventory argument ${argument}`);
  }
  const validator = route.indexOf('node tools/validation/phase7-ownership.mjs --files-json "PROJECTED"');
  assert.ok(validator > inventory, 'the complete inventory is validated before its projection');
  assert.ok(!ownershipLaneTrace(7, `${branch}-similar`).includes('cross-lane-inventory.mjs'), 'a lookalike must take the default route');
});

test('GitHub Actions C++ route validates the exact base/head inventory and canonical owned subset', () => {
  const route = ownershipLaneTrace(7, branch, githubWorkflow(7));
  assert.ok(route.includes('node tools/validation/phase7/cross-lane-inventory.mjs'));
  for (const argument of [`--branch "${branch}"`, `--base-sha "${BASE}"`, `--head-sha "${HEAD}"`]) {
    assert.ok(route.includes(argument), `missing exact inventory argument ${argument}`);
  }
  assert.ok(route.includes('node tools/validation/phase7-ownership.mjs --files-json "PROJECTED"'));
  assert.equal(runOwnershipLane(7, branch, { via: githubWorkflow(7), fail: 'cross-lane-inventory.mjs' }).status, 1, 'an undeclared foreign path must fail');
});
