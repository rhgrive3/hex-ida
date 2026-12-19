// Regression for PR #9993 typecheck-ratchet fixes that change runtime behaviour.
//
// HexDbWal maxBytes (js/cache/hexdb/hexdb-memory.js):
//   Failing input (unmodified code): open HexDbMemoryBackend with
//   walMaxBytes=1000000, put one 40-byte entry (WAL = 79 bytes), then reopen the
//   same binary with walMaxBytes=1 and put another 40-byte entry.
//   Expected: the reopened WAL cap is 1, so the put triggers checkpoint
//   compaction (stats().checkpointCount === 1).
//   Unmodified code wrote the dead `this._wal._maxBytes` field instead of the
//   public `maxBytes` that HexDbWal.needsCompaction() reads, so no checkpoint
//   ever fired (checkpointCount stayed 0, WAL grew to 158 bytes).
//
// SliceService forgetting (js/ui/v6-workbench-bridge.js):
//   Failing input (unmodified code): V6Workbench.onBinaryReady({sha256:'aaa'}),
//   seed a slice session via sliceService.executeSlice(...), then
//   onBinaryReady({sha256:'bbb'}) for a different binary.
//   Expected: the retained slice session from the previous binary is forgotten
//   (sliceService.getSession() === null).
//   Unmodified code called `sliceService?.clear?.()`, but SliceService has no
//   clear() method, so the optional call was a silent no-op and the stale
//   session survived the binary switch. forgetSemantics() is the real
//   clear-session/cancel-active-slice API.
import test from 'node:test';
import assert from 'node:assert/strict';

import { HexDbMemoryBackend } from '../js/cache/hexdb/hexdb-memory.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';

test('PR #9993 regression: HexDbMemoryBackend reopen applies walMaxBytes to the live WAL', async () => {
  const store = new HexDbMemoryBackend({ maxBytes: 1000000, walMaxBytes: 1000000 });
  await store.open({ binaryKey: 'sha256_abc|0|arm64', walMaxBytes: 1000000 });
  await store.put('func_table', 'a', new Uint8Array(40).fill(1));

  // Negative control: with the generous cap in force, no checkpoint fires.
  let stats = await store.stats();
  assert.equal(stats.checkpointCount, 0);
  assert.ok(stats.walBytes > 0);

  // Reopen the same binary with a tiny WAL cap: the live WAL must adopt it.
  await store.open({ binaryKey: 'sha256_abc|0|arm64', walMaxBytes: 1 });
  assert.equal(store._wal.maxBytes, 1);
  assert.equal(store._wal._maxBytes, undefined);

  await store.put('func_table', 'b', new Uint8Array(40).fill(2));
  stats = await store.stats();
  assert.equal(stats.checkpointCount, 1, 'put over the reopened WAL cap must checkpoint-compact');

  await store.close();
});

test('PR #9993 regression: V6Workbench binary switch forgets the SliceService session', () => {
  const wb = new V6Workbench({ notes: { names: new Map(), types: new Map(), structs: [] } });

  wb.onBinaryReady({ sha256: 'aaa', name: 'binA' });
  wb.sliceService.executeSlice({
    program: { functions: new Map() },
    seed: { funcVa: 0x1000n, ssaId: 1 },
  });
  assert.notEqual(wb.sliceService.getSession(), null, 'precondition: a slice session is retained');

  // Same-binary readiness must not drop the session.
  wb.onBinaryReady({ sha256: 'aaa', name: 'binA' });
  assert.notEqual(wb.sliceService.getSession(), null);

  // Switching binaries must forget semantics bound to the previous binary.
  wb.onBinaryReady({ sha256: 'bbb', name: 'binB' });
  assert.equal(wb.sliceService.getSession(), null);
});
