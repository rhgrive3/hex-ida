import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { Backend } from '../js/backend.js';

class WorkerPort {
  sent = [];
  stops = 0;
  postMessage(message) { this.sent.push(message); }
  terminate() { this.stops++; }
  emit(data) { this.onmessage?.({ data }); }
  reply(request, result) { this.emit({ t: 'ok', id: request.id, epoch: request.epoch, result }); }
  fail(request, error) { this.emit({ t: 'err', id: request.id, epoch: request.epoch, error }); }
}
function fixture(t) {
  const b = new Backend();
  const legacy = b.legacyWorker = new WorkerPort();
  const platform = b.platformWorker = new WorkerPort();
  t.after(() => b.dispose());
  return { b, legacy, platform };
}
function installWorker(t, ctor) {
  const previous = globalThis.Worker;
  globalThis.Worker = ctor;
  t.after(() => { if (previous === undefined) delete globalThis.Worker; else globalThis.Worker = previous; });
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const page = 65536;
const read = (b, n) => b.readAt(BigInt(n * page), page, false, { readAhead: true });
const observe = p => p.then(value => ({ value }), error => ({ error }));

test('transport keys are assigned by the backend even when a caller supplies colliding fields', async t => {
  const { b, legacy } = fixture(t);
  const p = b.call('chunk', { id: 91, requestId: 92, epoch: 93, t: 'probe', chunk: 4 });
  const reply = observe(p);
  const m = legacy.sent[0];
  assert.deepEqual(m, { id: p.requestId, requestId: p.requestId, epoch: b.transportEpoch, t: 'chunk', chunk: 4 });
  legacy.reply(m, 7);
  assert.deepEqual(await reply, { value: 7 });
});

test('open retires pending jobs immediately even if a cancellation hook fails', async t => {
  const { b, platform } = fixture(t);
  const old = b.call('chunk'), oldResult = observe(old);
  b.pending.get(old.requestId).onCancel = () => { throw new Error('cleanup unavailable'); };
  const opening = observe(b.open({ size: 8 }));
  assert.equal(b.pending.has(old.requestId), false);
  assert.equal((await oldResult).error?.stale, true);
  const m = platform.sent.find(x => x.t === 'open');
  platform.reply(m, { formatId: 'elf', slices: [] });
  assert.equal((await opening).value.formatId, 'elf');
});

test('a disconnected cancel port cannot block a slice change or a subsequent file open', async t => {
  const { b, legacy, platform } = fixture(t);
  legacy.postMessage = m => { if (m.t === 'cancel') throw new Error('port closed'); };
  const pending = observe(b.call('chunk'));
  b.advanceEpoch();
  assert.equal((await pending).error.stale, true);
  const opened = observe(b.open({ size: 4 }));
  const m = platform.sent.find(x => x.t === 'open');
  assert.ok(m);
  platform.reply(m, { formatId: 'elf', slices: [] });
  assert.equal((await opened).value.formatId, 'elf');
});

test('a failed open retains the accepted file and transport epoch', async t => {
  const { b, platform } = fixture(t);
  const earlier = b.file = new Blob(['accepted']);
  const epoch = b.transportEpoch;
  const p = b.open(Uint8Array.of(0x7f, 0x45, 0x4c, 0x46));
  platform.fail(platform.sent.find(x => x.t === 'open'), 'not readable');
  await assert.rejects(p, /not readable/);
  assert.equal(b.file, earlier);
  assert.equal(b.transportEpoch, epoch);
});

test('a delayed header read cannot join a different attempt after a failed open and retry', async t => {
  const { b, platform } = fixture(t);
  const gate = Promise.withResolvers();
  const slow = { size: 4, slice: () => ({ arrayBuffer: () => gate.promise }) };
  const stale = observe(b.open(slow));
  const failure = b.open(Uint8Array.of(0x7f, 0x45, 0x4c, 0x46));
  platform.fail(platform.sent.find(x => x.t === 'open'), 'bad file');
  await assert.rejects(failure, /bad file/);
  const file = { size: 4 };
  const next = observe(b.open(file));
  gate.resolve(new ArrayBuffer(4));
  await tick();
  assert.equal(platform.sent.some(x => x.file === slow), false);
  platform.reply(platform.sent.find(x => x.file === file), { formatId: 'elf', slices: [] });
  assert.equal((await stale).error?.stale, true);
  assert.equal((await next).value.formatId, 'elf');
  assert.equal(b.file, file);
});

test('replacement terminates backend-created workers once, ignoring stale errors', t => {
  installWorker(t, WorkerPort);
  const b = new Backend();
  t.after(() => b.dispose());
  for (const name of ['legacy', 'platform']) {
    const key = name + 'Worker';
    const old = b._worker(name), stale = old.onmessage;
    b[key] = old;
    assert.equal(old.stops, 0);
    const fresh = b[key] = new WorkerPort();
    assert.equal(old.stops, 1);
    assert.deepEqual([old.onmessage, old.onerror, old.onmessageerror], [null, null, null]);
    stale({ data: { t: 'fatal', error: 'late failure' } });
    assert.equal(b[key], fresh);
    assert.equal(fresh.stops, 0);
  }
});

test('a borrowed port is detached, not terminated, on replacement', t => {
  const { b } = fixture(t);
  for (const key of ['legacyWorker', 'platformWorker']) {
    const old = b[key];
    b[key] = null;
    assert.equal(old.stops, 0);
    assert.deepEqual([old.onmessage, old.onerror, old.onmessageerror], [null, null, null]);
  }
});

test('replacement retires only the displaced requests even when termination throws', async t => {
  installWorker(t, WorkerPort);
  const b = new Backend();
  t.after(() => b.dispose());
  const legacy = b._worker('legacy'), platform = b._worker('platform');
  legacy.terminate = () => { throw new Error('closed'); };
  const first = observe(b._callTo('legacy', 'chunk'));
  const unaffected = observe(b._callTo('platform', 'chunk'));
  b.legacyWorker = new WorkerPort();
  assert.equal(b.pending.size, 1);
  assert.equal((await first).error.workerName, 'legacy');
  platform.reply(platform.sent[0], 22);
  assert.deepEqual(await unaffected, { value: 22 });
});

test('a displaced job can start a new request on the replacement during cleanup', async t => {
  const { b, legacy } = fixture(t);
  const first = b.call('chunk');
  const result = observe(first);
  let retry;
  b.pending.get(first.requestId).onCancel = () => { retry = observe(b.call('chunk')); };
  const fresh = b.legacyWorker = new WorkerPort();
  assert.equal(fresh.sent.length, 1);
  assert.equal(legacy.sent.length, 1);
  assert.equal((await result).error.workerName, 'legacy');
  fresh.reply(fresh.sent[0], 'ok');
  assert.deepEqual(await retry, { value: 'ok' });
});

test('fatal and transport errors dispose each failed worker and settle its jobs', async t => {
  const { b } = fixture(t);
  for (const name of ['legacy', 'platform']) {
    for (const event of ['fatal', 'onerror', 'onmessageerror']) {
      const port = b[name + 'Worker'] = new WorkerPort();
      port.terminate = () => { port.stops++; throw new Error('closed'); };
      const p = observe(b._callTo(name, 'chunk'));
      if (event === 'fatal') port.emit({ t: 'fatal', error: 'oops' });
      else port[event]({ message: 'oops' });
      assert.equal(b[name + 'Worker'], null);
      assert.equal(port.stops, 1);
      assert.equal(b.pending.size, 0);
      assert.equal((await p).error?.message, 'oops');
    }
  }
});

test('progress handler failures cannot interrupt the terminal response', async t => {
  const { b, platform } = fixture(t);
  let reports = 0;
  const p = observe(b._callTo('platform', 'probe', {}, null, () => { reports++; throw new Error('listener'); }));
  const m = platform.sent[0];
  platform.emit({ t: 'analysisProgress', requestId: m.id, epoch: m.epoch });
  assert.equal(reports, 1);
  platform.reply(m, 123);
  assert.deepEqual(await p, { value: 123 });
});

test('cross-worker progress is ignored like cross-worker terminal messages', async t => {
  const { b, legacy, platform } = fixture(t);
  let count = 0;
  const p = observe(b._callTo('platform', 'probe', {}, null, () => count++));
  const m = platform.sent[0];
  const progress = { t: 'analysisProgress', requestId: m.id, epoch: m.epoch };
  legacy.emit(progress);
  legacy.reply(m, 'wrong');
  platform.emit(progress);
  platform.reply(m, 'right');
  assert.equal(count, 1);
  assert.deepEqual(await p, { value: 'right' });
});

test('probe construction failures are reported and a later attempt can succeed', async t => {
  const { b } = fixture(t);
  let attempts = 0;
  installWorker(t, class extends WorkerPort {
    constructor() { super(); if (!attempts++) throw new Error('missing worker'); }
    postMessage() { this.emit({ ok: true, support: { arm64: true } }); }
  });
  assert.equal((await b.probeArchitectures()).ok, false);
  assert.equal((await b.probeArchitectures()).ok, true);
  assert.equal(attempts, 2);
});

test('disassembly construction fails as a rejected promise without leaking a pending job', async t => {
  const { b } = fixture(t);
  installWorker(t, class { constructor() { throw new Error('no worker'); } });
  const p = b._disassembleBytes(Uint8Array.of(0), 0, 'arm64');
  await assert.rejects(p, /no worker/);
  assert.equal(b._disasmPending.size, 0);
});

test('address conversion failure cannot strand a pending job', async t => {
  const { b } = fixture(t);
  installWorker(t, WorkerPort);
  await assert.rejects(b._disassembleBytes(Uint8Array.of(0), 'bad address', 'arm64'));
  assert.equal(b._disasmPending.size, 0);
});

test('synchronous post failure cannot acquire an abort listener after the request is gone', async t => {
  const { b } = fixture(t);
  installWorker(t, class extends WorkerPort { postMessage() { throw new Error('post failed'); } });
  const { signal } = new AbortController();
  await assert.rejects(b._disassembleBytes(Uint8Array.of(0), 0n, 'arm64', b.gen, { signal }), /post failed/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('a stale hash cannot become the new content identity after a file or epoch change', async t => {
  const { b, platform } = fixture(t);
  for (const key of ['file', 'analysisEpoch', 'transportEpoch']) {
    const pending = b.ensureContentHash();
    platform.reply(platform.sent.at(-1), { hash: 'old' });
    if (key === 'file') b.file = new Blob(['other']);
    else b[key]++;
    await assert.rejects(pending, error => error.stale === true);
    assert.equal(b.contentHash, null);
  }
});

test('chunk aborts cover pre-cancel, active cancel and cache hits without leaked listeners', async t => {
  const { b, legacy } = fixture(t);
  const controller = new AbortController();
  controller.abort();
  const skipped = observe(b.fetchChunk('raw', 1, false, { signal: controller.signal }));
  assert.equal(legacy.sent.length, 0);
  assert.equal((await skipped).error?.name, 'AbortError');
  const current = new AbortController();
  const pending = observe(b.fetchChunk('raw', 2, false, { signal: current.signal }));
  assert.equal(getEventListeners(current.signal, 'abort').length, 1);
  current.abort();
  assert.equal((await pending).error?.name, 'AbortError');
  assert.equal(legacy.sent.at(-1).t, 'cancel');
  assert.equal(getEventListeners(current.signal, 'abort').length, 0);
  const success = new AbortController();
  const known = b.fetchChunk('raw', 3, false, { signal: success.signal });
  legacy.reply(legacy.sent.at(-1), { bytes: Uint8Array.of(17), rows: 1 });
  const result = await known;
  assert.equal(getEventListeners(success.signal, 'abort').length, 0);
  const cached = b.fetchChunk('raw', 3, false);
  cached.cancel();
  assert.equal(await cached, result);
  assert.equal(legacy.sent.length, 3);
});

test('read-ahead cancellation does not invalidate a sibling, and reset drops cached pages', async t => {
  const { b, legacy } = fixture(t);
  const first = read(b, 0), second = read(b, 1);
  const firstResult = observe(first), secondResult = observe(second);
  assert.equal(legacy.sent.length, 1);
  first.cancel(); first.cancel();
  assert.equal(legacy.sent.length, 1);
  const bytes = new Uint8Array(2 * page);
  bytes[page] = 17;
  legacy.reply(legacy.sent[0], { found: true, bytes, fileOffset: 1 });
  assert.equal((await firstResult).error?.name, 'AbortError');
  assert.equal((await secondResult).value.bytes[0], 17);
  assert.equal((await read(b, 1)).fileOffset, page + 1);
  assert.equal(legacy.sent.length, 1);
  b.resetCache();
  const next = observe(read(b, 1));
  assert.equal(legacy.sent.length, 2);
  legacy.reply(legacy.sent.at(-1), { found: false });
  await tick();
  legacy.reply(legacy.sent.at(-1), { found: true, bytes: Uint8Array.of(29) });
  assert.equal((await next).value.bytes[0], 29);
});

test('the last cancellation starts a fresh read on immediate retry, not a doomed shared request', async t => {
  const { b, legacy } = fixture(t);
  const first = read(b, 0), second = read(b, 1);
  const old = Promise.all([observe(first), observe(second)]);
  first.cancel(); second.cancel(); second.cancel();
  const retry = observe(read(b, 0));
  assert.deepEqual(legacy.sent.map(m => m.t), ['readAt', 'cancel', 'readAt']);
  assert.equal(legacy.sent[1].requestId, legacy.sent[0].id);
  assert.equal((await old).every(x => x.error?.name === 'AbortError'), true);
  legacy.reply(legacy.sent[2], { found: true, bytes: Uint8Array.of(17) });
  assert.equal((await retry).value.bytes[0], 17);
});

test('a shorter shared block creates independent, cancellable per-page fallbacks', async t => {
  const { b, legacy } = fixture(t);
  const first = read(b, 1), second = read(b, 2);
  const a = observe(first), c = observe(second);
  legacy.reply(legacy.sent[0], { found: true, bytes: Uint8Array.of(1) });
  await tick();
  assert.equal(legacy.sent.length, 3);
  first.cancel(); first.cancel();
  assert.equal(legacy.sent[3]?.requestId, legacy.sent[1].id);
  legacy.reply(legacy.sent[2], { found: true, bytes: Uint8Array.of(19) });
  assert.equal((await a).error?.name, 'AbortError');
  assert.equal((await c).value.bytes[0], 19);
  second.cancel();
  assert.equal(legacy.sent.length, 4);
  assert.equal(b.pending.size, 0);
});

test('a settled read cannot be cancelled again, even if a producer exposes a cancel hook', async t => {
  const { b } = fixture(t);
  let cancelled = 0;
  const req = Promise.resolve({ found: true, bytes: Uint8Array.of(3) });
  req.cancel = () => { cancelled++; };
  b.call = () => req;
  const reader = read(b, 0);
  assert.equal((await reader).bytes[0], 3);
  reader.cancel();
  assert.equal(cancelled, 0);
});

test('an epoch switch while processing a short block cannot issue fallback reads in the new file', async t => {
  const { b, legacy } = fixture(t);
  const p = observe(read(b, 1));
  legacy.reply(legacy.sent[0], { found: false });
  b.advanceEpoch();
  await tick();
  assert.equal(legacy.sent.filter(m => m.t === 'readAt').length, 1);
  assert.equal((await p).error?.stale, true);
});

test('an error terminating the decoder does not block cancellation of its jobs or file changes', async t => {
  const { b } = fixture(t);
  installWorker(t, class extends WorkerPort { terminate() { throw new Error('closed'); } });
  const { signal } = new AbortController();
  const job = observe(b._disassembleBytes(Uint8Array.of(0), 0n, 'arm64', b.gen, { signal }));
  b.advanceEpoch();
  assert.equal((await job).error?.stale, true);
  assert.equal(b._disasmPending.size, 0);
  assert.equal(b._disasmWorker, null);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});
