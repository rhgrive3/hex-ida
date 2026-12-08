import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

// Exercise the actual workflow shell, not a second implementation of its policy.
const workflow = readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
const script = workflow.match(/- name: Detect source-only WASM changes at exact head\n[\s\S]*?\n        run: \|\n((?:          [^\n]*\n)+)/)?.[1];
assert.ok(script, 'WASM projection detection step must exist');
const shell = script.replace(/^          /gm, '');

test('registry rebuild detects stale inherited WASM and preserves generated-train validation', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'hex-registry-wasm-'));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 }).trim();
  const put = (path, content) => {
    const target = join(cwd, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const commit = (message) => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  const output = join(cwd, '.git', 'projection-output');
  const detect = (base, target = git('rev-parse', 'HEAD')) => {
    writeFileSync(output, '');
    execFileSync('bash', ['-c', shell], {
      cwd, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, BASE_SHA: base, TARGET_SHA: target, GITHUB_OUTPUT: output },
    });
    return readFileSync(output, 'utf8').trim();
  };
  try {
    git('init', '-q'); git('config', 'user.name', 'Registry fixture'); git('config', 'user.email', 'registry@example.invalid');
    put('cpp/engine.cpp', 'old source'); put('wasm/hex_engine.wasm', 'old bytes');
    put('js/core/hex-engine-wasm.js', 'old wrapper');
    const projection = commit('publish source and projection');
    put('docs/guide.md', 'docs only'); commit('docs only');
    assert.equal(detect(projection), 'rebuild=false', 'fresh projection need not rebuild');
    put('cpp/engine.cpp', 'new source'); const staleMain = commit('source-only main merge');
    put('docs/guide.md', 'PR docs'); commit('docs-only PR on stale main');
    assert.equal(detect(staleMain), 'rebuild=true', 'inherited source changes must trigger rebuild');
    assert.equal(detect(projection), 'rebuild=true', 'source changes within PR still trigger rebuild');
    assert.throws(() => detect(staleMain, projection), /Command failed/, 'wrong target SHA is rejected');
    put('wasm/hex_engine.wasm', 'new bytes'); put('js/core/hex-engine-wasm.js', 'new wrapper');
    const generated = commit('generated train');
    assert.equal(detect(staleMain), 'rebuild=false', 'generated train tests committed bytes');
    put('docs/guide.md', 'new docs'); commit('docs on fresh main');
    assert.equal(detect(generated), 'rebuild=false', 'fresh inherited projection remains reusable');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
