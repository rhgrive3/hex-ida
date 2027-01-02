import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Exercise the shipped classic-worker entry, including its late overrides.
// Only the external engine is replaced; file reads and dispatch run normally.
function worker(globals = {}) {
  const replies = [];
  const url = new URL('../js/worker.js', import.meta.url);
  const ctx = vm.createContext({
    URL, TextDecoder, TextEncoder, console, setTimeout, clearTimeout,
    location: { href: url.href },
    postMessage(message) { replies.push(message); },
    importScripts(...paths) {
      for (const path of paths) {
        if (path === '../capstone.js') continue;
        vm.runInContext(readFileSync(new URL(path, url), 'utf8'), ctx, { filename: path });
      }
    },
    ...globals,
  });
  ctx.self = ctx;
  ctx.importScripts('./worker.js');
  const send = data => ctx.onmessage({ data });
  async function request(data) {
    const start = replies.length;
    await send(data);
    const matches = replies.slice(start).filter(m => m.id === data.id && (m.t === 'ok' || m.t === 'err'));
    assert.equal(matches.length, 1, 'expected one terminal response for ' + data.id);
    return matches[0];
  }
  return { ctx, replies, request, send };
}

const file = text => new Blob([text]);
const open = (id, epoch, text) => ({ t: 'open', id, epoch, file: file(text) });
const chunk = (id, epoch, index = 0) => ({ t: 'chunk', id, epoch, regionId: 'raw', chunk: index });
function checkText(reply, text, epoch) {
  assert.equal(reply.t, 'ok', reply.error);
  assert.equal(reply.epoch, epoch);
  assert.equal(new TextDecoder().decode(reply.result.bytes), text);
}

test('queued cancellation stops work before the first side effect', async () => {
  let starts = 0;
  const { request, send } = worker({ MCapstone: async () => { starts++; throw new Error('unexpected init'); } });
  const pending = request({ t: 'probe', epoch: 0, id: 1 });
  await send({ t: 'cancel', epoch: 0, requestId: 1 });
  const result = await pending;
  assert.equal(starts, 0);
  // Both the earlier cancelled payload and the current error settle the request.
  assert.ok(result.result?.cancelled || /cancelled/.test(result.error));
});

test('cancel and cancelSearch before activation skip the handler and do not poison a reused key', async () => {
  for (const type of ['cancel', 'cancelSearch']) {
    const { request, send } = worker();
    await request(open(1, 7, 'first'));
    const pending = request(chunk(2, 7));
    await send({ t: type, epoch: 7, requestId: 2 });
    const skipped = await pending;
    assert.match(skipped.error, /cancelled/);
    checkText(await request(chunk(2, 7)), 'first', 7);
    checkText(await request(chunk(3)), 'first', 7);
  }
});

test('implicit epoch on open propagates through both the response and the next request', async () => {
  const { request } = worker();
  await request(open(1, 7, 'first'));
  const reply = await request({ t: 'open', id: 2, file: file('replacement') });
  assert.equal(reply.epoch, 7);
  checkText(await request(chunk(3, 7)), 'replacement', 7);
});

test('an open older than the latest admitted epoch cannot supersede a pending open', async () => {
  const { request } = worker();
  const live = request(open(1, 8, 'live'));
  const stale = request(open(2, 7, 'late'));
  assert.equal((await live).t, 'ok');
  assert.match((await stale).error, /Stale/);
  checkText(await request(chunk(3, 8)), 'live', 8);
});

test('failed replacement restores the previous file and its epoch; retry can take ownership', async () => {
  const { request } = worker();
  await request(open(1, 4, 'old'));
  assert.match((await request(open(2, 5, ''))).error, /empty/);
  checkText(await request(chunk(3, 4)), 'old', 4);
  assert.match((await request(chunk(4, 5))).error, /Stale/);
  await request(open(5, 5, 'new'));
  checkText(await request(chunk(6, 5)), 'new', 5);
});

test('a skipped intermediate open is not a valid rollback epoch', async () => {
  const { request } = worker();
  await request(open(1, 2, 'old'));
  const skipped = request(open(2, 3, 'not opened'));
  const failed = request(open(3, 4, ''));
  assert.match((await skipped).error, /Stale/);
  assert.match((await failed).error, /empty/);
  checkText(await request(chunk(4, 2)), 'old', 2);
});

test('a cancelled queued replacement cannot strand the prior file or consume a future retry', async () => {
  const { request, send } = worker();
  await request(open(1, 4, 'first'));
  const cancelled = request(open(2, 5, 'ignored'));
  await send({ t: 'cancel', epoch: 5, requestId: 2 });
  assert.match((await cancelled).error, /cancelled/);
  checkText(await request(chunk(3, 4)), 'first', 4);
  await request(open(2, 5, 'retry'));
  checkText(await request(chunk(4, 5)), 'retry', 5);
});

test('an older failure does not undo a later open, including same-epoch retries', async () => {
  for (const retryEpoch of [4, 5]) {
    const { request } = worker();
    const failed = request(open(1, 4, ''));
    const valid = request(open(2, retryEpoch, 'ok'));
    assert.equal((await failed).t, 'err');
    assert.equal((await valid).t, 'ok');
    checkText(await request(chunk(3, retryEpoch)), 'ok', retryEpoch);
  }
});

test('epoch-less requests retain the current transport identity; invalid requests settle', async () => {
  const { request } = worker();
  await request(open(1, 9, 'nine'));
  checkText(await request(chunk(2, null)), 'nine', 9);
  checkText(await request(chunk(3)), 'nine', 9);
  for (const epoch of [-1, 0.25, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.match((await request(open(4, epoch, 'bad'))).error, /Invalid analysis request epoch/);
  }
  assert.match((await request({ id: 5, epoch: 9 })).error, /Invalid request/);
  checkText(await request(chunk(6, 9)), 'nine', 9);
});

test('a transient engine startup failure can be retried', async () => {
  let starts = 0;
  const { request } = worker({ MCapstone: async () => {
    if (++starts === 1) throw new Error('temporarily unavailable');
    return { _malloc: () => 4, ccall: () => 0, getValue: () => 1 };
  } });
  assert.match((await request({ t: 'probe', epoch: 0, id: 1 })).error, /failed to load/);
  assert.equal((await request({ t: 'probe', epoch: 0, id: 2 })).result.ok, true);
  assert.equal(starts, 2);
});

test('an active request keeps ownership across a duplicate and engine initialization retries after failure', async () => {
  let attempts = 0;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { request, send, replies } = worker({ MCapstone: async () => {
    if (++attempts === 1) {
      started.resolve();
      await gate.promise;
      throw new Error('busy');
    }
    return { _malloc: () => 4, ccall: () => 0, getValue: () => 1 };
  } });
  const probe = { t: 'probe', id: 1, epoch: 0 };
  const first = send(probe);
  await started.promise;
  try {
    for (let i = 0; i < 2; i++) {
      const duplicate = send(probe);
      // Do not await a duplicate that incorrectly joins the blocked first call.
      await new Promise(resolve => setImmediate(resolve));
      assert.match(replies[i]?.error, /Duplicate/);
      await duplicate;
    }
  } finally {
    gate.resolve();
  }
  await first;
  assert.match(replies.at(-1).error, /failed to load/);
  assert.equal((await request(probe)).result.ok, true);
  assert.equal(attempts, 2);
});

test('a failed asynchronous read restores the committed bytes and does not promote a queued request', async () => {
  const { request } = worker();
  await request(open(1, 2, 'committed'));
  const reading = Promise.withResolvers();
  const io = Promise.withResolvers();
  const broken = { size: 4, slice() { return { arrayBuffer() { reading.resolve(); return io.promise; } }; } };
  const replace = request({ t: 'open', file: broken, id: 2, epoch: 3 });
  await reading.promise;
  const pending = request(chunk(3, 3));
  io.reject(new Error('read failed'));
  assert.match((await replace).error, /read failed/);
  assert.match((await pending).error, /Stale/);
  checkText(await request(chunk(4, 2)), 'committed', 2);
});

test('invalid file and chunk inputs never displace the existing file or read an adjacent chunk', async () => {
  const { request, ctx } = worker();
  await request(open(1, 2, 'hello'));
  for (const size of [-1, NaN, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const result = await request({ t: 'open', id: 2, epoch: 3, file: { size } });
    assert.match(result.error, /Invalid file size/);
  }
  for (const index of [-1, -1n, 0.5]) {
    assert.match((await request(chunk(3, 2, index))).error, /Invalid chunk index/);
  }
  assert.equal((await vm.runInContext('readRange(0, Infinity)', ctx)).length, 0);
  await assert.rejects(vm.runInContext('readRange(-1, 1)', ctx), /read offset/);
  await assert.rejects(vm.runInContext('getBlock(-1)', ctx), /block index/);
  checkText(await request(chunk(4, 2, 0n)), 'hello', 2);
});

test('viewer search rounds offsets down and treats omitted masks as exact for short and long text bytes', async () => {
  const { request } = worker();
  await request(open(1, 2, 'HI HI THERE'));
  const search = hex => request({ t: 'search', regionId: 'raw', id: 2, requestId: 2, epoch: 2, kind: 'hex', from: 1.5, hex });
  for (const bytes of [[72, 73], [72, 73, 32]]) {
    const result = await search({ bytes });
    assert.equal(result.t, 'ok', result.error);
    assert.deepEqual(Array.from(result.result.results, m => m.byteOff), [3]);
  }
  const wildcard = await search({ bytes: Uint8Array.of(72, 0), mask: Uint8Array.of(255, 0) });
  assert.deepEqual(Array.from(wildcard.result.results, m => m.byteOff), [3, 7]);
  assert.match((await search({})).error, /Enter a hex pattern/);
  assert.match((await search({ bytes: [72, 73], mask: [255] })).error, /Invalid hex pattern mask/);
});

test('when the WASM worker reports a transient failure, local fallback still succeeds if telemetry also fails', async () => {
  const calls = [];
  const warnings = [];
  let disposed = 0;
  const { request } = worker({
    console: { warn: (...args) => warnings.push(args.join(' ')) },
    __HEX_ENGINE_BRIDGE__: {
      wasmCreateArm64ProgramScanSession() {
        return { scanChunk() { throw new Error('busy'); }, dispose() { disposed++; } };
      },
      recordFallback(reason) { calls.push(reason); throw new Error('telemetry offline'); },
    },
  });
  await request(open(1, 2, 'test'));
  const reply = await request({ t: 'scanProgram', id: 2, requestId: 2, epoch: 2, regionId: 'raw' });
  assert.equal(reply.t, 'ok', reply.error);
  assert.equal(reply.result.wasmFallback, true);
  assert.equal(reply.result.wasmFallbackReason, 'busy');
  assert.equal(reply.result.words, 1);
  assert.deepEqual(calls, ['program_scan:scan_chunk_failed']);
  assert.equal(disposed, 1);
  assert.ok(warnings.some(line => line.includes('busy')));
});

test('a successful active open owns the file when its queued successor fails or is cancelled', async () => {
  for (const cancel of [false, true]) {
    const { request, send, ctx } = worker();
    await request(open(1, 2, 'old'));
    const started = Promise.withResolvers(), io = Promise.withResolvers();
    const file = { size: 4, slice() { return { arrayBuffer() { started.resolve(); return io.promise; } }; } };
    const middle = request({ t: 'open', id: 2, epoch: 3, file });
    await started.promise;
    const newest = request(open(3, 4, cancel ? 'skipped' : ''));
    if (cancel) await send({ t: 'cancel', requestId: 3, epoch: 4 });
    io.resolve(new TextEncoder().encode('live').buffer);
    assert.equal((await middle).t, 'ok');
    assert.match((await newest).error, cancel ? /cancelled/ : /empty/);
    assert.equal(vm.runInContext('committedEpoch', ctx), 3);
    assert.equal(vm.runInContext('file', ctx), file);
    checkText(await request(chunk(4, 3)), 'live', 3);
    assert.match((await request(chunk(4, 2))).error, /Stale/);
    assert.equal((await request(open(3, 4, 'retry'))).t, 'ok');
    checkText(await request(chunk(5, 4)), 'retry', 4);
  }
});

test('superseded parent replacement and failed or cancelled successor restore the parent and worker together', async () => {
  const { Backend } = await import('../js/backend.js');
  for (const cancel of [false, true]) {
    const backend = new Backend();
    const queued = Promise.withResolvers();
    const platform = {
      postMessage(m) {
        if (m.t === 'open') queueMicrotask(() => platform.onmessage({ data: { ...m, t: 'err', error: 'unsupported' } }));
      },
      terminate() {},
    };
    const legacy = {
      postMessage(m) {
        void send(m);
        if (m.t === 'open' && m.file === last) queued.resolve(m);
      },
      terminate() {},
    };
    const { send, ctx } = worker({ postMessage(data) { legacy.onmessage({ data }); } });
    backend.legacyWorker = legacy;
    backend.platformWorker = platform;
    const first = file('OLD'), last = file(cancel ? 'C' : '');
    await backend.open(first);
    const epoch = backend.transportEpoch;
    const started = Promise.withResolvers(), io = Promise.withResolvers();
    const middle = { size: 3, slice() { return { arrayBuffer() { started.resolve(); return io.promise; } }; } };
    const stale = assert.rejects(backend.open(middle), error => error.stale === true);
    await started.promise;
    const failed = assert.rejects(backend.open(last), cancel ? /cancelled/i : /empty/);
    const request = await queued.promise;
    if (cancel) assert.equal(backend.cancel(request.id), true);
    io.resolve(new TextEncoder().encode('MID').buffer);
    await Promise.all([stale, failed]);
    const bytes = await backend.call('chunk', { regionId: 'raw', chunk: 0 });
    assert.equal(backend.file, first);
    assert.equal(new TextDecoder().decode(bytes.bytes), 'OLD');
    assert.equal(backend.transportEpoch, epoch);
    assert.equal(vm.runInContext('committedEpoch', ctx), epoch);
    assert.equal(vm.runInContext('file', ctx), first);
    backend.dispose();
  }
});

test('a rejected paired open restores both real workers, including replies already in transit', async (t) => {
  const { Backend } = await import('../js/backend.js');
  const oldSelf = globalThis.self;
  t.after(() => { if (oldSelf === undefined) delete globalThis.self; else globalThis.self = oldSelf; });
  const elf = marker => {
    const bytes = new Uint8Array(128), view = new DataView(bytes.buffer);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
    view.setUint16(16, 2, true);
    view.setUint16(18, 183, true);
    view.setUint32(20, 1, true);
    view.setUint16(52, 64, true);
    bytes[64] = marker;
    return new Blob([bytes]);
  };
  for (const cancel of [false, true]) {
    const backend = new Backend();
    const first = elf(11), middle = elf(22), last = cancel ? elf(33) : file('');
    const ready = Promise.withResolvers();
    let rejectCommit = null;
    let heldId, heldReply;
    const legacy = {
      postMessage(data) {
        if (rejectCommit === 'legacy' && data.openOutcome === 'commit') throw new Error('legacy commit failed');
        if (data.t === 'open' && data.file === middle) heldId = data.id;
        void send(data);
      },
      terminate() {},
    };
    const { send } = worker({ postMessage(data) {
      if (data.id === heldId && data.t === 'ok') {
        heldReply = data;
        ready.resolve();
      } else legacy.onmessage({ data });
    } });
    const platform = {
      postMessage(data) {
        if (rejectCommit === 'platform' && data.openOutcome === 'commit') throw new Error('platform commit failed');
        void scope.onmessage({ data });
        if (cancel && data.t === 'open' && data.file === last) backend.cancel(data.id);
      },
      terminate() {},
    };
    const scope = globalThis.self = { postMessage(data) { platform.onmessage({ data }); } };
    await import('../js/platform/worker.js?rollback=' + cancel);
    backend.platformWorker = platform;
    backend.legacyWorker = legacy;
    const info = await backend.open(first);
    assert.equal(backend.arm64Bridge, true);
    const epoch = backend.transportEpoch;
    const stale = assert.rejects(backend.open(middle), error => error.stale === true);
    await ready.promise;
    await assert.rejects(backend.open(last), cancel ? { name: 'AbortError' } : /empty/);
    await stale;
    legacy.onmessage({ data: heldReply });
    assert.equal(backend.file, first);
    assert.equal(backend.transportEpoch, epoch);
    for (const name of ['legacy', 'platform']) {
      const reply = await backend._callTo(name, 'chunk', { regionId: info.raw.id, chunk: 0 });
      assert.equal(reply.bytes[64], 11, name + ' must restore the original bytes');
    }
    // REG-OPEN-ACK: a successful peer must still be able to restore
    // the accepted 0x0b byte when the other commit cannot be sent.
    for (rejectCommit of ['platform', 'legacy']) {
      await assert.rejects(backend.open(elf(55)), /commit failed/);
      assert.equal(backend.file, first);
      assert.equal(backend.transportEpoch, epoch);
      for (const name of ['legacy', 'platform']) {
        const restored = await backend._callTo(name, 'chunk', { regionId:info.raw.id, chunk:0 });
        assert.equal(restored.bytes[64], 11);
      }
    }
    rejectCommit = null;
    const replacement = elf(44);
    await backend.open(replacement);
    assert.equal(backend.file, replacement);
    for (const name of ['legacy', 'platform']) {
      const reply = await backend._callTo(name, 'chunk', { regionId: info.raw.id, chunk: 0 });
      assert.equal(reply.bytes[64], 44, name + ' must adopt the replacement');
    }
    assert.equal(backend.pending.size, 0);
    backend.dispose();
  }
});

function listingElf(marker) {
  const bytes = new Uint8Array(128), view = new DataView(bytes.buffer);
  bytes.set([0x7f,0x45,0x4c,0x46,2,1,1]);
  bytes[11] = marker;
  view.setUint16(16, 2, true);
  view.setUint16(18, 62, true);
  view.setUint32(20, 1, true);
  view.setUint16(52, 64, true);
  return new Blob([bytes]);
}

async function platformScope(t, postMessage) {
  const previous = globalThis.self;
  t.after(() => { if (previous === undefined) delete globalThis.self; else globalThis.self = previous; });
  const scope = globalThis.self = { postMessage };
  await import('../js/platform/worker.js?listing=' + encodeURIComponent(t.name));
  return scope;
}

test('REG-LISTING-SESSION: a rejected platform commit cannot cache staged 0x4c as accepted 0x11', async t => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  const held = Promise.withResolvers(), sent = [];
  let hold = false;
  const scope = await platformScope(t, data => {
    if (hold && data.t === 'ok' && data.result?.openRequestId != null) held.resolve(data);
    else platform.onmessage({ data });
  });
  const platform = backend.platformWorker = { postMessage(data) {
    sent.push(data);
    void scope.onmessage({ data });
  } };
  t.after(() => backend.dispose());
  const accepted = listingElf(0x11);
  await backend.open(accepted);
  hold = true;
  const failed = assert.rejects(backend.open(listingElf(0x4c)), /refused/);
  const ack = await held.promise;
  const fetched = await backend.fetchChunk('raw', 0, false).catch(error => error);
  backend.request('raw', 0, false);
  const direct = await backend.call('chunk', { regionId:'raw', chunk:0 }).catch(error => error);
  platform.onmessage({ data:{ ...ack, t:'err', error:'refused' } });
  await failed;
  assert.equal(backend.file, accepted);
  const restored = await backend.call('chunk', { regionId:'raw', chunk:0 });
  assert.equal(restored.bytes[11], 0x11);
  assert.equal(backend.peek('raw', 0, false), undefined);
  assert.equal(fetched.stale, true);
  assert.equal(direct.stale, true);
  assert.equal(sent.some(m => m.epoch === ack.epoch && m.t === 'chunk'), false);
  assert.equal((await backend.fetchChunk('raw', 0, false)).bytes[11], 0x11);
});

test('REG-PLATFORM-STAGE: late epoch 2 rollback cannot replace the standalone epoch 3 bytes', async t => {
  const replies = new Map();
  const scope = await platformScope(t, data => replies.set(data.id, data));
  const send = async data => {
    await scope.onmessage({ data });
    const reply = replies.get(data.id);
    assert.equal(reply?.t, 'ok', reply?.error);
    return reply.result;
  };
  for (const epoch of [1,2,3]) {
    await send({ t:'open', id:epoch, epoch, transactional:epoch === 2, file:listingElf(epoch * 0x11) });
  }
  const read = id => send({ t:'chunk', id, epoch:3, regionId:'raw', chunk:0 });
  assert.equal((await read(4)).bytes[11], 0x33);
  await scope.onmessage({ data:{ t:'cancel', epoch:2, openOutcome:'rollback' } });
  assert.equal((await read(5)).bytes[11], 0x33);
});

for (const valid of [false, true]) test('REG-PLATFORM-OWNER: same-epoch standalone successor ' + (valid ? 'succeeds' : 'fails'), async t => {
  const replies = new Map();
  const scope = await platformScope(t, data => replies.set(data.id, data));
  const send = async data => { await scope.onmessage({ data }); return replies.get(data.id); };
  await send({ t:'open', id:1, epoch:1, file:listingElf(0x11) });
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const staged = listingElf(0x22);
  const slice = staged.slice.bind(staged);
  staged.slice = (...args) => ({ async arrayBuffer() {
    started.resolve();
    await resume.promise;
    return slice(...args).arrayBuffer();
  } });
  const pending = send({ t:'open', id:2, epoch:2, transactional:true, file:staged });
  await started.promise;
  const successor = send({ t:'open', id:3, epoch:2, file:valid ? listingElf(0x33) : new Blob() });
  resume.resolve();
  const [obsolete, current] = await Promise.all([pending, successor]);
  assert.equal(current.t, valid ? 'ok' : 'err');
  if (valid) await send({ t:'cancel', openOutcome:'rollback', epoch:2, openRequestId:2 });
  const read = await send(chunk(4, valid ? 2 : 1));
  assert.equal(read.t, 'ok', read.error);
  assert.equal(read.result.bytes[11], valid ? 0x33 : 0x11);
  assert.equal(obsolete.t, 'err');
});

test('REG-PLATFORM-OWNER: rollback needs the exact staged request, even at a reused epoch', async t => {
  const replies = new Map();
  const scope = await platformScope(t, data => replies.set(data.id, data));
  const send = async data => { await scope.onmessage({ data }); return replies.get(data.id); };
  await send({ t:'open', id:1, epoch:1, file:listingElf(0x11) });
  await send({ t:'open', id:3, epoch:2, transactional:true, file:listingElf(0x33) });
  for (const openRequestId of [2, undefined]) {
    await send({ t:'cancel', openOutcome:'rollback', epoch:2, openRequestId });
    const read = await send(chunk(4, 2));
    assert.equal(read.t, 'ok', read.error);
    assert.equal(read.result.bytes[11], 0x33);
  }
  await send({ t:'cancel', openOutcome:'rollback', epoch:2, openRequestId:3 });
  assert.equal((await send(chunk(5, 1))).result.bytes[11], 0x11);
});

for (const when of ['before', 'after']) test('REG-PLATFORM-COMMIT: epoch-only commit ' + when + ' acknowledgment preserves the rollback snapshot', async t => {
  const replies = new Map();
  const scope = await platformScope(t, data => replies.set(data.id, data));
  const send = async data => { await scope.onmessage({ data }); return replies.get(data.id); };
  assert.equal((await send({ t:'open', id:1, epoch:1, file:listingElf(0x11) })).t, 'ok');
  assert.equal((await send({ t:'open', id:2, epoch:2, transactional:true, file:listingElf(0x22) })).t, 'ok');
  const commit = { t:'cancel', epoch:2, openOutcome:'commit' };
  if (when === 'before') await send(commit);
  const ack = await send({ ...commit, id:3, openRequestId:2 });
  assert.equal(ack.t, 'ok', ack.error);
  assert.equal(ack.result.openRequestId, 2);
  if (when === 'after') await send(commit);
  assert.equal((await send(chunk(4, 2))).result.bytes[11], 0x22);
  await send({ t:'cancel', epoch:2, openOutcome:'rollback', openRequestId:2 });
  const restored = await send(chunk(5, 1));
  assert.equal(restored.t, 'ok', restored.error);
  assert.equal(restored.result.bytes[11], 0x11);
});

test('REG-LEGACY-OWNER: epoch-2 rollback for id 12 cannot restore 0x11 over confirmed id 13', async () => {
  const { request, send } = worker();
  await request(open(11, 1, '\x11'));
  await request({ ...open(12, 2, '\x22'), transactional:true });
  await request({ ...open(13, 2, '\x33'), transactional:true });
  const ack = await request({ t:'cancel', id:14, epoch:2, openOutcome:'commit', openRequestId:13 });
  assert.equal(ack.result.openRequestId, 13);
  let id = 15;
  for (const [epoch,openRequestId] of [[2,12],[2,undefined],[1,13]]) {
    const read = request(chunk(id++, 2));
    await send({ t:'cancel', epoch, openOutcome:'rollback', openRequestId });
    checkText(await read, '\x33', 2);
  }
  await send({ t:'cancel', epoch:2, openOutcome:'commit' });
  await send({ t:'cancel', epoch:2, openOutcome:'rollback', openRequestId:13 });
  checkText(await request(chunk(id, 1)), '\x11', 1);
});

test('REG-LEGACY-OWNER: stale rollback must not cancel an in-flight same-epoch transactional successor', async () => {
  const { request, send } = worker();
  await request(open(11, 1, 'A'));
  await request({ ...open(12, 2, 'B'), transactional:true });
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const file = { size:4, slice:() => ({ arrayBuffer() { started.resolve(); return resume.promise; } }) };
  const opening = request({ t:'open', id:13, epoch:2, file, transactional:true });
  await started.promise;
  await send({ t:'cancel', epoch:2, openOutcome:'rollback', openRequestId:12 });
  resume.resolve(new TextEncoder().encode('CCCC').buffer);
  assert.equal((await opening).t, 'ok');
  checkText(await request(chunk(14, 2)), 'CCCC', 2);
  await send({ t:'cancel', epoch:2, requestId:13 });
  checkText(await request(chunk(15, 1)), 'A', 1);
});

for (const sizes of [[8], [4,8], [4,4], [0,4]]) test('REG-LEGACY-ROW-SIZE: reject ARM64 rows ' + sizes.join(',') + ' outside their input and free the result', async () => {
  const freed = [];
  let reads = 0;
  const { request } = worker({ MCapstone:async () => ({
    _malloc:() => 8, _free() {}, writeArrayToMemory() {},
    getValue:(_, type) => type === 'i16' ? sizes[reads++] : 32,
    UTF8ToString:() => 'nop',
    ccall(name, type, types, args) {
      if (name === 'cs_free') freed.push(Array.from(args));
      return name === 'cs_disasm' ? sizes.length : 0;
    },
  }) });
  await request(open(1, 1, sizes[1] === 8 ? '12345678' : '1234'));
  const reply = await request({ ...chunk(2, 1), wantAsm:true });
  assert.deepEqual(freed, [[32,sizes.length]]);
  assert.equal(reply.t, 'err');
  assert.match(reply.error, /invalid ARM64 instruction size/i);
});

test('REG-LEGACY-ZERO-COUNT: a four-byte decode with no ARM64 row reports its address', async () => {
  const { request } = worker({ MCapstone:async () => ({
    _malloc:() => 8, _free() {}, writeArrayToMemory() {},
    getValue:() => 32, ccall:() => 0,
  }) });
  await request(open(1, 1, '1234'));
  await request({ t:'setRegions', id:2, epoch:1, regions:[
    { id:'text', fileOffset:0n, vmAddr:0x1234n, size:4n },
  ] });
  const reply = await request({ ...chunk(3, 1), regionId:'text', wantAsm:true });
  assert.equal(reply.t, 'err');
  assert.match(reply.error, /arm64.*0x1234/i);
});

test('REG-OPEN-PURGE: after legacy-only Mach-O commit the real platform handler purges its accepted ELF epoch', async t => {
  const { Backend } = await import('../js/backend.js');
  const { makeMachO64Fixture } = await import('./universal-binary.mjs');
  const backend = new Backend({ navigator:{ userAgent:'iPad', maxTouchPoints:5 } });
  const replacement = new Blob([makeMachO64Fixture()]);
  const parseStarted = Promise.withResolvers(), purges = [];
  const scope = await platformScope(t, data => platform.onmessage({ data }));
  const platform = backend.platformWorker = { postMessage(data) {
    if (data.t === 'open' && data.file === replacement) {
      parseStarted.resolve(data);
      return;
    }
    if (data.t === 'cleanupMemory') purges.push(data);
    void scope.onmessage({ data });
  } };
  const { send } = worker({ postMessage:data => legacy.onmessage({ data }) });
  const legacy = backend.legacyWorker = { postMessage:data => { void send(data); } };
  t.after(() => backend.dispose());
  await backend.open(listingElf(0x11));
  assert.equal(backend.transportEpoch, 1);
  assert.ok((await backend.memoryStats()).bytesCached > 0);

  const opening = backend.open(replacement);
  const parse = await parseStarted.promise;
  const cleanup = backend.cleanupMemory();
  const result = cleanup.then(stats => ({ stats }), error => ({ error }));
  assert.equal(backend.cleanupMemory(), cleanup);
  assert.equal(purges.length, 0);
  // Fail only the platform parse. Both handlers retain their real commit
  // and rollback behavior, and the classic worker parses the intact Mach-O.
  await scope.onmessage({ data:{ ...parse, file:new Blob() } });
  const descriptor = await opening;
  assert.equal(descriptor.formatId, 'macho');
  assert.equal(descriptor.platform.compatibility, 'legacy-macho');
  assert.equal(backend.transportEpoch, 2);
  const { stats, error } = await result;
  assert.ifError(error);
  assert.equal(stats.bytesCached, 0);
  assert.deepEqual(purges.map(m => m.epoch), [1]);
  assert.equal(backend.pending.size, 0);

  // A direct purge follows the same platform owner. Reject an epoch-2
  // reply even though that is the generation of the active Mach-O.
  const direct = backend.cleanupMemory();
  const reply = { id:direct.requestId, t:'ok', epoch:1, result:{ bytesCached:99 } };
  backend._onMessage(reply, 'platform', {});
  backend._onMessage(reply, 'platform');
  assert.ok(backend.pending.has(direct.requestId));
  platform.onmessage({ data:{ ...reply, epoch:2 } });
  await assert.rejects(direct, { stale:true });
  // Even a real epoch-1 reply cannot cross the backend generation.
  const stale = backend.cleanupMemory();
  backend.analysisEpoch++;
  await assert.rejects(stale, { stale:true });
  assert.equal((await backend.cleanupMemory()).bytesCached, 0);
  await backend.open(listingElf(0x33));
  assert.equal((await backend.cleanupMemory()).bytesCached, 0);
  assert.deepEqual(purges.map(m => m.epoch), [1,1,1,1,3]);
});

// #10273: use the production dispatch, including the public data-in-code layer.
// Only the decoder's printable rows are synthetic.
test('instruction search accepts display spacing, preserves token boundaries and reuses only valid pages', async () => {
  const {ctx,request} = worker();
  const load = (epoch) => request(open(10, epoch, 'a'.repeat(4 * 1500)));
  await load(1);
  vm.runInContext(`
    cs = { M:{}, handle:1 };
    let calls = 0;
    disasm = bytes => {
      calls++;
      const n = bytes.length / 4;
      return { mn:Array(n).fill('add'), ops:Array(n).fill('w8, w8, #1') };
    };
  `,ctx);
  let id = 20;
  const search = async (query,from=0,epoch=1) => {
    const reply = await request({ t:'search', id:++id, requestId:id, epoch, regionId:'raw', kind:'asm', query, from });
    assert.equal(reply.t,'ok',reply.error);
    return reply.result;
  };
  const first = await search('ADD\t W8,W8, #1');
  assert.equal(first.results.length,1000);
  assert.equal(first.capped,true);
  assert.equal(first.results[0].text,'add w8, w8, #1');
  const calls = () => vm.runInContext('calls',ctx);
  const before = calls();
  assert.equal((await search('add w8 , w8 ,#1')).results.length,1000);
  assert.equal(calls(),before);
  // REG-ASM-COPY: pasted address, bytes, decimal/hex immediates and annotations.
  assert.equal((await search('0x00000000  08 05 00 11  ADD W8, W8, #0x1 ; test')).results.length,1000);
  assert.equal((await search('add w8,w8,#0x1 (1)')).results.length,1000);
  assert.equal((await search('add w8,w8,#0x2')).results.length,0);
  assert.equal((await search('addw8')).results.length,0);
  assert.equal((await search('add w8, w8, #1', 5996)).results[0].addr,5996n);
  await load(2);
  const reopened = calls();
  await search('add w8, w8, #1',5996,2);
  assert.ok(calls() > reopened, 'a file replacement invalidates identical text');
  await load(3);
  vm.runInContext(`disasm = () => ({mn:['add','add','add','add','add'],
    ops:['w8,w8,#0xa','w8,w8,#10','w8,w8,#0x10','w8,w8,#1','w8,w8,#0x1']})`, ctx);
  for (const imm of ['#1','#0x1','#0x1 (1)']) {
    const result = await search('add w8,w8,' + imm, 0, 3);
    assert.deepEqual([...result.results].map(row => row.addr), [12n,16n], imm);
  }
});

test('REG-MOV-ALIAS: the numeric MOVZ row and displayed MOV find the same instruction', async () => {
  const engine = await import('../js/core/scan-worker-bridge.js');
  const {ctx, request} = worker({__HEX_ENGINE_BRIDGE__:engine});
  await request(open(1,1,new Uint8Array([0x21,0,0x80,0x52, 0xe1,3,2,0x2a])));
  vm.runInContext("cs = { M:{}, handle:1 }; disasm = () => ({mn:['mov','mov'],ops:['w1, #1','w1, w2']});",ctx);
  for (const [i,query] of ['MOVZ W1, #0x1 (1)', 'mov w1,#1', 'movz', 'movn w1,#1'].entries()) {
    const r = await request({ t:'search', id:2+i, requestId:2+i, epoch:1, regionId:'raw', kind:'asm', query, from:0 });
    assert.equal(r.t,'ok',r.error);
    assert.deepEqual([...r.result.results].map(row=>row.addr), i === 3 ? [] : [0n]);
  }
});

test('REG-9999: bainary-test numeric operand, copied disassembly and mnemonic', async () => {
  const engine = await import('../js/core/scan-worker-bridge.js');
  const {ctx, request} = worker({__HEX_ENGINE_BRIDGE__:engine});
  await request(open(1,1,new Uint8Array([0xf0,0xe1,0x84,0x52])));
  vm.runInContext("cs = { M:{}, handle:1 }; disasm = () => ({mn:['mov'],ops:['w16, #0x270f']});",ctx);
  for (const [i,query] of ['MOVZ W16, #0x270f', 'movz w16, #0x270f', 'movz', 'MOVZ W16, #0x270f (9999)', '10000A7C4 F0 E1 84 52 mov w16, #0x270f'].entries()) {
    const r = await request({ t:'search', id:2+i, requestId:2+i, epoch:1, regionId:'raw', kind:'asm', query, from:0 });
    assert.equal(r.t,'ok',r.error);
    assert.deepEqual([...r.result.results].map(row=>row.addr), [0n],query);
  }
});

test('#10273: a thousand excluded data rows do not exhaust the instruction hit limit', async () => {
  const {ctx, request} = worker();
  await request(open(1,1,'x'.repeat(4004)));
  vm.runInContext(`
    cs = { M:{}, handle:1 };
    regions.set('raw', {...regions.get('raw'), dataInCode:[{address:0n,length:4000n}]});
    disasm = bytes => ({ mn:Array(bytes.length/4).fill('nop'), ops:Array(bytes.length/4).fill('') });
  `,ctx);
  const answer = await request({t:'search', id:2, epoch:1, regionId:'raw', kind:'asm', query:'nop'});
  assert.equal(answer.t,'ok',answer.error);
  assert.equal(answer.result.results.length,1);
  assert.equal(answer.result.results[0].addr,4000n);
  assert.equal(answer.result.capped,false);
});
