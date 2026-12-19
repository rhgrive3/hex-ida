// #9993: persistent cache behavior on a fresh, disposable browser origin.
// Run with node tests/cache/issue-9993-cache-roundtrip.mjs (Playwright Chromium).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolveChromiumExecutable, startStaticServer } from '../perf/bainary-ux-probe.mjs';
import { HexDbConverger } from '../../js/cache/hexdb/hexdb-converger.js';
import { HexDbWorkerHost } from '../../js/cache/hexdb/hexdb-worker.js';

const { chromium } = createRequire(import.meta.url)('playwright');

async function checkScheduling() {
  const queue = new HexDbConverger({ now: () => 0 });
  try {
    let runs = 0;
    const state = () => queue.getProgress().state;
    queue.pause();
    queue.enqueue({ kind: 'sig-prop', run: () => { runs++; } });
    assert.equal(state(), 'PAUSED_MANUAL');
    queue.pauseForPressure();
    queue.notifyForegroundStart();
    queue.notifyForegroundStart();
    queue.notifyForegroundEnd();
    assert.equal(state(), 'PAUSED_FOREGROUND');
    queue.notifyForegroundEnd();
    assert.equal(state(), 'PAUSED_PRESSURE');
    queue.resumeFromPressure();
    assert.equal(state(), 'PAUSED_MANUAL');
    assert.equal((await queue.runSlice(100, 1)).processed, 0);
    assert.equal(runs, 0);
    queue.resume();
    assert.equal((await queue.runSlice(100, 1)).processed, 1);
    assert.equal(runs, 1);
    assert.equal(state(), 'CONVERGED');
    queue.pauseForPressure();
    queue.resumeFromPressure();
    assert.equal(state(), 'CONVERGED');
    queue.enqueue({ kind: 'sig-prop', run: () => { runs++; } });
    queue.pause();
    queue.reset();
    assert.equal(state(), 'IDLE');
    assert.equal(queue.getProgress().completed, 0);
    assert.equal(queue.getProgress().pending, 0);
    assert.equal(runs, 1);
  } finally {
    queue.dispose();
  }
}

async function checkHost() {
  const host = new HexDbWorkerHost();
  const bytes = () => host.memoryBudget.getSnapshot().categories.hexdbShards;
  try {
    await host.dispatch('open', { preferredTier: 'memory', binaryKey: 'first' });
    await host.dispatch('put', { shard: 's', key: 'k', value: Uint8Array.of(1, 2) });
    assert.ok(bytes() >= 2);
    assert.equal(host.converger._store, host.backend);
    await host.dispatch('converger.enqueue', { kind: 'sig-prop' });
    await host.dispatch('close');
    assert.equal(host.converger._store, null);
    assert.equal(host.converger.getProgress().pending, 0);
    assert.equal(bytes(), 0);
  } finally {
    await host.dispose();
  }
}

async function checkSessions(page) {
  const ids = ['base', 'base:1', 'base:1:child', 'base2'];
  const slices = [0, 12, Number.MAX_SAFE_INTEGER];
  await page.evaluate(async ({ ids, slices }) => {
    const { AnalysisResumeStore } = await import('/cache/analysis-resume.js');
    const store = new AnalysisResumeStore({ analysisIdentity: 'roundtrip', storage: null });
    await store.saveLastFile(new File(['first'], 'first.bin'), { binaryId: ids[0] });
    for (const id of ids) {
      for (const slice of slices) {
        if (!await store.save(id, slice, { goal: id + '/' + slice })) throw new Error('save failed');
      }
    }
    await store.saveLastFile(new File(['next'], 'next.bin'));
    await store.updateLastFileMeta({ binaryId: ids[1] });
    (await store.db()).close();
  }, { ids, slices });
  await page.reload();
  const actual = await page.evaluate(async ({ ids, slices }) => {
    const { AnalysisResumeStore } = await import('/cache/analysis-resume.js');
    const store = new AnalysisResumeStore({ analysisIdentity: 'roundtrip', storage: null });
    const last = await store.loadLastFile();
    const saved = [];
    for (const id of ids) {
      for (const slice of slices) saved.push((await store.load(id, slice))?.goal ?? null);
    }
    (await store.db()).close();
    return [last.binaryId, last.file.name, await last.file.text(), saved];
  }, { ids, slices });
  assert.deepEqual(actual, [ids[1], 'next.bin', 'next',
    ids.flatMap(id => slices.map(slice => id === ids[0] ? null : id + '/' + slice))]);
}

async function checkKeys(page) {
  // Same separator-joined text, different key pairs. Check both replay and compacted state.
  const pairs = [['a\0b', 'c'], ['a', 'b\0c'], ['図', '🟢']];
  await page.evaluate(async pairs => {
    const { HexDbIdbBackend } = await import('/cache/hexdb/hexdb-idb.js');
    const db = new HexDbIdbBackend({ dbName: 'keys', binaryKey: 'A' });
    await db.open();
    await db.batch(pairs.map(([shard, key], i) => ({ op: 'put', shard, key, value: Uint8Array.of(i + 1) })));
    await db.close();
  }, pairs);
  for (const [stage, expected] of [[1, 2, 3], [1, 2, 3], [null, 2, 4]].entries()) {
    await page.reload();
    const pass = await page.evaluate(async ({ pairs, change }) => {
      const { HexDbIdbBackend } = await import('/cache/hexdb/hexdb-idb.js');
      const db = new HexDbIdbBackend({ dbName: 'keys', binaryKey: 'A' });
      const open = await db.open();
      const values = [];
      for (const [shard, key] of pairs) values.push((await db.get(shard, key))?.[0] ?? null);
      if (change) {
        await db.del(...pairs[0]);
        await db.put(...pairs[2], Uint8Array.of(4));
      }
      await db.checkpoint();
      await db.close();
      return { open, values };
    }, { pairs, change: stage === 1 });
    assert.equal(pass.open.tier, 'idb');
    assert.equal(pass.open.corruptWalFrames, 0);
    assert.equal(pass.open.recoveredEntries, stage === 0 ? 3 : 0);
    assert.deepEqual(pass.values, expected);
  }
}

async function checkEviction(page) {
  const result = await page.evaluate(async () => {
    const { HexDbIdbBackend } = await import('/cache/hexdb/hexdb-idb.js');
    const db = new HexDbIdbBackend({ dbName: 'lru', binaryKey: 'A' });
    await db.open();
    await db.put('s', 'keep', Uint8Array.of(1));
    await db.put('s', 'clean', Uint8Array.of(2));
    await db.checkpoint();
    await db.put('s', 'dirty', Uint8Array.of(3));
    const keep = new Set([db._compositeKey('s', 'keep')]);
    const before = (await db.stats()).walLsn;
    // Exercise the normal LRU primitive and its persistence step without filling storage.
    await db._evictOldestEntries(1, keep);
    const clean = (await db.stats()).walLsn;
    await db._evictOldestEntries(1, keep);
    const dirty = (await db.stats()).walLsn;
    await db._persistWalBytes();
    const { evictedCount } = await db.stats();
    await db.close();
    const { corruptWalFrames } = await db.open();
    const fresh = await db.stats();
    const keys = await db.listKeys('s');
    const kept = (await db.get('s', 'keep'))?.[0];
    await db.close();
    return { cleanDelta: clean - before, dirtyDelta: dirty - clean, evictedCount, corruptWalFrames,
      freshEvictions: fresh.evictedCount, degraded: fresh.degraded, keys, kept };
  });
  assert.deepEqual(result, { cleanDelta: 0, dirtyDelta: 1, evictedCount: 2, corruptWalFrames: 0,
    freshEvictions: 0, degraded: false, keys: ['keep'], kept: 1 });
}

async function checkWorker(page) {
  const actual = await page.evaluate(async () => {
    const { HexDbClient } = await import('/cache/hexdb/hexdb-client.js');
    const client = new HexDbClient({
      workerFactory: () => new Worker('/cache/hexdb/hexdb-worker.js', { type: 'module' }),
    });
    const open = binaryKey => client.open({ preferredTier: 'idb', dbName: 'worker', binaryKey });
    try {
      const a = await open('A');
      await client.put('values', 'key', Uint8Array.of(42));
      await client.call('converger.pause');
      const pending = await client.enqueueConvergerTask({ kind: 'sig-prop' });
      const b = await open('B');
      const blank = await client.get('values', 'key');
      const progress = await client.getConvergerStatus();
      const st = await client.stats();
      await client.close();
      const reopened = await open('A');
      const value = (await client.get('values', 'key'))?.[0];
      await client.close();
      return [[a.tier, b.tier, reopened.tier], pending.progress.pending, blank, progress.state,
        progress.pending, st.memoryBudget.categories.hexdbShards === st.totalBytes + st.walBytes, value];
    } finally {
      await client.dispose();
    }
  });
  assert.deepEqual(actual, [['idb', 'idb', 'idb'], 1, null, 'IDLE', 0, true, 42]);
}

const server = await startStaticServer(fileURLToPath(new URL('../../js', import.meta.url)));
let browser;
try {
  browser = await chromium.launch({ executablePath: resolveChromiumExecutable() });
  const page = await browser.newPage();
  await page.route('**/roundtrip.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('http://127.0.0.1:' + server.address().port + '/roundtrip.html');
  for (const run of [checkSessions, checkScheduling, checkKeys, checkEviction, checkHost, checkWorker]) {
    await run(page);
    console.log('PASS', run.name);
  }
} finally {
  await browser?.close();
  server.close();
}
