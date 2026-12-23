import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { outputs, needsTrain, inspectProjection, needsProjection, projectionMetadata, isProvenanceOnly, supersededTrains } from './generated-train.mjs';
assert.equal(needsTrain([]), false);
assert.equal(needsTrain(outputs), false);
assert.equal(needsTrain(['cpp/a.cpp', ...outputs]), true);
assert.equal(needsTrain(['js/core/hex-engine-wasm.js.bak']), true);
const cwd = mkdtempSync(join(tmpdir(), 'hex-train-'));
const git = (...args) => execFileSync('git', args, {cwd, stdio: 'pipe'});
const write = (p, content='base') => {
  mkdirSync(dirname(join(cwd,p)), {recursive:true});
  writeFileSync(join(cwd,p), content);
};
try {
  git('init','-q');
  for (const p of outputs) write(p);
  write('source.cpp');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  assert.deepEqual(inspectProjection(cwd), []);
  write('userscript/hex.user.template.js','changed');
  assert.deepEqual(inspectProjection(cwd), ['userscript/hex.user.template.js']);
  git('restore','.');
  write('source.cpp','changed');
  assert.throws(()=>inspectProjection(cwd), /touched source/);
  git('restore','.');
  write('unknown.txt');
  assert.throws(()=>inspectProjection(cwd), /untracked/);
  rmSync(join(cwd,'unknown.txt'));
  rmSync(join(cwd,'userscript/release-version.json'));
  assert.throws(()=>inspectProjection(cwd), /deleted/);
  git('restore','.');
  write('wasm/hex_engine.wasm','changed');
  assert.throws(()=>inspectProjection(cwd), /coupled/);
  for (const p of ['js/core/hex-engine-wasm.js','userscript/hex.user.template.js','userscript/release-version.json']) write(p,'changed');
  assert.equal(inspectProjection(cwd).length,4);
  git('restore','.');
  const commit = (message) => {
    git('add','.');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm',message);
  };
  assert.equal(needsProjection(cwd), true, 'legacy manifest must bootstrap');
  const mark = () => write('MANIFEST.json', JSON.stringify({trainProjection: projectionMetadata(cwd)}));
  const mainBranch = git('symbolic-ref', '--short', 'HEAD').toString().trim();
  git('switch', '-c', 'automation/generated-fixture');
  mark();
  commit('verified projection');
  git('switch', mainBranch);
  assert.equal(needsProjection(cwd), true, 'published but unmerged marker cannot prove main current');
  git('merge', '--ff-only', 'automation/generated-fixture');
  assert.equal(needsProjection(cwd), false, 'merged tracked manifest proves main current');
  write('source.cpp','source event');
  commit('source event, generation cancelled');
  assert.equal(needsProjection(cwd), true);
  write('docs/generated/facts.json','later facts-only event');
  commit('facts-only event');
  assert.equal(needsTrain(['docs/generated/facts.json']), false);
  assert.equal(needsProjection(cwd), true, 'replacement must inherit cancelled source work');
  mark();
  commit('replacement projection');
  assert.equal(needsProjection(cwd), false, 'verified generated merge must not self-loop');
  write('docs/generated/facts.json','later live facts');
  commit('live facts');
  assert.equal(needsProjection(cwd), false);
  write('wasm/hex_engine.wasm','unexpected stale artifact');
  commit('stale artifact');
  assert.equal(needsProjection(cwd), true, 'artifact mismatch cannot skip recovery');
  // CI-TRAIN-PROVENANCE-ONLY: exercise the real `stage` CLI on both sides.
  const stage = () => {
    const out = execFileSync(process.execPath, [fileURLToPath(new URL('./generated-train.mjs', import.meta.url)), 'stage'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('reset', '-q');
    return out;
  };
  const manifest = (stamp, extra = {}) => write('MANIFEST.json', JSON.stringify({
    generatedAt: stamp, baseCommit: stamp, trainProjection: projectionMetadata(cwd), modules: ['a'], ...extra }));
  manifest('one');
  assert.equal(stage(), 'true', 'HEAD without provenance fields must be published');
  commit('provenance projection');
  write('source.cpp', 'comment-only source event');
  commit('source event with identical artifacts');
  assert.equal(needsProjection(cwd), true, 'a source event is always rebuilt');
  manifest('two');
  assert.equal(isProvenanceOnly(['MANIFEST.json'], cwd), true);
  assert.equal(stage(), 'false', 'commit label, time and fingerprint alone must not open a PR');
  assert.equal(needsProjection(cwd), true, 'a skipped publication must still be rebuilt by the next push');
  manifest('two', { modules: ['a', 'b'] });
  assert.equal(stage(), 'true', 'any other manifest difference is content');
  manifest('two', { trainProjection: { ...projectionMetadata(cwd), version: 2 } });
  assert.equal(stage(), 'true', 'an unknown projection version is published');
  write('MANIFEST.json', 'not json');
  assert.equal(isProvenanceOnly(['MANIFEST.json'], cwd), false, 'unreadable manifests are never equal');
  manifest('two');
  write('docs/generated/facts.json', 'new facts');
  assert.equal(stage(), 'true', 'any second changed output is content');
  git('restore', 'docs/generated/facts.json', 'MANIFEST.json');
  write('wasm/hex_engine.wasm', 'artifact not matching the merged marker');
  commit('artifact drift');
  const drift = JSON.parse(readFileSync(join(cwd, 'MANIFEST.json'), 'utf8'));
  write('MANIFEST.json', JSON.stringify({ ...drift, generatedAt: 'three' }));
  assert.equal(stage(), 'true', 'markers that both miss the committed artifact prove nothing');
  git('restore', 'MANIFEST.json');
  git('rm', 'MANIFEST.json');
  commit('missing manifest');
  assert.equal(needsProjection(cwd), true, 'missing tracked manifest must rebuild');
} finally {
  rmSync(cwd,{recursive:true,force:true});
}
// CI-TRAIN-SUPERSEDE: only this repository's exact publisher branches qualify.
{
  const now = 'a'.repeat(40), old = 'b'.repeat(40), repo = 'owner/repo';
  const pr = (number, over = {}) => ({ number, state: 'open', base: { ref: 'main' }, labels: [{ name: 'generated-train' }],
    head: { ref: 'automation/generated-' + old, repo: { full_name: repo } }, ...over });
  const head = (ref, full_name = repo) => ({ head: { ref, repo: { full_name } } });
  assert.deepEqual(supersededTrains([
    pr(1), pr(2, head('automation/generated-' + now)), pr(3, head('automation/generated-' + old, 'fork/repo')),
    pr(4, head('automation/generated-' + old + '-x')), pr(5, head('fix/feature')), pr(6, { labels: [] }),
    pr(7, { state: 'closed' }), pr(8, { base: { ref: 'release' } }), pr(9, { head: { ref: 'automation/generated-' + old, repo: null } }),
  ], now, repo), [{ number: 1, sha: old }]);
  assert.throws(() => supersededTrains([], 'main', repo), /Invalid supersede/);
}
console.log('generated train policy: PASS');
