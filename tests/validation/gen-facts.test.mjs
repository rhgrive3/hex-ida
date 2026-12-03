import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { computeRepoFacts, renderFactsMarkdown, runGenFacts } from '../../tools/docs/gen-facts.mjs';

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

  if (fs.existsSync(path.resolve('docs/generated/facts.json')) && (!process.env.GITHUB_EVENT_NAME || process.env.GITHUB_EVENT_NAME !== 'pull_request' || String(process.env.PR_LABELS || '').includes('generated-train'))) {
    const check = runGenFacts({ check: true });
    assert.equal(check.ok, true, `Generated docs out of sync: ${check.diffs.join(', ')}`);
  }
});
