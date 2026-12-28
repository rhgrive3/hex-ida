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
  // #10212 adds verified Objective-C evidence without changing the model
  // chosen for ordinary functions or the worker's cancellation contract.
  assert.match(body, /const displayModel = objcDisplaySlots\?\.length \|\| objcMethod\s*\? \{\.\.\.result\.value\.model, objcDisplaySlots, objcMethod\} : result\.value\.model;/,
    'only the Objective-C display path augments the analyzed model');
  const call = body.match(/await decompileOffThread\(displayModel, \{[\s\S]*?\}, \{\s*signal:options\.signal \?\? null,([\s\S]*?)\}\);/);
  assert.ok(call, 'decompileOffThread receives the view cancellation signal');
  assert.match(call[1], /offThreadFallback:\s*localProjection\?\.imports\?\.size \? null : \{ symbols:app\?\.symbols \?\? null \},\s*$/,
    'local imports stay on the main thread and other calls retain the worker symbol table');
});

test('the pseudocode tab re-reads a snapshot that went stale during a long decompile', () => {
  const body = renderPseudocodeTabSource();
  assert.match(body, /for \(let attempt = 1; ; attempt\+\+\) \{\s*const snapshot = await app\.analysisQueries\.snapshot\(\{ signal: localSignal \}\);/);
  assert.match(body, /res = await app\.analysisQueries\.decompile\(snapshot, addr, \{ signal: localSignal, globalDataDisplay: true, simpleDecompiler: route\.query\?\.get\?\.\('simple'\) === '1' \}\);\s*break;/);
  assert.match(body, /AnalysisSnapshotStaleError[\s\S]*?if \(!stale \|\| attempt >= 3 \|\| localSignal\.aborted\) throw err;/,
    'bounded retry, only for a stale snapshot, never after Cancel');
});

test('REG-X86-DISPLAY: the workspace admits x86_64 only through the query path', async () => {
  const { requiresAssemblyView } = await import('../../js/ui/product-base.js');
  assert.equal(requiresAssemblyView('x86_64'), false);
  assert.equal(requiresAssemblyView('arm64'), false);
  assert.equal(requiresAssemblyView('x86'), true);
  assert.equal(requiresAssemblyView('riscv64'), true);
  assert.equal(requiresAssemblyView('unknown'), true);
  const body = renderPseudocodeTabSource();
  assert.match(body, /if \(requiresAssemblyView\(currentArch\)\)/);
  assert.match(body, /if \(currentArch === 'x86_64'\)\s*\{\s*return loadX86Assembly\(app\.analysisQueries, addr, localSignal\)/);
});

test('REG-X86-ASSEMBLY-PAGES: 6000 nops and a ret load with one snapshot and signal', async () => {
  const { loadX86Assembly } = await import('../../js/ui/product-base.js');
  const addr = 0x400000n;
  const rows = Array.from({ length:6001 }, (_, i) => ({
    address:addr + BigInt(i), size:1, mnemonic:i === 6000 ? 'ret' : 'nop',
  }));
  const snapshot = {};
  const { signal } = new AbortController();
  const offsets = [];
  let snapshots = 0;
  const result = await loadX86Assembly({
    async snapshot(options) {
      snapshots++;
      assert.equal(options.signal, signal);
      return snapshot;
    },
    async instructions(view, range, { offset = 0, limit }, options) {
      assert.equal(view, snapshot);
      assert.equal(options.signal, signal);
      assert.deepEqual(range, { functionId:addr });
      offsets.push(offset);
      const value = Object.freeze(rows.slice(offset, offset + limit));
      const next = offset + value.length < rows.length ? offset + value.length : null;
      return { completeness:'complete', value, page:{ offset, next, total:rows.length } };
    },
  }, addr, signal);
  assert.equal(result?.length, 6001);
  assert.deepEqual(result, rows);
  assert.deepEqual(offsets, [0, 5000]);
  assert.equal(snapshots, 1);
});

test('REG-X86-ASSEMBLY-PAGES: cancellation, stalled cursors and partial reads discard the listing', async () => {
  const { loadX86Assembly } = await import('../../js/ui/product-base.js');
  for (const fault of ['cancel', 'stalled', 'partial']) {
    const controller = new AbortController();
    let calls = 0;
    const result = await loadX86Assembly({
      async snapshot() { return {}; },
      async instructions() {
        assert.ok(++calls <= 2);
        if (calls === 1) {
          if (fault === 'cancel') controller.abort();
          return { completeness:'complete', value:[{}], page:{ offset:0, next:1, total:3 } };
        }
        return { completeness:fault === 'partial' ? 'partial' : 'complete',
          value:[{}, {}], page:{ offset:1, next:fault === 'stalled' ? 1 : null, total:3 } };
      },
    }, 0x400000n, controller.signal);
    assert.equal(result, null, fault);
    assert.equal(calls, fault === 'cancel' ? 1 : 2);
  }
});
