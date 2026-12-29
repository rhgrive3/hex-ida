/** The probe's rule for `--no-js-fallback`: an unknown key is an engine fallback. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { forbidEngineFallbacks, isEngineFallback, summarizeFallbacks } from './bainary-ux-probe/fallback-guard.mjs';

test('every reason that a bridge gives counts, places of the screen do not', () => {
  for (const key of ['strings:exports_missing', 'x:init_error', 'x:no_bulk_memory', 'a:engine_retired', 'callgraph:grow_failed',
    'MBA_JS_FALLBACK', 'EMU_WASM_EXCEPTION', 'investigation:state-keys', 'app-adapter:data-references-unavailable', 'new:reason', 'ir-core:catch_L1045', 'hexsig-wasm-runner:catch_L306', 'pinpoint-runtime:catch_L9', 'later-part:catch_L1'])
    assert.equal(isEngineFallback(key), true, key);
  for (const key of ['app:catch_L1770', 'ui:catch_L9', 'router:hash_rollback', 'product-base:calls-draw'])
    assert.equal(isEngineFallback(key), false, key);
  assert.deepEqual(summarizeFallbacks({ 'x:oom':2, 'app:catch_L1':1, 'decompile:wasm_status_4':3 }), { engine:{ 'x:oom':2 }, other:{ 'app:catch_L1':1 }, refusals:{ 'decompile:wasm_status_4':3 }, engineTotal:2, otherTotal:1 });
});

test('the served telemetry reports each event, and throws only in forbidden mode', async () => {
  for (const forbid of [false, true]) {
    const source = forbidEngineFallbacks(forbid)('js/core/wasm-telemetry.js', new URL('../../js/core/wasm-telemetry.js', import.meta.url).pathname);
    const served = await import('data:text/javascript;base64,' + Buffer.from(source.replace(/new BroadcastChannel\([^)]*\)/, 'null')).toString('base64') + '#' + forbid);
    served.recordFallback('app:catch_L12');
    served.recordFallback('decompile:wasm_status_4');
    if (forbid) assert.throws(() => served.recordFallback('strings:oom'), { code:'JS_FALLBACK_FORBIDDEN' });
    else served.recordFallback('strings:oom');
    assert.equal(served.getFallbackCounts()['app:catch_L12'], 1);
  }
});
