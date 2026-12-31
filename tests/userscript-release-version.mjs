import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveUserscriptReleaseVersion } from '../scripts/userscript-release-version.mjs';
await import('./userscript-publication.mjs');

const a = 'a'.repeat(64), b = 'b'.repeat(64);
const buildA = '1'.repeat(24), buildB = '2'.repeat(24);
const same = resolveUserscriptReleaseVersion({ serial: 41, releaseIdentity: a, buildId: buildA }, { releaseIdentity: a, buildId: buildA });
assert.equal(same.version, '2.0.41');
assert.equal(same.changed, false);
assert.equal(same.state.serial, 41);

// Release metadata is typed JSON; a one-element array is not an identifier.
for (const candidate of [
  { releaseIdentity: [a], buildId: buildA },
  { releaseIdentity: a, buildId: [buildA] },
  { releaseIdentity: a, buildId: [] },
]) {
  assert.throws(() => resolveUserscriptReleaseVersion(
    { serial: 41, releaseIdentity: a, buildId: buildA }, candidate,
  ), /release identity|buildId/);
}

const sameUppercasePrevious = resolveUserscriptReleaseVersion(
  { serial: 41, releaseIdentity: a.toUpperCase(), buildId: buildA.toUpperCase() },
  { releaseIdentity: a, buildId: buildA },
);
assert.equal(sameUppercasePrevious.version, '2.0.41');
assert.equal(sameUppercasePrevious.changed, false);
assert.deepEqual(sameUppercasePrevious.state, { serial: 41, releaseIdentity: a, buildId: buildA });

const sameMixedCasePrevious = resolveUserscriptReleaseVersion(
  { serial: 41, releaseIdentity: `${'A'.repeat(32)}${'a'.repeat(32)}`, buildId: `${'1'.repeat(12)}${'A'.repeat(12)}` },
  { releaseIdentity: a, buildId: `${'1'.repeat(12)}${'a'.repeat(12)}` },
);
assert.equal(sameMixedCasePrevious.changed, false);
assert.equal(sameMixedCasePrevious.state.serial, 41);

const runtimeChange = resolveUserscriptReleaseVersion(same.state, { releaseIdentity: b, buildId: buildB });
assert.equal(runtimeChange.version, '2.0.42');
assert.equal(runtimeChange.changed, true);
assert.equal(runtimeChange.state.serial, 42);

const loaderOnlyChange = resolveUserscriptReleaseVersion({ serial: 42, releaseIdentity: b, buildId: buildB }, { releaseIdentity: a, buildId: buildB });
assert.equal(loaderOnlyChange.version, '2.0.43', 'loader/release identity changes must bump even when runtime buildId is unchanged');

assert.throws(() => resolveUserscriptReleaseVersion({ serial: 0 }, { releaseIdentity: a, buildId: buildA }));

// #9212: persisted serial authority is typed state. Values that Number() could
// coerce into a valid serial must still be rejected rather than canonicalized.
for (const serial of [true, '1', '41', [1], ['41'], { valueOf: () => 41 }]) {
  assert.throws(
    () => resolveUserscriptReleaseVersion({ serial, releaseIdentity: a, buildId: buildA }, { releaseIdentity: a, buildId: buildA }),
    /invalid or exhausted/,
  );
}
let coercionAttempted = false;
assert.throws(
  () => resolveUserscriptReleaseVersion(
    { serial: { valueOf() { coercionAttempted = true; return 41; } }, releaseIdentity: a, buildId: buildA },
    { releaseIdentity: a, buildId: buildA },
  ),
  /invalid or exhausted/,
);
assert.equal(coercionAttempted, false, 'invalid serial objects must be rejected without invoking coercion hooks');

for (const serial of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
  assert.throws(
    () => resolveUserscriptReleaseVersion({ serial, releaseIdentity: a, buildId: buildA }, { releaseIdentity: a, buildId: buildA }),
    /invalid or exhausted/,
  );
}

assert.throws(() => resolveUserscriptReleaseVersion({ serial: 41, releaseIdentity: a, buildId: buildA }, { releaseIdentity: 'bad', buildId: buildA }));
assert.throws(() => resolveUserscriptReleaseVersion({ serial: 41, releaseIdentity: 'bad', buildId: buildA }, { releaseIdentity: a, buildId: buildA }));
assert.throws(() => resolveUserscriptReleaseVersion({ serial: 41, releaseIdentity: a, buildId: 'bad' }, { releaseIdentity: a, buildId: buildA }));

// #9182: terminal serial unchanged must be resolved, while increment exhausts
const terminalUnchanged = resolveUserscriptReleaseVersion(
  { serial: 9_999_999_999, releaseIdentity: a, buildId: buildA },
  { releaseIdentity: a, buildId: buildA },
);
assert.equal(terminalUnchanged.changed, false);
assert.equal(terminalUnchanged.version, '2.0.9999999999');
assert.equal(terminalUnchanged.state.serial, 9_999_999_999);

// #9182: terminal serial with changed identity must throw exhaustion error
assert.throws(
  () => resolveUserscriptReleaseVersion(
    { serial: 9_999_999_999, releaseIdentity: a, buildId: buildA },
    { releaseIdentity: b, buildId: buildA },
  ),
  /exhausted/,
);

// #9182: terminal serial with changed buildId must throw exhaustion error
assert.throws(
  () => resolveUserscriptReleaseVersion(
    { serial: 9_999_999_999, releaseIdentity: a, buildId: buildA },
    { releaseIdentity: a, buildId: buildB },
  ),
  /exhausted/,
);

// #9182: serial 9_999_999_998 can still transition to terminal serial
const penultimate = resolveUserscriptReleaseVersion(
  { serial: 9_999_999_998, releaseIdentity: a, buildId: buildA },
  { releaseIdentity: b, buildId: buildB },
);
assert.equal(penultimate.changed, true);
assert.equal(penultimate.version, '2.0.9999999999');
assert.equal(penultimate.state.serial, 9_999_999_999);

// #9182: serial beyond terminal is invalid
assert.throws(
  () => resolveUserscriptReleaseVersion(
    { serial: 10_000_000_000, releaseIdentity: a, buildId: buildA },
    { releaseIdentity: a, buildId: buildA },
  ),
  /invalid or exhausted/,
);

const releaseState = JSON.parse(fs.readFileSync(new URL('../userscript/release-version.json', import.meta.url), 'utf8'));
const template = fs.readFileSync(new URL('../userscript/hex.user.template.js', import.meta.url), 'utf8');
const version = /^\/\/ @version\s+(\S+)/m.exec(template)?.[1];
assert.equal(version, '2.0.' + releaseState.serial, 'committed userscript metadata must match release-version state');
assert.match(releaseState.releaseIdentity, /^[a-f0-9]{64}$/);
assert.match(releaseState.buildId, /^[a-f0-9]{24}$/);
assert.ok(template.includes(releaseState.buildId), 'committed userscript loader must embed the release state buildId');
await import('./userscript-deployment-identity.mjs');
await import('./userscript-origin-policy.mjs');
await import('./dev-agent/post-bootstrap-self-improvement-kernel.mjs');
await import('./dev-agent/dom-skill-system.mjs');
await import('./dev-agent/iframe-worker-pool.mjs');
await import('./dev-agent/iframe-worker-pool-cancellation.mjs');
await import('./dev-agent/bootstrap-explicit-opt-in.mjs');
await import('./dev-agent/rpc-close-cancellation.mjs');
await import('./dev-agent/supervisor-progress-budget.mjs');
console.log('Userscript release-version contract passed');
