// REG-DEBUG-FILE-IDENTITY: an attached debug file changes the key of the cached
// analysis, so "attach, then analyze again" cannot return the earlier result.
import test from 'node:test';
import assert from 'node:assert/strict';

const sent = [];
globalThis.Worker = class {
  postMessage(message) { sent.push({ worker:this, message }); }
  terminate() {}
};
const { Backend } = await import('../js/backend.js');
const { MemoryArtifactBackend } = await import('../js/core/artifacts/index.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function answer(type, result) {
  for (let i = 0; i < 50 && !sent.some((s) => s.message.t === type); i += 1) await tick();
  const at = sent.findIndex((s) => s.message.t === type);
  assert.ok(at >= 0, `${type} reaches the worker`);
  const [{ worker, message }] = sent.splice(at, 1);
  worker.onmessage({ data:{ t:'ok', id:message.id, epoch:message.epoch, result } });
  return message;
}
const result = (address) => ({ addrs:BigUint64Array.of(address), kinds:new Uint8Array(1), flags:new Uint8Array(1), names:['f'], funcs:BigUint64Array.of(address) });

function openedBackend() {
  const backend = new Backend({ artifactStoreOptions:{ backend:new MemoryArtifactBackend() } });
  backend.formatId = 'elf';
  backend.file = { name:'a.so', size:16 };
  backend.ensureBinaryId = async () => 'bin_sha256_' + 'a'.repeat(64);
  backend.platformInfo = { capability:{ architecture:'arm64' }, slices:[{ capability:{ architecture:'arm64' } }] };
  return backend;
}

test('a matched debug file gives a new analysis, a refused one keeps the cached one', async () => {
  const backend = openedBackend();
  const first = backend.analyze(0);
  assert.equal('debugFiles' in await answer('analyze', result(1n)), false);
  assert.deepEqual([...(await first).funcs], [1n]);

  const refused = backend.attachDebugFile({}, 0);
  await answer('attachDebugFile', { matched:false, reason:'build-id-mismatch' });
  assert.equal((await refused).matched, false);
  assert.deepEqual([...(await backend.analyze(0)).funcs], [1n]);
  assert.equal(sent.length, 0, 'the cached result answers');

  const accepted = backend.attachDebugFile({}, 0);
  const { debugFileId:id } = await answer('attachDebugFile', { matched:true, identity:'build-id' });
  await accepted;
  const second = backend.analyze(0);
  assert.deepEqual((await answer('analyze', result(2n))).debugFiles, [id]);
  assert.deepEqual([...(await second).funcs], [2n]);
});

test('an analysis under way when a file is attached keeps its own key', async () => {
  const backend = openedBackend();
  const early = backend.analyze(0);
  for (let i = 0; i < 50 && !sent.length; i += 1) await tick();
  const attached = backend.attachDebugFile({}, 0);
  await answer('attachDebugFile', { matched:true, identity:'build-id' });
  await attached;
  const late = backend.analyze(0);
  assert.equal('debugFiles' in await answer('analyze', result(1n)), false);
  assert.equal((await answer('analyze', result(2n))).debugFiles.length, 1);
  assert.deepEqual([...(await early).funcs], [1n]);
  assert.deepEqual([...(await late).funcs], [2n]);
});

test('a request that names its debug files is keyed and sent with those', async () => {
  const backend = openedBackend();
  const named = backend.analyze(0, { debugFiles:['named'] });
  assert.deepEqual((await answer('analyze', result(3n))).debugFiles, ['named']);
  assert.deepEqual([...(await named).funcs], [3n]);
  const plain = backend.analyze(0);
  assert.equal('debugFiles' in await answer('analyze', result(1n)), false);
  assert.deepEqual([...(await plain).funcs], [1n]);
});

test('attached files do not outlive the opened file', async () => {
  const backend = openedBackend();
  const attached = backend.attachDebugFile({}, 0);
  await answer('attachDebugFile', { matched:true, identity:'build-id' });
  await attached;
  assert.equal(backend._attachedDebugFiles().length, 1);
  backend.file = { name:'b.so', size:16 };
  assert.deepEqual(backend._attachedDebugFiles(), []);
});
