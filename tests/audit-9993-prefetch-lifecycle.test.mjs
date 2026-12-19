// #9993 B192: UI prefetch ownership. Empty synthetic pages only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { CHUNK_ROWS } from '../js/backend.js';
import { analyzeFunction } from '../js/analyze.js';

function fixture(makePage = () => Promise.resolve({})) {
  const requested = [], cancelled = [], progress = [];
  const controller = new AbortController();
  const backend = {
    fetchChunk(id, page, detailed, { signal }) {
      assert.equal(signal, controller.signal);
      assert.equal(id, 'pages');
      assert.equal(detailed, true);
      requested.push(page);
      const p = makePage(page);
      if (!Object.hasOwn(p, 'cancel')) p.cancel = () => cancelled.push(page);
      return p;
    },
  };
  const run = (onProgress = fraction => progress.push(fraction)) =>
    analyzeFunction(backend, { id: 'pages' }, 0, 8 * CHUNK_ROWS - 1, null, onProgress, { signal: controller.signal, texts: false });
  return { run, requested, cancelled, progress, controller };
}

test('192 a completed pass consumes each page once, without cancelling completed requests', async () => {
  const { run, requested, cancelled, progress, controller } = fixture();
  const result = await run();
  assert.equal(result.endRow, 8 * CHUNK_ROWS - 1);
  assert.deepEqual(requested, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(progress, requested.map(i => (i + 1) / 8));
  assert.deepEqual(cancelled, []);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('192 pre-abort starts no work; mid-wait abort retires active and queued requests exactly once', async () => {
  for (const early of [true, false]) {
    const { run, requested, cancelled, controller } = fixture(() => new Promise(() => {}));
    const reason = new Error('close panel');
    if (early) controller.abort(reason);
    const pending = run();
    if (!early) controller.abort(reason);
    await assert.rejects(pending, error => error === reason);
    assert.deepEqual(requested, early ? [] : [0, 1, 2, 3, 4]);
    assert.deepEqual(cancelled.sort(), requested);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

test('192 a synchronous enqueue error retires only pages already launched', async () => {
  const reason = new Error('queue closed');
  const { run, requested, cancelled } = fixture(i => {
    if (i === 2) throw reason;
    return new Promise(() => {});
  });
  await assert.rejects(run(), error => error === reason);
  assert.deepEqual(requested, [0, 1, 2]);
  assert.deepEqual(cancelled, [0, 1]);
});

test('192 an observer error never cancels consumed pages or leaks the remaining window', async () => {
  const reason = new Error('panel removed');
  const { run, requested, cancelled, controller } = fixture();
  await assert.rejects(run(progress => { if (progress === .25) throw reason; }), error => error === reason);
  assert.deepEqual(requested, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(cancelled, [2, 3, 4, 5]);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('192 a broken cancellation hook cannot hide a page failure or skip cleanup of later requests', async t => {
  const reason = new Error('read failed'), broken = new Error('cancel unavailable');
  t.mock.method(console, 'warn', () => {});
  const { run, cancelled, progress } = fixture(i => {
    if (i === 0) return Promise.reject(reason);
    const p = new Promise(() => {});
    if (i === 2) Object.defineProperty(p, 'cancel', { get() { throw broken; } });
    return p;
  });
  await assert.rejects(run(), error => error === reason);
  assert.deepEqual(cancelled, [1, 3, 4]);
  assert.deepEqual(progress, []);
});

test('192 cancellation reads each hook once, keeps its receiver and observes late page failures', async t => {
  t.mock.method(console, 'warn', () => {});
  const reason = new Error('primary error');
  const lookups = [], retired = [];
  const { run } = fixture(i => {
    if (i === 0) return Promise.reject(reason);
    let rejectPage;
    const p = new Promise((_, reject) => { rejectPage = reject; });
    Object.defineProperty(p, 'cancel', { get() {
      lookups.push(i);
      const cancel = function () {
        if (this === p) retired.push(i);
        rejectPage(new Error('late cancellation'));
        if (i === 2) throw new Error('cancel failed');
      };
      if (i === 3) Object.defineProperty(cancel, 'call', { value: null });
      return cancel;
    } });
    return p;
  });
  await assert.rejects(run(), error => error === reason);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lookups, [1, 2, 3, 4]);
  assert.deepEqual(retired, [1, 2, 3, 4]);
});
