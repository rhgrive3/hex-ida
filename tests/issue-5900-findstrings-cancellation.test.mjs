import assert from 'node:assert/strict';
import test from 'node:test';
import { createApi } from '../js/script.js';

test('issue #5900: hex.findStrings respects cancellation signal and scan budget', async (t) => {
  await t.test('pre-aborted signal throws immediately without scanning', async () => {
    let accessed = 0;
    const strings = Array.from({ length: 1000 }, (_, i) => ({
      addr: BigInt(0x1000 + i * 16),
      get text() {
        accessed++;
        return `str_${i}`;
      },
    }));

    const fakeApp = { stringIndex: strings };
    const out = { log() {}, warn() {}, error() {} };
    const { api: hex } = createApi(fakeApp, out);

    const controller = new AbortController();
    controller.abort(new Error('custom-abort-reason'));

    await assert.rejects(
      async () => hex.findStrings('needle', 10, { signal: controller.signal }),
      (err) => err.message === 'custom-abort-reason',
    );
    assert.equal(accessed, 0, 'no strings should be accessed when signal is already aborted');
  });

  await t.test('aborted signal during scan terminates early', async () => {
    let accessed = 0;
    const controller = new AbortController();
    const strings = Array.from({ length: 10_000 }, (_, i) => ({
      addr: BigInt(0x1000 + i * 16),
      get text() {
        accessed++;
        if (accessed === 2000) {
          controller.abort(new Error('cancelled-mid-scan'));
        }
        return `nomatch_${i}`;
      },
    }));

    const fakeApp = { stringIndex: strings };
    const out = { log() {}, warn() {}, error() {} };
    const { api: hex } = createApi(fakeApp, out);

    await assert.rejects(
      async () => hex.findStrings('needle', 10, { signal: controller.signal }),
      (err) => err.message === 'cancelled-mid-scan',
    );
    assert.ok(accessed < 10_000, `expected scan to abort before 10,000 items, got ${accessed}`);
  });

  await t.test('context maxScanned caps scan work and surfaces partial completeness', async () => {
    let accessed = 0;
    const strings = Array.from({ length: 10_000 }, (_, i) => ({
      addr: BigInt(0x1000 + i * 16),
      get text() {
        accessed++;
        return `nomatch_${i}`;
      },
    }));

    const fakeApp = { stringIndex: strings };
    const out = { log() {}, warn() {}, error() {} };
    const { api: hex } = createApi(fakeApp, out);

    const results = await hex.findStrings('needle', 10, { maxScanned: 500 });
    assert.equal(results.length, 0);
    assert.equal(results.complete, false);
    assert.equal(results.completeness, 'partial');
    assert.equal(results.reason, 'scan-budget-exhausted');
    assert.equal(results.scanned, 500);
    assert.equal(accessed, 500);
  });

  await t.test('complete search without early abort surfaces complete status', async () => {
    const strings = [
      { addr: 0x1000n, text: 'hello world' },
      { addr: 0x1010n, text: 'needle in haystack' },
      { addr: 0x1020n, text: 'goodbye world' },
    ];

    const fakeApp = { stringIndex: strings };
    const out = { log() {}, warn() {}, error() {} };
    const { api: hex } = createApi(fakeApp, out);

    const results = await hex.findStrings('needle', 10);
    assert.equal(results.length, 1);
    assert.equal(results[0].addr, 0x1010n);
    assert.equal(results.complete, true);
    assert.equal(results.completeness, 'complete');
    assert.equal(results.reason, null);
  });

  await t.test('default search has a finite scan budget and reports unfinished work', async () => {
    let accessed = 0;
    const strings = Array.from({ length:50_000 }, () => ({ get text() { accessed++; return 'haystack'; } }));
    const { api:hex } = createApi({ stringIndex:strings }, () => {});
    const results = await hex.findStrings('needle');
    assert.ok(accessed > 0 && accessed <= 10_000);
    assert.equal(results.scanned, accessed);
    assert.equal(results.total, strings.length);
    assert.equal(results.complete, false);
    assert.equal(results.reason, 'scan-budget-exhausted');
  });

  await t.test('a timer can abort ordinary scan work before the next bounded chunk', async t => {
    let accessed = 0;
    const controller = new AbortController();
    const reason = new Error('timer-abort');
    const strings = Array.from({ length:50_000 }, () => ({ get text() { accessed++; return 'haystack'; } }));
    const { api:hex } = createApi({ stringIndex:strings }, () => {});
    const timer = setTimeout(() => controller.abort(reason), 0);
    t.after(() => clearTimeout(timer));
    await assert.rejects(async () => hex.findStrings('needle', { signal:controller.signal }), error => error === reason);
    assert.ok(accessed > 0 && accessed <= 256, `unbounded synchronous work: ${accessed}`);
  });
});

test('REG-STRINGS-QUERY: filter before transport, retaining legacy no-query access', async () => {
  const rows = [{text:'noise'}, {text:'GoldCoin'}, {text:'silvercoin'}];
  const {api} = createApi({stringIndex:rows}, () => {});
  assert.equal(api.strings(), rows);
  const result = await api.strings('coin', {limit:1});
  assert.deepEqual([...result], [rows[1]]);
  assert.equal(result.reason, 'result-limit');
  const partial = await api.strings('coin', {maxScanned:1});
  assert.equal(partial.length, 0);
  assert.equal(partial.reason, 'scan-budget-exhausted');
  await assert.rejects(async () => api.strings('coin', {signal:AbortSignal.abort()}), {name:'AbortError'});
});

test('REG-LATE-STRING: a cold or partial index is collected before filtering', async () => {
  const {createApi} = await import('../js/script.js');
  const rows = Array.from({length:10002}, (_,i) => ({text:i === 10001 ? 'coin' : 'other'}));
  const controller = new AbortController();
  const app = {async ensureStrings({signal,completeScan}) {
    assert.equal(signal,controller.signal);
    assert.equal(completeScan,true);
    return rows;
  }};
  const {api} = createApi(app,()=>{},{signal:controller.signal});
  for (const index of [null,Object.assign([], {complete:false})]) {
    app.stringIndex = index;
    const hits = await api.strings('coin');
    assert.equal(hits[0].text,'coin');
    assert.equal(hits.complete,true);
    assert.equal(hits.scanned,rows.length);
    const found = await api.findStrings('coin');
    assert.deepEqual([...found], [...hits]);
    assert.equal(found.scanned, rows.length);
  }
});

test('REG-STRING-HYDRATION-BUDGET (#10313): explicit budget cannot request complete index hydration', async () => {
  const { App } = await import('../js/app.js');
  const { SANDBOX_EXECUTION_CONTEXT } = await import('../js/sandbox.js');
  const host = { [SANDBOX_EXECUTION_CONTEXT]:true, signal:new AbortController().signal };
  for (const method of ['findStrings','strings']) {
    const start = Object.assign([{text:'needle'}], {complete:false, scannedBytes:10});
    let pages = 0;
    const app = {
      stringIndex:start, ensureStrings:App.prototype.ensureStrings,
      async continueStrings() {
        pages++;
        return this.stringIndex = Object.assign([...this.stringIndex,
          ...Array.from({length:8000}, () => ({text:'unused'}))],
          {complete:pages === 3, scannedBytes:10 + pages * 80000});
      },
    };
    const {api} = createApi(app, () => {});
    const result = await api[method]('needle', {maxScanned:1, limit:1}, host);
    assert.equal(result.length, 1);
    assert.equal(result[0].text, 'needle');
    assert.equal(result.scanned, 1);
    assert.equal(result.complete, false);
    assert.equal(pages, 0, 'a matched prefix already meets the entire query budget');
    const partial = await api[method]('unused', {maxScanned:500}, host);
    assert.equal(partial.length, 0);
    assert.equal(partial.scanned, 1);
    assert.equal(partial.complete, false);
    assert.equal(partial.reason, 'index-incomplete');
    assert.equal(pages, 0, 'an incomplete prefix cannot implicitly authorize a full hydration');
    const full = await api[method]('needle', 2, host);
    assert.equal(full.complete, true);
    assert.equal(full.scanned, 24001);
    assert.equal(pages, 3, 'unbounded calls may complete the source');
  }
});

test('REG-STRING-HYDRATION-BUDGET: cold explicitly budgeted requests collect a bounded initial batch', async () => {
  for (const method of ['findStrings','strings']) {
    let calls = 0;
    const {api} = createApi({
      async ensureStrings({completeScan}) {
        calls++;
        assert.notEqual(completeScan, true, 'explicit scan budget cannot authorize complete collection');
        return Object.assign([{text:'one'}, {text:'two'}], {complete:false});
      },
    }, () => {});
    const result = await api[method]('two', {maxScanned:1});
    assert.equal(calls, 1);
    assert.equal(result.length, 0);
    assert.equal(result.scanned, 1);
    assert.equal(result.complete, false);
    assert.equal(result.reason, 'scan-budget-exhausted');
  }
});
