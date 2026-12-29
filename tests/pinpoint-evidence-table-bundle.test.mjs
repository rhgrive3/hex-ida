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
