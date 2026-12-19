import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ScanWorkerPool } from '../js/scan-pool.js';

// Keep the exact replay blob pinned in round 38. A zero exit without every
// expected group (including the async worker checks) is not a complete run.
test('#9993: note and worker queue audit replay', () => {
  const result = spawnSync(process.execPath, ['docs/audit/repro-pr-9993-c-queue.mjs'], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const groups = Array.from(result.stdout.matchAll(/^(\d+) ok /gm), match => match[1]);
  assert.deepEqual(groups, ['310', '311', '318', '319', '320']);
});

// Check 318 covers a single cancellation with zero grace. With nonzero grace,
// repeated cancellation must neither reap early nor move the first deadline.
test('#9993: repeating a cancel preserves the original scan worker deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workers = [];
  const pool = new ScanWorkerPool({
    maxWorkers: 1,
    cancelGraceMs: 100,
    workerFactory() {
      const worker = {
        closed: false,
        sent: [],
        postMessage(message) { this.sent.push(message); },
        terminate() { this.closed = true; },
      };
      workers.push(worker);
      return worker;
    },
  });
  t.after(() => pool.dispose());
  const first = pool.runTask({ t: 'scanStage1', epoch: 1, requestId: 'old' });
  const next = pool.runTask({ t: 'scanStage1', epoch: 2, requestId: 'next' }).catch(error => error);
  pool.cancelRequest(1, 'old');
  await assert.rejects(first, { name: 'AbortError' });
  t.mock.timers.tick(60);
  pool.cancelRequest(1, 'old');
  t.mock.timers.tick(39);
  assert.equal(workers[0].closed, false);
  assert.equal(workers.length, 1);
  assert.equal(pool.queuedCount, 1);
  t.mock.timers.tick(1);
  assert.equal(workers[0].closed, true);
  assert.equal(workers.length, 2);
  assert.equal(pool.queuedCount, 0);
  const replacement = workers[1];
  assert.equal(replacement.sent[0].requestId, 'next');
  t.mock.timers.tick(60);
  assert.equal(replacement.closed, false);
  replacement.onmessage({ data: { t: 'res', id: replacement.sent[0].id, ok: true, result: 42 } });
  assert.equal(await next, 42);
});
