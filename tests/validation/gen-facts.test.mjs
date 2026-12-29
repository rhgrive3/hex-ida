import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeRepoFacts,
  isGzip9WithinTolerance,
  renderFactsMarkdown,
  runGenFacts,
} from '../../tools/docs/gen-facts.mjs';

test('gen-facts computes live WASM, registry, strength, and silent-catch metrics', () => {
  const facts = computeRepoFacts();
  assert.ok(facts.wasm.rawBytes > 1_000_000);
  assert.equal(facts.wasm.imports, 0);
  assert.ok(facts.wasm.exports >= 290);
  assert.equal(facts.testRegistry.unregisteredBaseline, 0);
  assert.ok(facts.testRegistry.totalRegistered >= 4880);
  assert.ok(facts.silentCatches.byOwner.WO2 <= 297, `WO-2 silent catches must be <= 297 (50% burn-down), got ${facts.silentCatches.byOwner.WO2}`);

  const md = renderFactsMarkdown(facts);
  assert.match(md, /±0\.5% across zlib versions/);
});

test('gen-facts --check validates generated output in an isolated temp repo and tolerates ±0.5% gzip9 variance', () => {
  assert.equal(isGzip9WithinTolerance(1004, 1000), true);
  assert.equal(isGzip9WithinTolerance(995, 1000), true);
  assert.equal(isGzip9WithinTolerance(1006, 1000), false);
  assert.equal(isGzip9WithinTolerance(NaN, 1000), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-facts-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'wasm'), { recursive: true });
    fs.symlinkSync(path.resolve('wasm/hex_engine.wasm'), path.join(tmp, 'wasm/hex_engine.wasm'));
    fs.symlinkSync(path.resolve('cpp'), path.join(tmp, 'cpp'));
    fs.mkdirSync(path.join(tmp, 'tests/registry'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'tests/registry/wo2.json'),
      JSON.stringify({ owner: 'WO-2', tests: [{ path: 'tests/a.test.mjs', lane: 'pr-fast', runner: 'node-test' }] }),
    );
    fs.mkdirSync(path.join(tmp, 'tools/validation'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'tools/validation/unregistered-tests-baseline.json'),
      JSON.stringify({ maxUnregistered: 0 }),
    );
    fs.writeFileSync(
      path.join(tmp, 'tools/validation/assert-strength-baseline.json'),
      JSON.stringify({ totalAssertions: 10, totalWeakenings: 0, files: { 'tests/a.test.mjs': { assertions: 10, weakenings: 0 } } }),
    );
    fs.writeFileSync(
      path.join(tmp, 'tools/validation/silent-catch-baseline.wo2.json'),
      JSON.stringify({ total: 5 }),
    );

    const written = runGenFacts({ repoRoot: tmp, check: false });
    assert.equal(written.ok, true);

    const exactCheck = runGenFacts({ repoRoot: tmp, check: true });
    assert.equal(exactCheck.ok, true, `Expected exact check to pass: ${exactCheck.diffs.join(', ')}`);

    // Simulate zlib ±0.4% variance in recorded facts.json & FACTS.md
    const jsonPath = path.join(tmp, 'docs/generated/facts.json');
    const mdPath = path.join(tmp, 'docs/generated/FACTS.md');
    const withinFacts = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    withinFacts.wasm.gzip9Bytes = Math.round(withinFacts.wasm.gzip9Bytes * 1.004);
    fs.writeFileSync(jsonPath, `${JSON.stringify(withinFacts, null, 2)}\n`);
    fs.writeFileSync(mdPath, renderFactsMarkdown(withinFacts));
    const tolerantCheck = runGenFacts({ repoRoot: tmp, check: true });
    assert.equal(tolerantCheck.ok, true, `Expected ±0.4% gzip9 variance to pass: ${tolerantCheck.diffs.join(', ')}`);

    // Exceeding ±0.5% variance must fail
    const outsideFacts = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    outsideFacts.wasm.gzip9Bytes = Math.round(written.facts.wasm.gzip9Bytes * 1.01);
    fs.writeFileSync(jsonPath, `${JSON.stringify(outsideFacts, null, 2)}\n`);
    fs.writeFileSync(mdPath, renderFactsMarkdown(outsideFacts));
    const failCheck = runGenFacts({ repoRoot: tmp, check: true });
    assert.equal(failCheck.ok, false);
    assert.ok(failCheck.diffs.includes('docs/generated/facts.json'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
