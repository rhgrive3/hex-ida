// PR #9993 lane J3 replay for ledger rows 304 (B5) and 305 (B7):
// js/decompiler/ida-webs-wasm-bridge.js splitWebsWasm on the committed engine.
// B5 base 572e8e61e / B7 base c0c2d426c share blob 75853dba vs live.
//  H1 candidate names containing NUL cannot be encoded into the NUL-separated
//     list: fall back to JS (undefined) instead of splitting one name into two.
//  H2 non-iterable candidates fall back instead of throwing TypeError.
//  H3 taken-name list encoding is checked the same way (derived from candidates,
//     so a NUL candidate is caught first; covered statically).
// Fallback reason names differ between batches (B5 'embedded_nul', B7
// 'nul_candidate'/'nul_taken'); current main keeps the B5 name and adds the B7
// invalid_candidates guard.
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = 'c0c2d426c';
const PATH = 'js/decompiler/ida-webs-wasm-bridge.js';
const tel = await liveModule('js/core/wasm-telemetry.js');

const recs = () => [
  { indent: 1, code: 'uint64 x0 = 0;', kind: 'decl', blank: false, removed: false, cmt: '' },
  { indent: 1, code: 'x0 = f1();', kind: 'stmt', blank: false, removed: false, cmt: '' },
  { indent: 1, code: 'use(x0);', kind: 'stmt', blank: false, removed: false, cmt: '' },
];
function run(mod, candidates) {
  tel.resetAllTelemetry();
  let result;
  try { result = mod.splitWebsWasm(recs(), { candidates, bodyIndent: 1, nameTaken: () => false, _engine: 'wasm' }); }
  catch (e) { return { throws: e?.constructor?.name }; }
  const fb = Object.keys(tel.getFallbackCounts()).filter((k) => k.startsWith('ida_webs_full')).join(',');
  return { result: result === undefined ? 'undefined(js-fallback)' : result === null ? 'null' : 'object', fallback: fb || null, wasmCalls: tel.getWasmCallCounts()?.ida_webs_full ?? 0 };
}
function matrix(mod) {
  return {
    h1_nul_candidate: run(mod, new Set(['x0\0evil'])),
    h2_non_iterable_candidates: run(mod, 5),
    ctl_plain_candidates: run(mod, new Set(['x0'])),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(28), 'base', JSON.stringify(base[k]), 'head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
assert.deepEqual(head.h1_nul_candidate, { result: 'undefined(js-fallback)', fallback: 'ida_webs_full:embedded_nul', wasmCalls: 0 });
assert.equal(base.h1_nul_candidate.wasmCalls, 1, 'base sends the NUL-split list to WASM');
assert.deepEqual(head.h2_non_iterable_candidates, { result: 'undefined(js-fallback)', fallback: 'ida_webs_full:invalid_candidates', wasmCalls: 0 });
assert.equal(base.h2_non_iterable_candidates.throws, 'TypeError');
assert.deepEqual(base.ctl_plain_candidates, head.ctl_plain_candidates);
console.log('PR9993 J3 rows 304/305: NUL and non-iterable candidate guards reproduced on the committed engine');
