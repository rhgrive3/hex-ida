/** REG-DOCS-FACTS-DRIFT: README, ABI.md and four other living documents gave six
 *  different sizes and export counts for the same hex_engine.wasm. They must
 *  point to docs/generated/FACTS.md. Dated records and ledgers are not listed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('../../', import.meta.url);
const LIVING_DOCS = [
  'README.md', 'ABI.md', 'PROGRESS.md', 'RESEARCH.md',
  'docs/HEX_MASTER_ARCHITECTURE.md',
  'docs/HEX_ARM64_POST_ROADMAP_COMPETITIVE_SUPREMACY_ARCHITECTURE.md',
];
const WASM_FIGURE = /\d,\d{3},\d{3}[\s*`]*(?:B\b|bytes)|\b[23]\d{2}[\s*`]*(?:exports|エクスポート)/i;

for (const doc of LIVING_DOCS) {
  test(`${doc} refers to the generated facts instead of copying them`, () => {
    const text = fs.readFileSync(new URL(doc, root), 'utf8');
    const copied = text.split('\n').filter((line) => WASM_FIGURE.test(line));
    assert.deepEqual(copied, []);
    assert.ok(text.includes('generated/FACTS.md'));
  });
}
