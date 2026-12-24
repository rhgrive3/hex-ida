import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveUserscriptReleaseVersion } from '../scripts/userscript-release-version.mjs';

const state = JSON.parse(fs.readFileSync(new URL('../userscript/release-version.json', import.meta.url), 'utf8'));
const expected = resolveUserscriptReleaseVersion(state, state);
const template = fs.readFileSync(new URL('../userscript/hex.user.template.js', import.meta.url), 'utf8');
const version = /^\/\/ @version\s+(2\.0\.[1-9]\d*)$/m.exec(template)?.[1];
assert.equal(version, expected.version, 'tracked userscript metadata must agree with the persisted release state');
assert.equal(expected.state.serial, state.serial);
assert.equal(expected.changed, false);

// Commit topology and dates are not release authority. The canonical
// published identity and runtime ID match even after a later merge.
const beforeMerge = { ...state, sourceEpoch:123, mergeCommit:'old' };
const afterMerge = { ...state, sourceEpoch:456, mergeCommit:'new' };
assert.deepEqual(resolveUserscriptReleaseVersion(beforeMerge, afterMerge), expected);

// Exercise both independent version authorities outside the tracked terminal
// serial limit. This never writes the release state or generated loader.
const fixture = { ...state, serial:41 };
const changedHash = state.releaseIdentity === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64);
const changedBuild = state.buildId === '1'.repeat(24) ? '2'.repeat(24) : '1'.repeat(24);
for (const next of [{ ...fixture, releaseIdentity:changedHash }, { ...fixture, buildId:changedBuild }]) {
  const updated = resolveUserscriptReleaseVersion(fixture, next);
  assert.equal(updated.changed, true);
  assert.equal(updated.version, '2.0.42');
  assert.equal(updated.state.releaseIdentity, next.releaseIdentity);
  assert.equal(updated.state.buildId, next.buildId);
  assert.equal(resolveUserscriptReleaseVersion(updated.state, next).version, updated.version);
}
console.log('userscript merge-stable release-version regression: PASS');
