// First 疑似C open: the slow JS-fallback decompile runs in the engine worker, so
// the loading state paints, its timer ticks and キャンセル works meanwhile.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const productBase = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
const adapter = fs.readFileSync(new URL('../../js/analysis/query/app-adapter.js', import.meta.url), 'utf8');

function renderPseudocodeTabSource() {
  const start = productBase.indexOf('const renderPseudocodeTab = async () => {');
  assert.ok(start > 0, 'renderPseudocodeTab exists');
  const end = productBase.indexOf('const renderFlow = (res) => {', start);
  assert.ok(end > start);
  return productBase.slice(start, end);
}

test('REG-LIGHTNINGCSS-STYLE: neither display path retries a declined lift on the main thread', () => {
  assert.match(renderPseudocodeTabSource(), /idaStyle:\s*!res\.value\.warnings\?\.includes\('wasm-style-skipped:work-budget'\)/);
  assert.match(productBase, /if \(cleanViewOn && !out\.warnings\?\.includes\('wasm-style-skipped:work-budget'\)\)/);
  assert.match(productBase, /Formatting exceeded its work budget\. Showing the original engine output\./);
});

test('the query adapter lets the JS fallback run off the main thread, with the view\'s AbortSignal', () => {
  const start = adapter.indexOf('async decompile(_snapshot, id, options = {}) {');
  const end = adapter.indexOf('async translationUnit(', start);
  const body = adapter.slice(start, end);
  // #10108: the worker can reconstruct the global symbol table only.
  // Both lookup priority and the local-import guard are required.
  assert.match(body, /symbolFor:\(a\)=>localProjection\?\.imports\.get\(a\) \?\? app\?\.symbols\?\.nameAt\?\.\(a\)\?\?null/,
    'local imports take precedence over global symbol lookup');
  const call = body.match(/await decompileOffThread\(result\.value\.model, \{[\s\S]*?\}, \{\s*signal:options\.signal \?\? null,([\s\S]*?)\}\);/);
  assert.ok(call, 'decompileOffThread receives the view cancellation signal');
  assert.match(call[1], /offThreadFallback:\s*localProjection\?\.imports\?\.size \? null : \{ symbols:app\?\.symbols \?\? null \},\s*$/,
    'local imports stay on the main thread and other calls retain the worker symbol table');
});

test('the pseudocode tab re-reads a snapshot that went stale during a long decompile', () => {
  const body = renderPseudocodeTabSource();
  assert.match(body, /for \(let attempt = 1; ; attempt\+\+\) \{\s*const snapshot = await app\.analysisQueries\.snapshot\(\{ signal: localSignal \}\);/);
  assert.match(body, /res = await app\.analysisQueries\.decompile\(snapshot, addr, \{ signal: localSignal, globalDataDisplay: true \}\);\s*break;/);
  assert.match(body, /AnalysisSnapshotStaleError[\s\S]*?if \(!stale \|\| attempt >= 3 \|\| localSignal\.aborted\) throw err;/,
    'bounded retry, only for a stale snapshot, never after Cancel');
});
