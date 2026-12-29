// REG-EVIDENCE-TABLE-BUNDLED: the web build is bundled, so a file next to the
// source module is not next to the built one. The learned weights were fetched
// that way, the request failed without a word, and only production ranked with
// the old weights (js/pinpoint/rank-core.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { build } from 'esbuild';
import { ensureDefaultEvidenceTableV2 } from '../js/pinpoint/rank-core.js';

const entry = new URL('../js/pinpoint/rank-core.js', import.meta.url).pathname;
const source = JSON.parse(fs.readFileSync(new URL('../js/pinpoint/evidence-table.v2.json', import.meta.url), 'utf8'));

const { outputFiles: [bundle] } = await build({
  entryPoints: [entry], bundle: true, minify: true, write: false, platform: 'browser',
  format: 'iife', globalName: 'rankCore', logLevel: 'silent',
});

for (const [name, fetch] of [
  ['the host has no such file', async () => ({ ok: false, status: 404 })],
  ['the host answers with its page', async () => ({ ok: true, status: 200, json: async () => JSON.parse('<!doctype html>') })],
  ['the request fails', async () => { throw new TypeError('Failed to fetch'); }],
]) {
  test(`a bundled browser build carries the learned evidence weights: ${name}`, async () => {
    const context = vm.createContext({ TextEncoder, TextDecoder, URL, fetch });
    vm.runInContext(`${bundle.text}\n;globalThis.rankCore = rankCore;`, context);
    const table = await context.rankCore.ensureDefaultEvidenceTableV2();
    assert.ok(table, 'the built file has no evidence table');
    const expected = await ensureDefaultEvidenceTableV2();
    assert.equal(table.lrTable['getter-verified'].lr, source.lrTable['getter-verified'].lr);
    assert.equal(JSON.stringify(table.lrTable), JSON.stringify(expected.lrTable));
    assert.equal(JSON.stringify(table.familyLogCaps), JSON.stringify(expected.familyLogCaps));
  });
}

test('the published build asks no host for the table', async () => {
  const { outputFiles: [published] } = await build({
    entryPoints: [entry], bundle: true, minify: true, write: false, platform: 'browser',
    format: 'iife', globalName: 'rankCore', logLevel: 'silent',
    define: { 'import.meta.url': '"https://hex.invalid/js/pinpoint/rank-core.js"' },
  });
  const requests = [];
  const context = vm.createContext({ TextEncoder, TextDecoder, URL,
    fetch: async (url) => { requests.push(String(url)); throw new TypeError('Failed to fetch'); } });
  vm.runInContext(`${published.text}\n;globalThis.rankCore = rankCore;`, context);
  assert.ok(await context.rankCore.ensureDefaultEvidenceTableV2());
  assert.deepEqual(requests, []);
});

test('a module that fetches a data file next to it also imports that file', () => {
  const root = new URL('../js/', import.meta.url);
  const missing = [];
  let seen = 0;
  for (const name of fs.readdirSync(root, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(new URL(name, root), 'utf8');
    for (const [, file] of text.matchAll(/new URL\(\s*['"](\.[^'"]+\.(?!m?js['"])[a-z0-9]+)['"]\s*,\s*import\.meta\.url/g)) {
      seen += 1;
      if (!text.includes(`import('${file}')`)) missing.push(`${name}: ${file}`);
    }
  }
  assert.ok(seen > 0, 'the scan must see the evidence table');
  assert.deepEqual(missing, [], 'the published app is bundled, so these files are missing there');
});
