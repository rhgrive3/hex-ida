import test from 'node:test';
import assert from 'node:assert/strict';
import { partialReasons, storedValueNote, supportingGapNotes } from '../js/ui/auto-report-view.js';
import { createProductSurfaceQueries } from '../js/analysis/query/product-surface.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';
import { loadCanonicalClaims, loadCanonicalStrings } from '../js/ui/product-hardened.js';
import { ScanGaps } from '../js/analysis/scan-gaps.js';
import { lang, setLang } from '../js/i18n.js';

const NOTES = ['state-keys-partial'];
function inEach(check) {
  const previous = lang();
  try { for (const language of ['ja', 'en']) { setLang(language); check(language === 'ja'); } } finally { setLang(previous); }
}

test('REG-PARTIAL-REASON: the stored-value note states each amount that was left out', () => {
  inEach(ja => {
    const plain = storedValueNote(NOTES);
    assert.equal(storedValueNote(NOTES, { largeFunctions:0, partialFunctions:0, codeBytes:0, rows:0, questions:0 }), plain);
    const full = storedValueNote(NOTES, { largeFunctions:4, partialFunctions:1068, codeBytes:6405060, rows:971, questions:2 });
    assert.ok(full.startsWith(plain));
    for (const amount of ['4', '1,068', '6.1 MB', '971', '2']) assert.ok(full.includes(amount), `${amount}: ${full}`);
    assert.equal(/[ぁ-ん]/.test(full), ja);
    assert.match(storedValueNote(NOTES, { codeBytes:4 }), ja ? /0\.1 MB未満/ : /less than 0\.1 MB/);
    // Gaps alone cannot turn a finished scan into a partial one, or hide a failed one.
    assert.equal(storedValueNote([], { rows:9 }), '');
    assert.equal(storedValueNote(['state-keys-failed'], { rows:9 }), storedValueNote(['state-keys-failed']));
    // A failed step does not hide the amounts another one skipped.
    for (const failure of ['pinpoint-failed', 'threshold-shape-failed']) {
      const both = storedValueNote([failure, ...NOTES], { rows:971 });
      assert.ok(both.startsWith(storedValueNote([failure])) && both.endsWith(storedValueNote(NOTES, { rows:971 })), both);
    }
  });
});

test('REG-PARTIAL-REASON: limits of the supporting scans are named even when the main analysis is complete', () => {
  inEach(ja => {
    const lines = supportingGapNotes({ numericCodeBytes:6405060, swiftWitnessTables:1335 });
    assert.equal(lines.length, 2);
    assert.match(lines[0], /6\.1 MB/); assert.match(lines[1], /1,335/);
    for (const line of lines) assert.equal(/[ぁ-ん]/.test(line), ja);
    const [long] = supportingGapNotes({ longTexts:1 });
    assert.match(long, /65,535/); assert.equal(/[ぁ-ん]/.test(long), ja);
    assert.deepEqual(supportingGapNotes(undefined), []);
    assert.deepEqual(supportingGapNotes({ numericCodeBytes:0 }), []);
  });
});

test('REG-PARTIAL-REASON: each unfinished part of the main analysis is worded', () => {
  inEach(ja => {
    const lines = partialReasons({ lanes:[{ lane:'program', reasons:['function-discovery-incomplete'] }, { lane:'metadata', reasons:['swift-metadata-incomplete'] },
      { lane:'unknown', reasons:['x-new-reason'] }], truncated:true, statsCapped:true });
    assert.equal(lines.length, 4, 'the call totals belong to the lane that is already named');
    assert.match(lines[0], ja ? /呼び出し・参照の解析/ : /Call and reference/);
    assert.match(lines[1], ja ? /型・クラス情報/ : /Type and class/);
    for (const line of lines) {
      assert.equal(/[ぁ-ん]/.test(line), ja, line);
      assert.doesNotMatch(line, /[a-z]+-[a-z]+-/, 'no internal code');
    }
    assert.equal(partialReasons({ lanes:[], statsCapped:true }).length, 1);
    assert.deepEqual(partialReasons(undefined), []);
    assert.deepEqual(partialReasons({ lanes:[] }), []);
  });
});

test('REG-PARTIAL-REASON: the Results page receives the reasons and the amounts', async () => {
  const snapshot = createAnalysisSnapshot({ binaryId:'a' });
  const load = report => loadCanonicalClaims(createProductSurfaceQueries({
    autoReport:{ report }, analysisQueries:{ snapshot:async () => snapshot },
  }), snapshot);
  const lanes = [{ lane:'metadata', reasons:['swift-metadata-incomplete'] }];
  const partial = await load({ goals:[], completeness:{ complete:false, reasons:['swift-metadata-incomplete'], lanes } });
  assert.equal(partial.completeness, 'partial');
  assert.deepEqual(partial.coverage, { lanes, truncated:false, statsCapped:false });
  const coverageGaps = { swiftWitnessTables:514 };
  const complete = await load({ goals:[], completeness:{ complete:true, reasons:[], lanes:[] }, coverageGaps });
  assert.equal(complete.completeness, 'complete');
  assert.deepEqual(complete.coverageGaps, coverageGaps);
  assert.equal(complete.coverage, undefined);
});

test('REG-PARTIAL-REASON: gaps of two scans are joined without counting a function twice', () => {
  const one = new ScanGaps(), two = new ScanGaps();
  one.large.add(1n).add(2n); two.large.add(2n).add(3n);
  one.partial = 40; two.partial = 12; one.rows = 5; two.rows = 6; one.bytes = two.bytes = 100;
  const both = new ScanGaps().add(one).add(two).add(null);
  assert.deepEqual([both.large.size, both.partial, both.rows, both.bytes], [3, 40, 11, 100]);
});

const reportStatus = {
  hasReport:true, unexamined:3, notes:NOTES, coverageGaps:{ storedValues:{ rows:7 } },
  coverage:{ lanes:[{ lane:'program', reasons:['function-discovery-incomplete'] }] },
};
test('REG-REPORT-PAGES: page limits, cancellation and sparse final pages retain report facts', async () => {
  for (const stop of ['cap', 'cancel', 'missing', 'bad-next', 'end']) {
    const controller = new AbortController();
    const result = await loadCanonicalClaims({ async claims(_snapshot, _filter, { offset, limit }) {
      if (offset && stop === 'cancel') controller.abort();
      const next = !offset || stop === 'cap' ? offset + limit : stop === 'bad-next' ? offset : null;
      return { value:Array(limit).fill({}), completeness:offset ? 'complete' : 'partial',
        status:offset ? { coverage:null } : reportStatus, page:offset && stop === 'missing' ? {} : { next } };
    } }, {}, null, { signal:controller.signal });
    assert.equal(result.completeness, 'partial', stop);
    assert.equal(result.value.length, stop === 'cap' ? 5000 : ['missing', 'bad-next'].includes(stop) ? 500 : 1000, stop);
    assert.deepEqual(result.status, reportStatus);
    for (const [key, expected] of Object.entries(reportStatus)) assert.deepEqual(result[key], expected, stop + ' ' + key);
  }
});

// #10269 + #10270: sparse continuation metadata must not hide the warning
// that these rows were collected before the most recent edit.
test('REG-REPORT-PAGES: every page requests pre-edit results and keeps their notice', async () => {
  for (const next of [null, 1]) {
    const result = await loadCanonicalClaims({ async claims(_snapshot, filter, { offset }) {
      assert.equal(filter.beforeEdit, true);
      return { value:[{ offset }], completeness:'partial',
        status:offset ? {} : { beforeEdit:true, hasReport:false },
        page:{ offset, total:2, next:offset ? next : 1 } };
    } }, {});
    assert.equal(result.completeness, 'partial');
    assert.equal(result.beforeEdit, true);
    assert.equal(result.hasReport, false);
    assert.deepEqual(result.value, next === null ? [{ offset:0 }, { offset:1 }] : [{ offset:0 }]);
  }
});

test('REG-REPORT-PAGES: corrupt claim data cannot establish zero findings or a complete list', async () => {
  for (const value of [null, [], [{}]]) {
    const result = await loadCanonicalClaims({ async claims() {
      return { value, completeness:'complete', status:{ hasReport:true },
        page:{ offset:0, limit:500, returned:value?.length ?? 0, total:2, next:null } };
    } }, {});
    assert.equal(result.completeness, 'partial');
    assert.equal(result.hasReport, true);
  }
});

test('REG-STRING-PAGES: incomplete page two retains validated metadata and the reason for partial coverage', async () => {
  for (const stop of ['missing', 'bad-data', 'bad-count', 'bad-next', 'early-end', 'cancel', 'end']) {
    const controller = new AbortController();
    const first = { offset:0, limit:200, returned:1, total:null, next:1 };
    const second = { offset:1, limit:200, returned:1, total:2, next:null };
    const status = { reason:'backend-partial', scannedRegions:1, totalRegions:3, unscannedRegions:['b','c'] };
    const result = await loadCanonicalStrings({ async strings(_snapshot, _filter, { offset }) {
      if (!offset) return { value:[{}], completeness:'partial', page:first, status };
      if (stop === 'cancel') controller.abort();
      const page = { ...second };
      if (stop === 'bad-next') page.next = 1;
      if (stop === 'bad-count') page.returned = 2;
      if (stop === 'early-end') page.total = 4;
      return { value:stop === 'bad-data' ? null : [{}], completeness:'complete',
        status:{ reason:null, matchedCount:2 }, page:stop === 'missing' ? null : page };
    } }, {}, {}, { signal:controller.signal });
    assert.equal(result.completeness, 'partial', stop);
    assert.deepEqual(result.page, ['end', 'cancel'].includes(stop) ? second : first, stop);
    const valid = ['end', 'cancel'].includes(stop);
    assert.deepEqual(result.status, valid ? { ...status, matchedCount:2 } : status, stop);
    assert.equal(result.value.length, valid ? 2 : 1, stop);
  }
});

test('REG-STRING-PAGES: stopping an advancing scan retains its page, finishing clears its old gap', async () => {
  const cursor = { regionIndex:0, byteOffset:0 };
  const page = { offset:0, limit:200, returned:1, total:null, next:null };
  for (const stop of [true, false]) {
    const controller = new AbortController();
    let calls = 0;
    const result = await loadCanonicalStrings({ async strings() {
      if (++calls === 1) return { value:[{}], completeness:'partial', page,
        status:{ reason:'budget', cursor:{ regionIndex:1 }, canContinue:true } };
      return { value:[{}], completeness:'complete', page:{ ...page, total:1 }, status:{ reason:null, canContinue:false } };
    } }, {}, {}, { signal:controller.signal, continueScan:true }, cursor, () => { if (stop) controller.abort(); });
    assert.equal(result.completeness, stop ? 'partial' : 'complete');
    assert.deepEqual(result.page, stop ? page : { ...page, total:1 });
    assert.equal(result.status.reason, stop ? 'budget' : null);
    assert.equal(calls, stop ? 1 : 2);
  }
});

test('REG-CLAIM-PREFIX: inconsistent totals and AbortError preserve only verified rows, stale snapshots propagate', async () => {
  for (const mode of ['total', 'abort', 'stale']) {
    const load = () => loadCanonicalClaims({ async claims(_s, _q, {offset}) {
      if (!offset) return {value:[{claimId:'one'}], completeness:'complete', status:reportStatus,
        page:{ offset:0, returned:1, next:1, total:3 }};
      if (mode !== 'total') throw Object.assign(new Error(mode), {name:mode === 'stale' ? 'AnalysisSnapshotStaleError' : 'AbortError'});
      return {value:[{claimId:'two'}], completeness:'complete', status:{hasReport:false},
        page:{ offset:1, returned:1, next:null, total:2 }};
    } }, {});
    if (mode === 'stale') { await assert.rejects(load, {name:'AnalysisSnapshotStaleError'}); continue; }
    const result = await load();
    assert.equal(result.completeness, 'partial');
    assert.deepEqual(result.value, [{claimId:'one'}]);
    assert.deepEqual(result.status, reportStatus);
  }
});

test('REG-STRING-PREFIX: reject bad offsets, missing refreshes and thrown cancellation atomically', async () => {
  for (const mode of ['offset', 'undefined', 'null', 'abort', 'total', 'row', 'count']) {
    const refresh = ['undefined','null'].includes(mode);
    const status = {matchedCount:2, reason:'budget', canContinue:true, cursor:{regionIndex:1, byteOffset:0}};
    const page = {offset:0, limit:200, returned:1, next:refresh ? null : 1, total:refresh ? null : 2};
    let calls = 0;
    const result = await loadCanonicalStrings({async strings() {
      if (++calls === 1) return {value:[{text:'first'}], completeness:'partial', status, page};
      if (mode === 'undefined') return undefined;
      if (mode === 'null') return null;
      if (mode === 'abort') throw Object.assign(new Error('cancelled'), {name:'AbortError'});
      return {value:[mode === 'row' ? null : {text:'bad'}], completeness:'partial', status:{matchedCount:mode === 'count' || mode === 'offset' ? 42 : 2},
        page:{...page, offset:mode === 'offset' ? 0 : 1, next:null, total:mode === 'total' ? 3 : 2}};
    }}, {}, {}, {continueScan:refresh}, {regionIndex:0, byteOffset:0});
    assert.equal(calls, 2, mode);
    assert.deepEqual(result.value, [{text:'first'}], mode);
    assert.deepEqual(result.status, status, mode);
    assert.deepEqual(result.page, page, mode);
    assert.equal(result.completeness, 'partial', mode);
  }
});

test('REG-STRING-PREFIX: absent or malformed cursors cannot schedule another search', async () => {
  for (const status of [undefined, {canContinue:true}, {canContinue:true,cursor:{regionIndex:-1}}]) {
    const result = await loadCanonicalStrings({async strings() {
      return {value:[], completeness:'partial', status, page:{offset:0,limit:200,returned:0,next:null,total:null}};
    }}, {});
    assert.equal(result.status?.canContinue, false);
  }
});

test('REG-PAGE-IDENTITY: reject wrong initial rows but keep standalone legacy observations', async () => {
  for (const kind of ['claims','strings']) {
    const limit = kind === 'claims' ? 500 : 200;
    const row = {text:'observation'};
    const load = page => {
      const api = { [kind]:async () => ({value:[row], completeness:'complete', page}) };
      return kind === 'claims' ? loadCanonicalClaims(api,{}) : loadCanonicalStrings(api,{});
    };
    for (const patch of [{offset:99,total:100}, {limit:limit-1}, {returned:3}, {total:0}, {total:2}]) {
      const result = await load({offset:0, returned:1, limit, total:1, next:null, ...patch});
      assert.deepEqual(result.value, [], kind + JSON.stringify(patch));
      assert.equal(result.completeness, 'partial');
    }
    for (const page of [undefined,{}, {offset:0,returned:1,limit,total:2,next:7}]) {
      const result = await load(page);
      assert.deepEqual(result.value, [row]);
      assert.equal(result.completeness, 'partial');
    }
  }
});

test('REG-CURSOR-ORDER: neither byte offset nor accepted count may regress while draining a region', async () => {
  for (const [byteOffset,acceptedInRegion] of [[2,0],[0,2]]) {
    let calls = 0;
    const start = {regionIndex:0,byteOffset:0,acceptedInRegion:0};
    const first = {regionIndex:0,byteOffset:1,acceptedInRegion:1};
    const result = await loadCanonicalStrings({ async strings() {
      calls++;
      const cursor = calls % 2 ? first : {regionIndex:0,byteOffset,acceptedInRegion};
      return {value:[{text:'row-' + calls}], completeness:'partial',
        page:{offset:0,limit:200,returned:1,total:null,next:null},
        status:{matchedCount:calls, canContinue:calls < 5, cursor}};
    } }, {}, {}, {continueScan:true}, start);
    assert.equal(calls, 2);
    assert.deepEqual(result.value, [{text:'row-1'}]);
    assert.deepEqual(result.status.cursor, first);
    assert.equal(result.status.matchedCount, 1);
  }
});

test('REG-STANDALONE-STATUS: standalone coverage survives independently of scan continuation', async () => {
  const coverage = {scannedRegions:2, totalRegions:5, reason:'budget-exhausted'};
  for (const cursor of [undefined, {regionIndex:-1}, {regionIndex:2}]) {
    const status = {...coverage, canContinue:true, cursor};
    const result = await loadCanonicalStrings({strings:async () => ({value:[{text:'row'}], completeness:'partial', status})}, {});
    assert.deepEqual(result.value, [{text:'row'}]);
    assert.equal(result.page, null);
    assert.equal(result.completeness, 'partial');
    assert.equal(result.status.canContinue, cursor?.regionIndex === 2);
    for (const key of Object.keys(coverage)) assert.equal(result.status[key], coverage[key]);
    if (result.status.canContinue) assert.deepEqual(result.status.cursor, cursor);
  }
});

test('REG-CURSOR-STALLED: only terminal or reset batches may replace rows at the same cursor', async () => {
  for (const mode of ['stalled','missing','terminal','reset']) {
    let calls = 0;
    const result = await loadCanonicalStrings({async strings() {
      const terminal = ++calls > 1 && mode === 'terminal';
      return {value:[{text:'row-' + calls}], completeness:terminal ? 'complete' : 'partial',
        page:{offset:0,limit:200,returned:1,total:null,next:null}, status:{
          canContinue:!terminal, epochReset:calls > 1 && mode === 'reset',
          cursor:calls > 1 && mode === 'missing' ? undefined : {regionIndex:0,byteOffset:1,acceptedInRegion:1}, reason:'batch-' + calls}};
    }}, {}, {}, {continueScan:true}, {regionIndex:0});
    assert.equal(calls, 2);
    const expected = mode === 'stalled' || mode === 'missing' ? 1 : 2;
    assert.deepEqual(result.value, [{text:'row-' + expected}]);
    assert.equal(result.status.reason, 'batch-' + expected);
    assert.equal(result.completeness, mode === 'terminal' ? 'complete' : 'partial');
  }
});

test('REG-CONTINUE-PREFIX: first Continue keeps verified rows until progress, reset or completion', async () => {
  const cursor = {regionIndex:0,byteOffset:1,acceptedInRegion:1};
  const page = {offset:0,limit:200,returned:1,total:null,next:null};
  const prior = {value:[{text:'verified'}],page,completeness:'partial',status:{cursor,canContinue:true,reason:'budget'}};
  for (const mode of ['same','missing','backwards','invalid','reset','terminal','forward']) {
    let calls = 0;
    const result = await loadCanonicalStrings({async strings() {
      const terminal = mode === 'terminal' || ++calls > 1;
      const next = mode === 'missing' ? undefined : {...cursor,byteOffset:mode === 'forward' ? 2 : mode === 'backwards' ? 0 : 1};
      return {value:[{text:'replacement'}],page:mode === 'invalid' ? {...page,offset:3} : page,
        completeness:terminal ? 'complete' : 'partial',status:{cursor:next,canContinue:!terminal,epochReset:mode === 'reset'}};
    }}, {}, {}, {continueScan:true}, cursor, null, prior);
    if (['same','missing','backwards','invalid'].includes(mode)) assert.equal(result,prior,mode);
    else assert.deepEqual(result.value,[{text:'replacement'}],mode);
  }
});

test('REG-RESET-NOTICE: a second page cannot erase the one-shot cursor reset', async () => {
  const result = await loadCanonicalStrings({async strings(_s,_q,{offset}) {
    return {value:[{text:'row-'+offset}],completeness:'complete',status:{epochReset:offset === 0},
      page:{offset,limit:200,returned:1,total:2,next:offset ? null : 1}};
  }}, {}, {}, {continueScan:true}, {regionIndex:2});
  assert.equal(result.value.length,2);
  assert.equal(result.status.epochReset,true);
});
