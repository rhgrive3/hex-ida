/* Self-test for bainary-ux-probe harness (Lane L0). */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { AnalysisQueryAPI } from '../../js/analysis/query/api.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
import { runFunctionsSearch } from './bainary-ux-probe/scenarios-io.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALL_SCENARIOS,
  parseArgs,
  resolveChromiumExecutable,
  runProbe,
} from './bainary-ux-probe.mjs';
import { createPrng, pickOne, sampleWithoutReplacement } from './bainary-ux-probe/prng.mjs';
import { renderProbeSummaryMarkdown } from './bainary-ux-probe/summary.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const FIXTURE = path.join(ROOT, 'tests/fixtures/cxx-dwarf-holdout/holdout.stripped.elf');

// 1. PRNG determinism
{
  const r1 = createPrng(42);
  const r2 = createPrng(42);
  assert.deepEqual([r1(), r1(), r1()], [r2(), r2(), r2()], 'seeded PRNG must be deterministic');
  const sampled = sampleWithoutReplacement(['a', 'b', 'c', 'd', 'e'], 3, createPrng(7));
  assert.equal(sampled.length, 3);
  assert.equal(new Set(sampled).size, 3, 'sampleWithoutReplacement must not duplicate');
  assert.equal(pickOne([], createPrng(1)), null);
}

// 2. CLI argument parsing
{
  const opts = parseArgs([
    '--binary=/tmp/test.bin',
    '--scenario=load-io,counts',
    '--out=/tmp/out',
    '--seed=99',
    '--duration-ms=3000',
    '--timeout-ms=45000',
  ]);
  assert.equal(opts.binary, '/tmp/test.bin');
  assert.equal(opts.scenario, 'load-io,counts');
  assert.equal(opts.out, '/tmp/out');
  assert.equal(opts.seed, 99);
  assert.equal(opts.durationMs, 3000);
  assert.equal(opts.timeoutMs, 45000);
}

// 3. Summary markdown renders both OK and error scenarios
{
  const md = renderProbeSummaryMarkdown({
    meta: {
      timestamp: '2026-12-02T00:00:00.000Z',
      gitSha: 'deadbeef',
      binary: '/tmp/sample',
      binarySizeBytes: 2048,
      seed: 1,
      durationMs: 1000,
    },
    scenarios: {
      'load-io': {
        abortListenerAdds: 5,
        abortListenerPeak: 2,
        abortListenerTopStacks: [{ frame: 'app.js:10', count: 5 }],
        workerOps: { readAt: 3 },
        readAtCalls: 3,
        heapPeakBytes: 1024 * 1024,
        objcReadyMs: null,
      },
      'strings-scan': { error: 'synthetic failure' },
    },
  });
  assert.match(md, /load-io/);
  assert.match(md, /ERROR/);
  assert.match(md, /synthetic failure/);
}

// REG-PROBE-FUNCTION-STATE: the previous rows survive until the next
// render. A missing render, an error and "0 results · Indexing…" must
// never be reported as a successful, complete zero.
{
  const browser = await chromium.launch({ executablePath:resolveChromiumExecutable(), args:['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    // REG-PROBE-PAGED-HITS (#10296): use the actual adapter, which withholds
    // total until the last page, rather than an impossible first-page total.
    const symbols = { funcs:Array.from({ length:1500 }, (_, i) => BigInt(i + 1)),
      functionStartsComplete:true, nameAt:() => '-[Sample late]' };
    const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter({ symbols, backend:{ binaryId:'fixture' } }));
    const pinned = await api.snapshot();
    await page.exposeFunction('functionPage', async (query, page) => {
      const res = await api.functions(pinned, query, page);
      return { page:res.page, value:res.value.map(() => ({})), status:res.status };
    });
    await page.route('**/*', route => route.fulfill({ contentType:'text/html; charset=utf-8', body:`
      <input id="file-input" type="file"><div hidden id="loading"></div>
      <div class="ui-explorer-controls"><input class="ui-search-field"></div>
      <div class="ui-explorer-content">
        <p class="ui-index-range">1–1 of 1 results</p><div class="ui-list-row">old</div>
      </div>
      <script>
        window.__app = { store:{ get:() => ({ format:'elf' }) },
          symbols:{ functionCount:1, funcs:[1n], nameAt:() => '-[Sample late]' } };
        window.__hexUi = { router:{ navigate() {} } };
        const host = document.querySelector('.ui-explorer-content');
        const mode = new URLSearchParams(location.search).get('mode');
        let generation = 0;
        window.__app.analysisQueries = {
          snapshot:async () => ++generation,
          functions:async (snapshot, query, page) => {
            if (mode === 'lookup-error') throw new Error('lookup failed');
            if (query.text !== 'late') throw new Error('wrong query');
            if (mode === 'bad-next') return { value:[{}], page:{ next:0, total:null } };
            if (mode === 'retry') {
              if (snapshot === 1 && !page.offset) return { value:[{}], page:{ next:1, total:null } };
              if (snapshot === 1) throw Object.assign(new Error('stale'), { code:'ANALYSIS_SNAPSHOT_STALE' });
              if (page.offset) throw new Error('stale offset reused');
              return { value:[{}, {}], page:{ total:null, next:null }, status:{ reason:'function-scan-budget' } };
            }
            if (snapshot !== 1) throw new Error('snapshot changed between pages');
            return window.functionPage(query, page);
          },
        };
        document.querySelector('.ui-search-field').oninput = event => {
          const q = event.target.value;
          if (!q || mode === 'stale') return;
          host.innerHTML = '<div class="ui-loading-state"></div>';
          requestAnimationFrame(() => {
            if (mode === 'error') host.innerHTML = '<div class="ui-error-state">fixture failed</div>';
            else if (mode === 'partial') host.innerHTML = '<p class="ui-index-range">0 件</p>'
              + '<div class="ui-status-notice"></div><div class="ui-empty-state"></div>';
            else if (mode === 'ja') host.innerHTML = '<p class="ui-index-range" data-count-state="索引作成中…">0 件 · 索引作成中…</p>'
              + '<div class="ui-empty-state"></div>';
            else if (q === 'late' && mode !== 'empty') host.innerHTML = '<p class="ui-index-range">1–200 of 1,234 results</p>'
              + '<div class="ui-virtual-list"><div class="ui-list-row">late</div></div>';
            else host.innerHTML = (mode === 'indexing'
              ? '<p class="ui-index-range" data-count-state="Indexing…">0 results · Indexing…</p>'
              : '<p class="ui-index-range">0 件 · ライブラリ 3 件を除く</p>')
              + '<div class="ui-empty-state">Function names may not be recovered yet.</div>';
          });
        };
      </script>` }));
    const search = mode => runFunctionsSearch({
      page, baseUrl:'http://hex.test/index.html?mode=' + mode, binaryPath:FIXTURE,
      seed:123, durationMs:100, timeoutMs:mode === 'stale' ? 1000 : 5000,
    });
    await assert.rejects(search('stale'), /waitForFunction.*Timeout 1000ms/);
    await assert.rejects(search('error'), /fixture failed/);
    await assert.rejects(search('lookup-error'), /lookup failed/);

    const { earlySearch, lateSearch } = await search('indexing');
    assert.deepEqual([earlySearch.uiState, earlySearch.hits, earlySearch.total, earlySearch.complete],
      ['analyzing', 0, null, false]);
    assert.deepEqual([lateSearch.uiState, lateSearch.hits, lateSearch.domHits, lateSearch.total, lateSearch.complete],
      ['results', 1500, 1, 1234, true]);
    assert.equal(lateSearch.hitsComplete, true);
    await assert.rejects(search('bad-next'), /Invalid function query continuation/);
    const retry = await search('retry');
    assert.equal(retry.lateSearch.hits, 2);
    assert.equal(retry.lateSearch.hitsComplete, false);
    assert.equal(retry.lateSearch.hitsReason, 'function-scan-budget');
    const summary = renderProbeSummaryMarkdown({ scenarios:{ 'functions-search':retry } });
    assert.match(summary, /late=\(at least 2 hits/);
    symbols.functionStartsComplete = false;
    const incomplete = await search('indexing');
    assert.equal(incomplete.lateSearch.hits, 1500);
    assert.equal(incomplete.lateSearch.hitsComplete, false);
    assert.equal((await search('ja')).earlySearch.uiState, 'analyzing');
    const { earlySearch:partial } = await search('partial');
    assert.deepEqual([partial.uiState, partial.total, partial.complete], ['partial', null, false]);
    const { earlySearch:empty, lateSearch:lateEmpty } = await search('empty');
    assert.deepEqual([lateEmpty.hits, lateEmpty.domHits], [0, 0]);
    assert.deepEqual([empty.uiState, empty.hits, empty.total, empty.complete], ['zero-hits', 0, 0, true]);
  } finally { await browser.close(); }
}

// 4. End-to-end probe on small fixture across all 9 scenarios
assert.ok(fs.existsSync(FIXTURE), `Fixture missing: ${FIXTURE}`);
const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bainary-probe-selftest-'));
try {
  const report = await runProbe({
    binary: FIXTURE,
    scenario: ALL_SCENARIOS.join(','),
    out: tmpOut,
    seed: 123,
    durationMs: 1500,
    timeoutMs: 60000,
  });

  const probeJsonPath = path.join(tmpOut, 'probe.json');
  const summaryMdPath = path.join(tmpOut, 'probe-summary.md');
  assert.ok(fs.existsSync(probeJsonPath), 'probe.json must be written');
  assert.ok(fs.existsSync(summaryMdPath), 'probe-summary.md must be written');

  const parsed = JSON.parse(fs.readFileSync(probeJsonPath, 'utf8'));
  for (const name of ALL_SCENARIOS) {
    assert.ok(parsed.scenarios[name], `Scenario ${name} must be present in probe.json`);
    assert.equal(parsed.scenarios[name].error, undefined, `Scenario ${name} failed: ${parsed.scenarios[name]?.error}`);
  }

  // Verify exact key contracts
  const loadIo = report.scenarios['load-io'];
  for (const k of ['abortListenerAdds', 'abortListenerPeak', 'abortListenerTopStacks', 'workerOps', 'readAtCalls', 'heapPeakBytes', 'objcReadyMs']) {
    assert.ok(k in loadIo, `load-io missing key ${k}`);
  }

  const fnSearch = report.scenarios['functions-search'];
  assert.ok('earlySearch' in fnSearch && 'lateSearch' in fnSearch);
  for (const k of ['query', 'hits', 'ms', 'uiState']) assert.ok(k in fnSearch.earlySearch);
  for (const k of ['query', 'hits', 'ms']) assert.ok(k in fnSearch.lateSearch);
  assert.equal(typeof fnSearch.lateSearch.hitsComplete, 'boolean');
  assert.equal(fnSearch.earlySearch.hits, fnSearch.earlySearch.domHits);
  for (const result of [fnSearch.earlySearch, fnSearch.lateSearch]) {
    assert.equal(result.hitQueryError, undefined);
    assert.ok(result.query && result.rangeText);
    assert.ok(Number.isSafeInteger(result.hits) && result.hits >= 0);
    assert.ok(Number.isSafeInteger(result.domHits) && result.domHits >= 0);
    assert.ok(Number.isFinite(result.ms) && result.ms >= 0);
    assert.equal(typeof result.complete, 'boolean');
    if (result.complete) assert.ok(Number.isSafeInteger(result.total) && result.total >= result.domHits);
    else assert.equal(result.total, null);
    if (result.domHits) assert.equal(result.uiState, 'results');
    else if (result.complete) assert.equal(result.uiState, 'zero-hits');
    else assert.ok(['analyzing', 'partial'].includes(result.uiState));
  }

  const strScan = report.scenarios['strings-scan'];
  for (const k of ['rounds', 'finalCount', 'finalScanned', 'finalTotal', 'continueButtonEffective', 'heapPeakBytes']) {
    assert.ok(k in strScan, `strings-scan missing key ${k}`);
  }

  const xrefs = report.scenarios['xrefs-stress'];
  for (const k of ['trials', 'staleErrors', 'emptyResults', 'nonEmptyResults', 'medianMs']) {
    assert.ok(k in xrefs, `xrefs-stress missing key ${k}`);
  }

  const omni = report.scenarios['omnibox-matrix'];
  for (const k of ['cases', 'inconsistentCount', 'zeroHitJapaneseCount']) {
    assert.ok(k in omni, `omnibox-matrix missing key ${k}`);
  }
  assert.equal(omni.cases.length, 6);

  const pin = report.scenarios.pinpoint;
  assert.ok(Array.isArray(pin.goals) && pin.goals.length > 0);
  assert.ok('duplicateCategoryLabels' in pin);

  const ev = report.scenarios.evidence;
  for (const k of ['opened', 'evidenceRows', 'pinpointReasonRows', 'overview', 'contradictory']) {
    assert.ok(k in ev, `evidence missing key ${k}`);
  }

  const cnt = report.scenarios.counts;
  for (const k of ['observations', 'conflicts', 'unlabeledAmbiguous']) {
    assert.ok(k in cnt, `counts missing key ${k}`);
  }

  const dec = report.scenarios['decompile-sample'];
  for (const k of ['sampled', 'fallbackCount', 'fallbackByReason', 'objcClassMethodFallbackCount', 'preludeVisibleByDefault']) {
    assert.ok(k in dec, `decompile-sample missing key ${k}`);
  }

  console.log('bainary-ux-probe selftest PASS');
} finally {
  fs.rmSync(tmpOut, { recursive: true, force: true });
}
