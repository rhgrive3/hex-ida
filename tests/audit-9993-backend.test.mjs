import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { Backend } from '../js/backend.js';

class WorkerPort {
  sent = [];
  stops = 0;
  postMessage(message) {
    this.sent.push(message);
    if (message.openOutcome === 'commit') this.reply(message, { openRequestId:message.openRequestId });
  }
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

for (const owned of [false, true]) test('REG-PORT-OWNER: transport failures detach ' + (owned ? 'owned' : 'borrowed') + ' workers', async t => {
  installWorker(t, WorkerPort);
  const b = new Backend();
  t.after(() => b.dispose());
  for (const name of ['legacy', 'platform']) {
    for (const event of ['fatal', 'onerror', 'onmessageerror']) {
      const port = owned ? b._worker(name) : (b[name + 'Worker'] = new WorkerPort());
      port.terminate = () => { port.stops++; throw new Error('closed'); };
      const p = observe(b._callTo(name, 'chunk'));
      if (event === 'fatal') port.emit({ t: 'fatal', error: 'oops' });
      else port[event]({ message: 'oops' });
      assert.equal(b[name + 'Worker'], null);
      assert.equal(port.stops, owned ? 1 : 0);
      assert.deepEqual([port.onmessage, port.onerror, port.onmessageerror], [null,null,null]);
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

const fatHeader = () => new Blob([Uint8Array.of(0xca, 0xfe, 0xba, 0xbe)]);
const outcomes = (port, epoch) => port.sent.filter(m => m.epoch === epoch && m.openOutcome).map(m => m.openOutcome);

const machoDescriptor = () => ({ slices:[{ info:{ architecture:'arm64', is64:true } }], warnings:['existing'] });

for (const event of ['onerror','onmessageerror','fatal','detach','dispose','pending legacy']) {
  test('REG-MACHO-PLATFORM-LOSS: speculative Mach-O survives platform ' + event + ' before the descriptor', async t => {
    const { b, legacy, platform } = fixture(t);
    const fatal = [];
    b.onFatal = message => fatal.push(message);
    const file = fatHeader();
    const opening = observe(b.open(file));
    await tick();
    const stage = legacy.sent.find(m => m.t === 'open');
    const parse = platform.sent.find(m => m.t === 'open');
    if (event !== 'pending legacy') legacy.reply(stage, machoDescriptor());
    if (event === 'fatal') platform.emit({ t:'fatal', error:'platform crashed' });
    else if (event === 'detach') b.platformWorker = null;
    else if (event === 'dispose') b._disposeWorker('platform');
    else platform[event === 'pending legacy' ? 'onerror' : event]({ message:'platform crashed' });
    if (event === 'pending legacy') {
      await tick();
      legacy.reply(stage, machoDescriptor());
    }
    const { value, error } = await opening;
    assert.ifError(error);
    assert.equal(value.platform.compatibility, 'legacy-macho');
    assert.equal(value.formatId, 'macho');
    assert.equal(b.file, file);
    assert.equal(b.platformWorker, null);
    assert.match(value.platform.normalizedDyldError, event === 'detach' || event === 'dispose' ? /disconnect|replaced/ : /platform crashed/);
    assert.deepEqual(value.warnings, ['existing', value.platform.normalizedDyldError]);
    assert.deepEqual(fatal, []);
    assert.deepEqual(outcomes(legacy, stage.epoch), ['commit']);
    assert.deepEqual(outcomes(platform, parse.epoch), ['rollback']);
    assert.equal(platform.sent.find(m => m.openOutcome === 'rollback').openRequestId, parse.id);
    assert.equal(b.pending.size, 0);
  });
}

for (const scenario of ['raw','invalid','rejected','descriptor','commit','ELF']) {
  test('REG-MACHO-PLATFORM-LOSS: platform crash still rejects ' + scenario, async t => {
    const { b, legacy, platform } = fixture(t);
    const fatal = [];
    b.onFatal = message => fatal.push(message);
    const previous = b.file = new Blob(['accepted']);
    const epoch = b.transportEpoch;
    if (scenario === 'commit') platform.postMessage = m => platform.sent.push(m);
    const opening = observe(b.open(scenario === 'ELF' ? Uint8Array.of(0x7f,0x45,0x4c,0x46) : fatHeader()));
    await tick();
    const stage = legacy.sent.find(m => m.t === 'open');
    const parse = platform.sent.find(m => m.t === 'open');
    if (scenario === 'ELF') assert.equal(stage, undefined);
    else if (scenario === 'rejected') legacy.fail(stage, 'not Mach-O');
    else if (scenario === 'raw') legacy.reply(stage, { slices:[], raw:{ exec:true } });
    else if (scenario === 'invalid') legacy.reply(stage, { slices:[] });
    else {
      platform.reply(parse, { formatId:'macho' });
      if (scenario === 'commit') {
        legacy.reply(stage, machoDescriptor());
        await tick();
        assert.ok(platform.sent.some(m => m.openOutcome === 'commit'));
      }
    }
    platform.onerror({ message:'platform crashed' });
    const { error } = await opening;
    assert.ok(error);
    assert.deepEqual(fatal, ['platform crashed']);
    assert.equal(b.file, previous);
    assert.equal(b.transportEpoch, epoch);
    assert.equal(b.pending.size, 0);
    if (stage) assert.equal(outcomes(legacy, stage.epoch).at(-1), 'rollback');
    assert.equal(outcomes(platform, parse.epoch).at(-1), 'rollback');
  });
}

for (const phase of ['same turn','legacy parse','legacy commit']) for (const loss of ['crash','detach']) {
  test('REG-PLATFORM-REJECTION: platform ' + loss + ' after rejection during ' + phase + ' preserves legacy Mach-O', async t => {
    const { b, legacy, platform } = fixture(t);
    const fatal = [];
    b.onFatal = message => fatal.push(message);
    legacy.postMessage = m => legacy.sent.push(m);
    const file = fatHeader();
    const opening = observe(b.open(file));
    await tick();
    const parse = platform.sent.find(m => m.t === 'open');
    const stage = legacy.sent.find(m => m.t === 'open');
    platform.fail(parse, 'platform parse rejected');
    if (phase === 'legacy commit') legacy.reply(stage, machoDescriptor());
    if (phase !== 'same turn') await tick();
    const commit = () => legacy.sent.find(m => m.openOutcome === 'commit');
    assert.equal(!!commit(), phase === 'legacy commit');
    if (loss === 'crash') platform.onerror({ message:'platform crashed' });
    else b.platformWorker = null;
    if (phase !== 'legacy commit') legacy.reply(stage, machoDescriptor());
    await tick();
    if (commit()) legacy.reply(commit(), { openRequestId:stage.id });
    const { value, error } = await opening;
    assert.ifError(error);
    assert.equal(value.platform.compatibility, 'legacy-macho');
    assert.equal(value.platform.normalizedDyldError, 'platform parse rejected');
    assert.ok(value.warnings.includes('platform parse rejected'));
    assert.deepEqual(fatal, []);
    assert.equal(b.file, file);
    assert.equal(b.transportEpoch, stage.epoch);
    assert.deepEqual(outcomes(legacy, stage.epoch), ['commit']);
    assert.deepEqual(outcomes(platform, parse.epoch), ['rollback']);
    assert.equal(b.pending.size, 0);
  });
}

for (const loss of ['detach','timeout']) {
  test('REG-DEFERRED-FATAL: report platform crash once after legacy ' + loss, async t => {
    const { b, legacy, platform } = fixture(t);
    const previous = b.file = new Blob(['accepted']);
    const epoch = b.transportEpoch;
    const fatal = [];
    b.onFatal = message => fatal.push(message);
    t.mock.timers.enable({ apis:['setTimeout'] });
    legacy.postMessage = m => legacy.sent.push(m);
    const opening = observe(b.open(fatHeader()));
    await tick();
    const stage = legacy.sent.find(m => m.t === 'open');
    platform.onerror({ message:'platform crashed' });
    await tick();
    assert.deepEqual(fatal, []);
    if (loss === 'detach') b.legacyWorker = null;
    else {
      legacy.reply(stage, machoDescriptor());
      await tick();
      assert.deepEqual(outcomes(legacy, stage.epoch), ['commit']);
      t.mock.timers.tick(10001);
    }
    const { error } = await opening;
    assert.match(error.message, loss === 'detach' ? /disconnect|replaced/ : /acknowledgement timed out/);
    assert.equal(b.file, previous);
    assert.equal(b.transportEpoch, epoch);
    assert.equal(b.pending.size, 0);
    assert.equal(outcomes(legacy, stage.epoch).at(-1), 'rollback');
    assert.deepEqual(fatal, ['platform crashed']);
  });
}

for (const scenario of ['peer crash','raw commit']) {
  test('REG-MACHO-PLATFORM-LOSS: one fatal notification and no publication after ' + scenario, async t => {
    const { b, legacy, platform } = fixture(t);
    const fatal = [];
    b.onFatal = message => fatal.push(message);
    const previous = b.file = new Blob(['accepted']);
    const epoch = b.transportEpoch;
    legacy.postMessage = m => legacy.sent.push(m);
    const opening = observe(b.open(fatHeader()));
    await tick();
    const stage = legacy.sent.find(m => m.t === 'open');
    if (scenario === 'peer crash') {
      platform.onerror({ message:'platform crashed' });
      legacy.onerror({ message:'legacy crashed' });
    } else {
      platform.fail(platform.sent.find(m => m.t === 'open'), 'platform parse rejected');
      legacy.reply(stage, { slices:[], raw:{ exec:true } });
      await tick();
      const commit = legacy.sent.find(m => m.openOutcome === 'commit');
      assert.ok(commit);
      platform.onerror({ message:'platform crashed' });
      legacy.reply(commit, { openRequestId:stage.id });
    }
    assert.ok((await opening).error);
    assert.deepEqual(fatal, [scenario === 'peer crash' ? 'legacy crashed' : 'platform crashed']);
    assert.equal(b.file, previous);
    assert.equal(b.transportEpoch, epoch);
    assert.equal(b.pending.size, 0);
    assert.equal(outcomes(legacy, stage.epoch).at(-1), 'rollback');
  });
}

for (const staged of [true, false]) {
  test(`REG-OPEN-PARTICIPANT: CAFEBABE with ${staged ? 'completed' : 'pending'} legacy parse commits only platform`, async t => {
    const { b, legacy, platform } = fixture(t);
    const open = b.open(fatHeader());
    await tick();
    const parse = legacy.sent.find(m => m.t === 'open');
    assert.equal(parse.transactional, true);
    if (staged) legacy.reply(parse, { slices: [] });
    platform.reply(platform.sent.find(m => m.t === 'open'), { formatId:'class', capability:{ architecture:'jvm' } });
    await open;
    assert.deepEqual(outcomes(legacy, parse.epoch), ['rollback']);
    assert.deepEqual(outcomes(platform, parse.epoch), ['commit']);
    assert.equal(b.pending.size, 0);
  });
}

for (const stage of ['open', 'setRegions', 'success']) {
  test(`REG-BRIDGE-INIT: ARM64 bridge ${stage} reports its outcome independently`, async t => {
    const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
    const key = 'backend:arm64-bridge-init';
    const before = getFallbackCount(key);
    const { b, legacy, platform } = fixture(t);
    const opening = b.open({ size:8 });
    platform.reply(platform.sent.find(m => m.t === 'open'), {
      formatId:'elf', capability:{ architecture:'arm64' }, warnings:['existing'],
    });
    await tick();
    const parse = legacy.sent.find(m => m.t === 'open');
    if (stage === 'open') legacy.fail(parse, 'bad bridge header');
    else {
      legacy.reply(parse, {});
      await tick();
      const regions = legacy.sent.find(m => m.t === 'setRegions');
      if (stage === 'success') legacy.reply(regions, { ok:true });
      else legacy.fail(regions, 'truncated region list');
    }
    const result = await opening;
    assert.equal(result.formatId, 'elf');
    assert.equal(b.arm64Bridge, stage === 'success');
    assert.equal(getFallbackCount(key) - before, stage === 'success' ? 0 : 1);
    assert.deepEqual(outcomes(platform, parse.epoch), ['commit']);
    assert.deepEqual(outcomes(legacy, parse.epoch), [stage === 'success' ? 'commit' : 'rollback']);
    assert.equal(result.warnings[0], 'existing');
    if (stage !== 'success') assert.match(result.warnings[1], /ARM64.*(bad bridge header|truncated region list)/);
    assert.ok(!result.truncated, 'bridge diagnostics must not classify the platform file as truncated');
  });
}

test('REG-OPEN-PARTICIPANT: superseding a staged open then failing restores both workers', async t => {
  const { b, legacy, platform } = fixture(t);
  const first = observe(b.open(fatHeader()));
  await tick();
  const parse = legacy.sent.find(m => m.t === 'open');
  legacy.reply(parse, {});
  const second = b.open(Uint8Array.of(0x7f, 0x45, 0x4c, 0x46));
  platform.fail(platform.sent.filter(m => m.t === 'open').at(-1), 'invalid ELF');
  await assert.rejects(second, /invalid ELF/);
  assert.equal((await first).error.stale, true);
  for (const port of [legacy, platform]) {
    assert.deepEqual(outcomes(port, parse.epoch), ['rollback']);
    assert.deepEqual(outcomes(port, parse.epoch + 1), ['rollback']);
  }
});

test('REG-WORKER-DETACH: disposal rolls back staged files and detaches borrowed ports', async t => {
  const { b, legacy, platform } = fixture(t);
  const opening = observe(b.open(fatHeader()));
  await tick();
  const parse = legacy.sent.find(m => m.t === 'open');
  legacy.reply(parse, {});
  b.dispose();
  b.dispose();
  assert.ok((await opening).error);
  for (const port of [legacy, platform]) {
    assert.equal(port.stops, 0);
    assert.deepEqual(outcomes(port, parse.epoch), ['rollback']);
    assert.deepEqual([port.onmessage, port.onerror, port.onmessageerror], [null, null, null]);
  }
  assert.throws(() => { b.legacyWorker = legacy; }, { code:'BACKEND_DISPOSED' });
});

test('REG-WORKER-DETACH: owned ports and probe are detached before termination even if termination throws', async t => {
  const workers = [];
  installWorker(t, class extends WorkerPort {
    constructor() { super(); workers.push(this); }
    terminate() { super.terminate(); throw new Error('closed'); }
  });
  const b = new Backend();
  const jobs = ['legacy','platform'].map(name => observe(b._callTo(name, 'probe')));
  const probe = b.probeArchitectures();
  b.dispose();
  b.dispose();
  assert.equal((await probe).ok, false);
  for (const result of await Promise.all(jobs)) assert.equal(result.error.code, 'BACKEND_DISPOSED');
  assert.equal(workers.length, 3);
  for (const port of workers) {
    assert.equal(port.stops, 1);
    assert.deepEqual([port.onmessage, port.onerror, port.onmessageerror], [null, null, null]);
  }
});

test('REG-DECODE-DIAGNOSTIC: probe crash and raw viewer startup retain the actual engine failure', async t => {
  const { b } = fixture(t);
  installWorker(t, class extends WorkerPort {
    postMessage() { this.onerror({ error:new Error('missing capstone.wasm') }); }
  });
  b.legacyInfo = { format:'Raw binary', raw:{ capability:{ architecture:'x86_64' } } };
  await assert.rejects(b.disassembleAt(0n, { architecture:'x86_64' }), /missing capstone.wasm/);
  await assert.rejects(b.probe(), /missing capstone.wasm/);
});

test('REG-DECODE-DIAGNOSTIC: unsupported CPU, missing mapping and read failure are distinct', async t => {
  const { b } = fixture(t);
  b.formatId = 'elf';
  b.probeArchitectures = async () => ({ ok:true, support:{ arm64:true } });
  const unsupported = await b.disassembleAt(0n, { architecture:'arm' });
  assert.equal(unsupported.supported, false);
  assert.match(unsupported.error, /arm/);
  b._callTo = async () => ({ found:false });
  const unmapped = await b.disassembleAt(0x1234n);
  assert.equal(unmapped.found, false);
  assert.match(unmapped.error, /1234/);
  b._callTo = async () => ({ found:false, error:'source offline' });
  await assert.rejects(b.disassembleAt(0n), /source offline/);
  b._callTo = async () => ({ found:true, bytes:new Uint8Array() });
  await assert.rejects(b.disassembleAt(0n), /empty|no bytes/i);
});

test('REG-DECODE-DIAGNOSTIC: malformed success cannot resolve as a decoded result', async t => {
  const { b } = fixture(t);
  installWorker(t, WorkerPort);
  const decode = b._disassembleBytes(Uint8Array.of(0x90), 0n, 'x86_64');
  b._disasmWorker.emit({ id:b._disasmWorker.sent[0].id, ok:true });
  await assert.rejects(decode, /instructions/i);
  assert.equal(b._disasmPending.size, 0);
});

test('REG-WORKER-DETACH: revalidation releases idle workers and rejects all jobs on crash', async t => {
  const { analyzeDecodedSemanticFunction, releaseDecoderRevalidationWorker } =
    await import('../js/targets/architecture/x86_64/semantic-function.js');
  const workers = [];
  installWorker(t, class extends WorkerPort {
    constructor() { super(); workers.push(this); }
  });
  const scope = globalThis.WorkerGlobalScope;
  globalThis.WorkerGlobalScope = Object;
  t.after(() => { if (scope === undefined) delete globalThis.WorkerGlobalScope; else globalThis.WorkerGlobalScope = scope; });
  const signal = new AbortController().signal;
  const jobs = [1,2].map(() => observe(analyzeDecodedSemanticFunction({}, { signal })));
  assert.equal(releaseDecoderRevalidationWorker(), false);
  workers[0].onerror({ message:'decoder failed' });
  for (const result of await Promise.all(jobs)) assert.match(result.error.message, /decoder failed/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  const retry = analyzeDecodedSemanticFunction({});
  workers[1].emit({ id:workers[1].sent[0].id, ok:true, result:42 });
  assert.equal(await retry, 42);
  assert.equal(releaseDecoderRevalidationWorker(), true);
  assert.equal(releaseDecoderRevalidationWorker(), false);
  for (const port of workers) {
    assert.equal(port.stops, 1);
    assert.deepEqual([port.onmessage, port.onerror, port.onmessageerror], [null, null, null]);
  }
});

test('REG-WORKER-DETACH: dispose settles a header read that never returns', async t => {
  const { b } = fixture(t);
  const pending = observe(b.open({ size:4, slice:() => ({ arrayBuffer:() => new Promise(() => {}) }) }));
  b.dispose();
  const result = await Promise.race([pending, tick()]);
  assert.equal(result?.error?.code, 'BACKEND_DISPOSED');
});

test('REG-DECODE-DIAGNOSTIC: platform x86 startup checks the decoder before advertising readiness', async t => {
  const { b, platform } = fixture(t);
  b.formatId = 'elf';
  b.platformInfo = { capability:{ architecture:'x86_64' } };
  b.probeArchitectures = async () => ({ ok:false, error:'engine failed to initialize' });
  const probe = b.probe();
  if (platform.sent.length) platform.reply(platform.sent[0], { ok:true });
  await assert.rejects(probe, /engine failed to initialize/);
});

test('REG-OPEN-PARTICIPANT: unknown platform format cannot read the restored legacy file', async t => {
  const { b, platform, legacy } = fixture(t);
  const opening = b.open(fatHeader());
  await tick();
  legacy.reply(legacy.sent.find(m => m.t === 'open'), {});
  platform.reply(platform.sent.find(m => m.t === 'open'), { formatId:'unknown' });
  await opening;
  assert.equal(b._engineWorker('readAt'), 'platform');
});

test('REG-BRIDGE-INIT: a descriptor-only platform probe cannot hide a failed ARM64 bridge', async t => {
  const { b, platform, legacy } = fixture(t);
  const opening = b.open({ size:8 });
  platform.reply(platform.sent.find(m => m.t === 'open'), { formatId:'elf', capability:{ architecture:'arm64' } });
  await tick();
  legacy.fail(legacy.sent.find(m => m.t === 'open'), 'legacy decoder unavailable');
  await opening;
  const probe = b.probe();
  const descriptor = platform.sent.find(m => m.t === 'probe');
  if (descriptor) platform.reply(descriptor, { ok:true });
  await assert.rejects(probe, /legacy decoder unavailable/);
});

for (const failure of ['replacement', 'crash', 'send', 'wrong acknowledgment']) {
  test(`REG-OPEN-ACK: ${failure} cannot publish a stage on another port`, async t => {
    const { b, platform, legacy } = fixture(t);
    const accepted = b.file = new Blob(['accepted']);
    const epoch = b.transportEpoch;
    const opening = observe(b.open({ size:9 }));
    const parse = platform.sent.find(m => m.t === 'open');
    platform.reply(parse, { formatId:'elf', capability:{ architecture:'arm64' } });
    await tick();
    if (failure === 'replacement') b.platformWorker = new WorkerPort();
    if (failure === 'crash') platform.onmessageerror({ message:'port disconnected' });
    if (failure === 'send' || failure === 'wrong acknowledgment') {
      const post = platform.postMessage.bind(platform);
      platform.postMessage = m => {
        if (m.openOutcome !== 'commit') return post(m);
        if (failure === 'send') throw new Error('commit disconnected');
        platform.reply(m, { openRequestId:parse.id + 1 });
      };
    }
    legacy.reply(legacy.sent.find(m => m.t === 'open'), {});
    await tick();
    const regions = legacy.sent.find(m => m.t === 'setRegions');
    if (regions) legacy.reply(regions, { ok:true });
    const result = await opening;
    assert.ok(result.error);
    assert.equal(b.file, accepted);
    assert.equal(b.transportEpoch, epoch);
    assert.equal(b.pending.size, 0);
    if (failure === 'replacement') assert.deepEqual(b.platformWorker.sent, []);
    assert.ok(outcomes(legacy, parse.epoch).includes('rollback'));
  });
}

test('REG-OPEN-ACK: publication waits for the staged request to acknowledge commit', async t => {
  const { b, platform } = fixture(t);
  const accepted = b.file = new Blob(['accepted']);
  platform.postMessage = m => platform.sent.push(m);
  const file = { size:8 };
  const open = observe(b.open(file));
  const parse = platform.sent.find(m => m.t === 'open');
  platform.reply(parse, { formatId:'elf' });
  await tick();
  assert.equal(b.file, accepted);
  const commit = platform.sent.find(m => m.openOutcome === 'commit');
  assert.equal(commit.openRequestId, parse.id);
  platform.reply(commit, { openRequestId:parse.id });
  assert.equal((await open).value.formatId, 'elf');
  assert.equal(b.file, file);
});

test('REG-DECODE-SESSION: a probe from A cannot read B while B is staged', async t => {
  const { b, platform, legacy } = fixture(t);
  b.file = new Blob(['A']);
  b.formatId = 'elf';
  const gate = Promise.withResolvers();
  b.probeArchitectures = () => gate.promise;
  b._disassembleBytes = async bytes => ({ instructions:[{ byte:bytes[0] }] });
  const decode = observe(b.disassembleAt(0n));
  const opening = observe(b.open({ size:8 }));
  platform.reply(platform.sent.find(m => m.t === 'open'), { formatId:'elf', capability:{ architecture:'arm64' } });
  await tick();
  const concurrent = observe(b.disassembleAt(0n));
  gate.resolve({ ok:true, support:{ arm64:true } });
  await tick();
  const reads = platform.sent.filter(m => m.t === 'readAt');
  for (const read of reads) platform.reply(read, { found:true, bytes:Uint8Array.of(0xcc) });
  b.cancel(legacy.sent.find(m => m.t === 'open').id);
  assert.equal((await opening).error.name, 'AbortError');
  assert.equal(reads.length, 0);
  for (const outcome of await Promise.all([decode, concurrent])) assert.equal(outcome.error.stale, true);
});

test('REG-DECODE-SESSION: a pending decode is stale even after the transport epoch is reused', async t => {
  const { b, platform } = fixture(t);
  b.formatId = 'elf';
  b.probeArchitectures = async () => ({ support:{ arm64:true } });
  const gate = Promise.withResolvers();
  b._disassembleBytes = () => gate.promise;
  const decode = observe(b.disassembleAt(0n));
  await tick();
  platform.reply(platform.sent.find(m => m.t === 'readAt'), { found:true, bytes:Uint8Array.of(1) });
  await tick();
  const failed = observe(b.open(Uint8Array.of(0x7f,0x45,0x4c,0x46)));
  platform.fail(platform.sent.find(m => m.t === 'open'), 'bad file');
  assert.match((await failed).error.message, /bad file/);
  gate.resolve({ instructions:[] });
  assert.equal((await decode).error?.stale, true);
});

test('REG-CHUNK-ERROR: repaint and prefetch leave failed assembly settled with prior hex bytes', async t => {
  const { b, legacy } = fixture(t);
  const bytes = Uint8Array.of(1,2,3,4);
  b.cache.set(b.key('text', 0), { bytes, rows:1 });
  const chunks = () => legacy.sent.filter(m => m.t === 'chunk');
  const paint = () => b.request('text', 0, true);
  b.onChunk = paint;
  paint();
  legacy.fail(chunks()[0], 'decoder offline');
  await tick();
  b.request('text', 0, true, { priority:'prefetch' });
  assert.equal(chunks().length, 1);
  assert.deepEqual(b.peek('text', 0, false).bytes, bytes);
  assert.equal(b.peek('text', 0, false).error, 'decoder offline');
  const retry = b.fetchChunk('text', 0, true);
  legacy.reply(chunks()[1], { bytes, rows:1, mn:'nop', ops:'' });
  assert.equal((await retry).mn[0], 'nop');
  b.resetCache();
  paint();
  assert.equal(chunks().length, 3);
});

test('REG-OPEN-ACK: a lost acknowledgment rejects and rolls back without a leaked RPC', async t => {
  const { b, platform } = fixture(t);
  t.mock.timers.enable({ apis:['setTimeout'] });
  platform.postMessage = m => platform.sent.push(m);
  const open = observe(b.open({ size:8 }));
  const parse = platform.sent.find(m => m.t === 'open');
  platform.reply(parse, { formatId:'elf' });
  await tick();
  t.mock.timers.tick(10001);
  assert.equal((await open).error?.name, 'AbortError');
  assert.equal(b.pending.size, 0);
  assert.equal(b.file, null);
  assert.deepEqual(outcomes(platform, parse.epoch), ['commit', 'rollback']);
});

test('REG-LISTING-SESSION: resolved listing replies cannot cross the start of a new open', async t => {
  const { b, legacy, platform } = fixture(t);
  const fetched = observe(b.fetchChunk('raw', 0, false));
  b.request('raw', 1, true);
  for (const m of legacy.sent.filter(m => m.t === 'chunk')) legacy.reply(m, { bytes:Uint8Array.of(0xaa), rows:1 });
  const failed = assert.rejects(b.open(Uint8Array.of(0x7f,0x45,0x4c,0x46)), /bad file/);
  platform.fail(platform.sent.find(m => m.t === 'open'), 'bad file');
  await failed;
  assert.equal((await fetched).error?.stale, true);
  assert.equal(b.peek('raw', 0, false), undefined);
  assert.equal(b.peek('raw', 1, false), undefined);
  assert.equal(b.inflight.size, 0);
});

test('REG-DECODE-PORT: only the port that accepted the file can serve mapped bytes', async t => {
  const { b, platform } = fixture(t);
  const file = { size:8 };
  const accept = async port => {
    const open = b.open(file);
    port.reply(port.sent.findLast(m => m.t === 'open'), { formatId:'elf' });
    await open;
  };
  await accept(platform);
  b.platformWorker = null;
  const gate = Promise.withResolvers();
  b.probeArchitectures = () => gate.promise;
  b._disassembleBytes = async bytes => ({ instructions:[{ byte:bytes[0] }] });
  const pending = observe(b.disassembleAt(0n));
  const other = b.platformWorker = new WorkerPort();
  const post = other.postMessage.bind(other);
  other.postMessage = m => {
    post(m);
    if (m.t === 'readAt') other.reply(m, { found:true, bytes:Uint8Array.of(0xcc) });
  };
  gate.resolve({ support:{ arm64:true } });
  assert.equal((await pending).error?.stale, true);
  await assert.rejects(b.disassembleAt(0n), { stale:true });
  assert.equal(other.sent.some(m => m.t === 'readAt'), false);
  await accept(other);
  assert.equal((await b.disassembleAt(0n)).instructions[0].byte, 0xcc);
});

async function fixedViewer(backend) {
  const { CodeViewer } = await import('../js/viewer.js');
  return Object.assign(Object.create(CodeViewer.prototype), {
    backend, region:{ id:'text', vmAddr:0n }, totalRows:1, totalRowsBig:1n,
    baseRow:0, rowH:16, mode:'asm', pool:[{}],
    _paintBase(el, row, top, address, bytes, mnemonic, operands) {
      this.painted = { mnemonic, operands };
    },
  });
}

for (const outcome of ['success','failure']) test('REG-HEX-TO-ASM: cold hex failure allows one visible decode, then ' + outcome, async t => {
  const { b, legacy } = fixture(t);
  const viewer = await fixedViewer(b);
  const modes = () => legacy.sent.filter(m => m.t === 'chunk').map(m => m.wantAsm);
  const paint = mode => { viewer.mode = mode; viewer._renderFixed(0, 1); };
  b.onChunk = () => paint(viewer.mode);
  paint('hex');
  legacy.fail(legacy.sent[0], 'hex read failed');
  await tick();
  paint('hex');
  b.request('text', 0, false);
  assert.deepEqual(modes(), [false]);
  paint('asm');
  paint('asm');
  assert.deepEqual(modes(), [false,true]);
  assert.equal(viewer.painted.mnemonic, '…');
  assert.equal(viewer.rowData(0).operands, null);
  if (outcome === 'success') {
    legacy.reply(legacy.sent[1], { bytes:Uint8Array.of(0x1f,0x20,0x03,0xd5), rows:1, mn:'nop', ops:'' });
  } else {
    legacy.fail(legacy.sent[1], 'decoder offline');
  }
  await tick();
  for (const mode of ['hex','asm','hex','asm']) {
    paint(mode);
    b.request('text', 0, mode === 'asm');
  }
  assert.deepEqual(modes(), [false,true]);
  assert.equal(b.inflight.size, 0);
  assert.deepEqual(viewer.painted, outcome === 'success'
    ? { mnemonic:'nop', operands:'' } : { mnemonic:'???', operands:'decoder offline' });
});

test('REG-HEX-TO-ASM: failed hex recovery cannot erase the prior decode error', async t => {
  const { b, legacy } = fixture(t);
  const viewer = await fixedViewer(b);
  const paint = mode => { viewer.mode = mode; viewer._renderFixed(0, 1); };
  paint('asm');
  legacy.fail(legacy.sent[0], 'decoder offline');
  await tick();
  paint('hex');
  legacy.fail(legacy.sent[1], 'hex read failed');
  await tick();
  paint('hex');
  paint('asm');
  assert.deepEqual(legacy.sent.map(m => m.wantAsm), [true,false]);
  assert.deepEqual(viewer.painted, { mnemonic:'???', operands:'decoder offline' });
  assert.equal(viewer.rowData(0).operands, 'decoder offline');
  const retry = b.fetchChunk('text', 0, false);
  assert.deepEqual(legacy.sent.map(m => m.wantAsm), [true,false,false]);
  legacy.reply(legacy.sent[2], { bytes:Uint8Array.of(0x11), rows:1 });
  assert.equal((await retry).bytes[0], 0x11);
  paint('hex');
  paint('asm');
  assert.equal(viewer.rowData(0).operands, 'decoder offline');
  assert.equal(legacy.sent.length, 3);
});

test('REG-HEX-RECOVERY: cold assembly failure allows a single hex load and keeps assembly settled', async t => {
  const { CodeViewer } = await import('../js/viewer.js');
  const { b, legacy } = fixture(t);
  const chunks = () => legacy.sent.filter(m => m.t === 'chunk');
  const paint = wantAsm => CodeViewer.prototype._renderFixed.call({
    backend:b, region:{ id:'text' }, wantAsm:() => wantAsm, totalRows:1, pool:[{}],
    baseRow:0, rowH:16, _paintFixedRow() {},
  }, 0, 1);
  paint(true);
  legacy.fail(chunks()[0], 'decoder offline');
  await tick();
  paint(true);
  assert.equal(chunks().length, 1);
  paint(false);
  paint(false);
  assert.deepEqual(chunks().map(m => m.wantAsm), [true,false]);
  paint(true);
  legacy.reply(chunks()[1], { bytes:Uint8Array.of(0x11), rows:1 });
  await tick();
  paint(true);
  paint(false);
  assert.equal(chunks().length, 2);
  assert.equal(b.peek('text', 0, false).bytes[0], 0x11);
  assert.equal(b.peek('text', 0, false).error, 'decoder offline');
});

for (const stage of ['open','setRegions']) test('REG-BRIDGE-LOSS: fatal during optional ' + stage + ' preserves the platform file', async t => {
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const key = 'backend:arm64-bridge-init', before = getFallbackCount(key);
  const { b, legacy, platform } = fixture(t);
  const opening = b.open({ size:8 });
  const parse = platform.sent.find(m => m.t === 'open');
  platform.reply(parse, { formatId:'elf', capability:{ architecture:'arm64' } });
  await tick();
  if (stage === 'setRegions') {
    legacy.reply(legacy.sent.find(m => m.t === 'open'), {});
    await tick();
    assert.ok(legacy.sent.some(m => m.t === 'setRegions'));
  }
  legacy.emit({ t:'fatal', error:'legacy import failed' });
  const info = await opening;
  assert.equal(info.formatId, 'elf');
  assert.match(info.arm64BridgeError, /legacy import failed/);
  assert.ok(info.warnings.includes(info.arm64BridgeError));
  assert.equal(getFallbackCount(key) - before, 1);
  assert.equal(b.arm64Bridge, false);
  assert.deepEqual(outcomes(platform, parse.epoch), ['commit']);
  assert.deepEqual(outcomes(legacy, parse.epoch), ['rollback']);
  assert.equal(b.pending.size, 0);
});

for (const order of ['before', 'after', 'both']) for (const event of ['fatal', 'messageerror', 'detach']) {
  test('REG-BRIDGE-COMMIT: optional ' + event + ' at commit (' + order + ') keeps the platform descriptor', async t => {
    const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
    const key = 'backend:arm64-bridge-init', before = getFallbackCount(key);
    const { b, platform, legacy } = fixture(t);
    const fatal = [];
    b.onFatal = message => fatal.push(message);
    for (const port of [platform, legacy]) port.postMessage = m => port.sent.push(m);
    const accepted = { size:8 };
    const opening = observe(b.open(accepted));
    platform.reply(platform.sent.find(m => m.t === 'open'), { formatId:'elf', capability:{ architecture:'arm64' } });
    await tick();
    const stage = legacy.sent.find(m => m.t === 'open');
    legacy.reply(stage, {});
    await tick();
    legacy.reply(legacy.sent.find(m => m.t === 'setRegions'), { ok:true });
    await tick();
    const ack = port => {
      const request = port.sent.find(m => m.openOutcome === 'commit');
      port.reply(request, { openRequestId:request.openRequestId });
    };
    if (order !== 'before') { ack(legacy); await tick(); }
    if (order === 'both') ack(platform);
    if (event === 'fatal') legacy.emit({ t:'fatal', error:'legacy import failed' });
    else if (event === 'messageerror') legacy.onmessageerror({ message:'legacy import failed' });
    else b.legacyWorker = null;
    if (order !== 'both') {
      await tick();
      assert.equal(b.file, null);
      ack(platform);
    }
    const result = await opening;
    assert.ifError(result.error);
    assert.equal(b.file, accepted);
    assert.equal(b.arm64Bridge, false);
    assert.deepEqual(fatal, []);
    assert.match(result.value.arm64BridgeError, event === 'detach' ? /disconnect|replaced/ : /legacy import failed/);
    assert.ok(result.value.warnings.includes(result.value.arm64BridgeError));
    assert.equal(getFallbackCount(key) - before, 1);
    assert.deepEqual(outcomes(legacy, stage.epoch), ['commit','rollback']);
    assert.deepEqual(outcomes(platform, stage.epoch), ['commit']);
    assert.equal(b.pending.size, 0);
  });
}

test('REG-DECODE-MERGE: a late visible decode failure preserves a concurrent successful listing', async t => {
  const { b, legacy } = fixture(t);
  const chunks = () => legacy.sent.filter(m => m.t === 'chunk');
  const paint = () => b.request('text', 0, true);
  paint();
  const fetch = b.fetchChunk('text', 0, true);
  assert.deepEqual(chunks().map(m => m.wantAsm), [true,true]);
  const bytes = Uint8Array.of(0x1f,0x20,0x03,0xd5);
  legacy.reply(chunks()[1], { bytes, rows:1, mn:'nop', ops:'' });
  const listing = await fetch;
  assert.deepEqual(listing.mn, ['nop']);
  b.onChunk = paint;
  legacy.fail(chunks()[0], 'decoder offline');
  await tick();
  assert.equal(b.peek('text', 0, true), listing);
  assert.equal(b.peek('text', 0, false).error, undefined);
  assert.deepEqual(listing.bytes, bytes);
  const viewer = await fixedViewer(b);
  viewer._renderFixed(0, 1);
  assert.deepEqual(viewer.painted, { mnemonic:'nop', operands:'' });
  const details = viewer.rowData(0);
  assert.equal(details.mnemonic, 'nop');
  assert.equal(details.operands, '');
  assert.deepEqual(listing.ops, ['']);
  paint();
  assert.equal(chunks().length, 2);
  assert.equal(b.inflight.size, 0);
});

for (const queued of [false,true]) for (const failed of [false,true]) {
  test('REG-HEX-MERGE: late ' + (queued ? 'queued' : 'explicit') + ' hex ' + (failed ? 'failure' : 'reply') + ' keeps the successful decode', async t => {
    const { b, legacy } = fixture(t);
    const chunks = () => legacy.sent.filter(m => m.t === 'chunk');
    b.request('text', 0, true);
    legacy.fail(chunks()[0], 'decoder offline');
    await tick();
    const retry = b.fetchChunk('text', 0, true);
    const hex = queued ? b.request('text', 0, false) : observe(b.fetchChunk('text', 0, false));
    assert.deepEqual(chunks().map(m => m.wantAsm), [true,true,false]);
    const bytes = Uint8Array.of(1,2,3,4);
    legacy.reply(chunks()[1], { bytes, rows:1, mn:'nop', ops:'operand' });
    await retry;
    if (failed) legacy.fail(chunks()[2], 'read failed');
    else legacy.reply(chunks()[2], { bytes, rows:1 });
    if (!queued) {
      const result = await hex;
      if (failed) assert.match(result.error.message, /read failed/);
      else assert.equal(result.value.error, undefined);
    }
    await tick();
    const entry = b.peek('text', 0, false);
    assert.equal(entry.error, undefined);
    assert.deepEqual(entry.mn, ['nop']);
    assert.deepEqual(entry.ops, ['operand']);
    assert.deepEqual(entry.bytes, bytes);
    b.request('text', 0, true);
    assert.equal(chunks().length, 3);
  });
}

for (const [scenario, regression = 'REG-BRIDGE-TIMEOUT'] of [
  ['optional ELF'], ['optional ELF with later platform ack'], ['required Mach-O'],
  ['optional ELF with later fatal', 'REG-LATE-BRIDGE-ERROR'],
]) test(regression + ': missing legacy ack for ' + scenario, async t => {
  const lateError = scenario.endsWith('fatal');
  const optional = scenario.startsWith('optional');
  const later = scenario.includes('later');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const key = 'backend:arm64-bridge-init', before = getFallbackCount(key);
  const { b, platform, legacy } = fixture(t);
  const fatal = [];
  b.onFatal = message => fatal.push(message);
  t.mock.timers.enable({ apis:['setTimeout'] });
  legacy.postMessage = m => legacy.sent.push(m);
  if (later) platform.postMessage = message => {
    platform.sent.push(message);
    // Start the platform timer 1 ms after the legacy timer.
    if (message.openOutcome === 'commit') t.mock.timers.tick(1);
  };
  const accepted = { size:8 };
  const open = observe(b.open(accepted));
  const parse = platform.sent.find(m => m.t === 'open');
  platform.reply(parse, { formatId:optional ? 'elf' : 'macho', capability:{ architecture:'arm64' } });
  await tick();
  const stage = legacy.sent.find(m => m.t === 'open');
  legacy.reply(stage, { slices:[] });
  await tick();
  if (optional) {
    legacy.reply(legacy.sent.find(m => m.t === 'setRegions'), { ok:true });
    await tick();
  }
  const commit = legacy.sent.find(m => m.openOutcome === 'commit');
  assert.equal(commit.openRequestId, stage.id);
  assert.deepEqual(outcomes(platform, parse.epoch), ['commit']);
  t.mock.timers.tick(later ? 9998 : 9999);
  assert.equal(b.file, null);
  t.mock.timers.tick(1);
  if (later) {
    await tick();
    assert.equal(b.file, null);
    assert.deepEqual(outcomes(legacy, stage.epoch), ['commit','rollback']);
    if (lateError) legacy.emit({ t:'fatal', error:'late legacy crash' });
    const ack = platform.sent.find(m => m.openOutcome === 'commit');
    platform.reply(ack, { openRequestId:parse.id });
  }
  const result = await open;
  if (optional) {
    assert.ifError(result.error);
    assert.equal(b.file, accepted);
    assert.equal(b.arm64Bridge, false);
    assert.match(result.value.arm64BridgeError, /legacy.*commit.*timed out/i);
    assert.ok(result.value.warnings.includes(result.value.arm64BridgeError));
    assert.equal(getFallbackCount(key) - before, 1);
    assert.deepEqual(outcomes(platform, parse.epoch), ['commit']);
  } else {
    assert.equal(result.error?.name, 'AbortError');
    assert.match(result.error.message, /legacy.*commit.*timed out/i);
    assert.equal(b.file, null);
    assert.deepEqual(outcomes(platform, parse.epoch), ['commit','rollback']);
  }
  assert.deepEqual(outcomes(legacy, stage.epoch), ['commit','rollback']);
  assert.equal(legacy.sent.find(m => m.openOutcome === 'rollback').openRequestId, stage.id);
  assert.deepEqual(fatal, []);
  assert.equal(legacy.sent.some(m => m.t === 'releaseOpen'), false);
  assert.equal(b.pending.size, 0);
  legacy.reply(commit, { openRequestId:stage.id });
  assert.equal(b.arm64Bridge, false);
});

for (const outcome of ['commit','rollback','superseded']) {
  test('REG-OPEN-PURGE: iPad cleanup requested during parse waits for ' + outcome, async t => {
    const b = new Backend({ navigator:{ userAgent:'iPad', maxTouchPoints:5 } });
    const platform = b.platformWorker = new WorkerPort();
    t.after(() => b.dispose());
    assert.ok(b.memoryProfile);
    const first = b.open({ size:8 });
    platform.reply(platform.sent.find(m => m.t === 'open'), { formatId:'elf' });
    await first;
    const prior = b.transportEpoch;
    platform.postMessage = m => platform.sent.push(m);
    const purges = () => platform.sent.filter(m => m.t === 'cleanupMemory');
    const start = () => observe(b.open(Uint8Array.of(0x7f,0x45,0x4c,0x46)));
    let opening = start();
    const cleanup = b.cleanupMemory();
    const waited = observe(cleanup);
    assert.equal(cleanup.requestId, null);
    assert.equal(b.cleanupMemory(), cleanup);
    assert.equal(purges().length, 0);
    if (outcome === 'superseded') {
      const stale = opening;
      opening = start();
      assert.equal((await stale).error.stale, true);
    }
    const parse = platform.sent.findLast(m => m.t === 'open');
    if (outcome === 'rollback') {
      platform.fail(parse, 'invalid ELF');
      assert.match((await opening).error.message, /invalid ELF/);
    } else {
      platform.reply(parse, { formatId:'elf' });
      await tick();
      assert.equal(purges().length, 0);
      const ack = platform.sent.findLast(m => m.openOutcome === 'commit');
      assert.equal(ack.openRequestId, parse.id);
      platform.reply(ack, { openRequestId:parse.id });
      assert.ifError((await opening).error);
    }
    assert.equal(purges().length, 1);
    const purge = purges()[0];
    assert.equal(purge.epoch, outcome === 'rollback' ? prior : parse.epoch);
    platform.reply(purge, { bytesCached:0 });
    assert.deepEqual(await waited, { value:{ bytesCached:0 } });
    assert.equal(b.pending.size, 0);
    assert.equal(b._platformPurgeDeferred, null);
  });
}
