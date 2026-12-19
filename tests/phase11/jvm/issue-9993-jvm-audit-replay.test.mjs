import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

// The round-36 ledger pins the replay file and its blob. Run that exact entry
// point from the repository root, isolated from this runner's process.exitCode.
test('#9993 JVM parser, lifter and verifier audit rows 291–294', () => {
  const result = spawnSync(process.execPath, ['docs/audit/repro-pr-9993-c-jvm.mjs'], {
    cwd: new URL('../../../', import.meta.url),
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  // A successful but incomplete replay is not coverage for all four rows.
  const groups = Array.from(result.stdout.matchAll(/^(.*?) ok /gm), match => match[1]);
  assert.deepEqual(groups, ['291', '292', '293 formats', '293 attributes', '294']);
});
