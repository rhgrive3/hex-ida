import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngineClient } from '../../../js/platform/engine-worker-client.js';

// Transport double only: actual client and lifecycle implementation are used.
function fixture() {
  const adapters = [];
  const client = createEngineClient({ workerFactory: (generation) => {
    const data = new Map();
    let message, error;
    const adapter = {
      generation,
      onMessage(fn) { message = fn; return () => { message = null; }; },
      onError(fn) { error = fn; return () => { error = null; }; },
      terminate() {},
      crash() { error(new Error('worker transport failed')); },
      postMessage(msg) {
        if (msg.type !== 'call') return;
        let ok = true, value;
        if (msg.method === 'binary.load') data.set(msg.args.binaryId, [...msg.args.bytes]);
        else if (msg.method === 'binary.release') data.delete(msg.args.binaryId);
        else if (msg.method === 'test.read') {
          value = data.get(msg.args.binaryId);
          ok = value !== undefined;
        } else throw new Error(`unexpected method ${msg.method}`);
        queueMicrotask(() => message?.({ type: 'result', id: msg.id, ok, value }));
      },
    };
    adapters.push(adapter);
    return adapter;
  } });
  return { client, adapters };
}

for (const mode of ['explicit respawn', 'transport error']) {
  test(`retained binary is restored after ${mode}`, { timeout: 2000 }, async () => {
    const { client, adapters } = fixture();
    try {
      assert.equal((await client.loadBinary('A', Uint8Array.of(1, 2, 3), { retainForRespawn: true })).ok, true);
      const before = await client.call('test.read', { binaryId: 'A' });
      assert.deepEqual(before.value, [1, 2, 3]);
      const generation = client.generation;
      if (mode === 'explicit respawn') await client.respawn();
      else adapters.at(-1).crash();
      const after = await client.call('test.read', { binaryId: 'A' });
      assert.ok(client.generation > generation);
      assert.equal(after.ok, true, JSON.stringify(after));
      assert.deepEqual(after.value, before.value);
      assert.equal(client.pendingCount, 0);
    } finally { await client.dispose(); }
  });
}
