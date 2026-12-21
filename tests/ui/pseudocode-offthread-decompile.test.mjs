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

test('the query adapter lets the JS fallback run off the main thread, with the view\'s AbortSignal', () => {
  const start = adapter.indexOf('async decompile(_snapshot, id, options = {}) {');
  const end = adapter.indexOf('async translationUnit(', start);
  const body = adapter.slice(start, end);
  assert.match(body, /symbolFor:\(a\)=>(?:localProjection\?\.imports\.get\(a\) \?\? )?app\?\.symbols\?\.nameAt\?\.\(a\)\?\?null/,
    'symbolFor stays the symbol table lookup the worker rebuilds');
  // The worker rebuilds symbolFor from the symbol table alone: when a local
  // projection adds import names in front of it, the call stays on the main
  // thread so both paths name callees the same way.
  if (/localProjection\?\.imports\.get\(a\)/.test(body)) {
    assert.match(body, /offThreadFallback:\s*localProjection\?\.imports\?\.size \? null :/,
      'local import names keep the decompile on the main thread');
  }
  assert.match(body, /decompileOffThread\([\s\S]*?\}, \{\s*signal:options\.signal \?\? null,[\s\S]*?offThreadFallback:\{ symbols:app\?\.symbols \?\? null \},\s*\}\)/,
    'decompileOffThread gets the signal and the symbol table behind symbolFor');
});

test('the pseudocode tab re-reads a snapshot that went stale during a long decompile', () => {
  const body = renderPseudocodeTabSource();
  assert.match(body, /for \(let attempt = 1; ; attempt\+\+\) \{\s*const snapshot = await app\.analysisQueries\.snapshot\(\{ signal: localSignal \}\);/);
  assert.match(body, /res = await app\.analysisQueries\.decompile\(snapshot, addr, \{ signal: localSignal \}\);\s*break;/);
  assert.match(body, /AnalysisSnapshotStaleError[\s\S]*?if \(!stale \|\| attempt >= 3 \|\| localSignal\.aborted\) throw err;/,
    'bounded retry, only for a stale snapshot, never after Cancel');
});
