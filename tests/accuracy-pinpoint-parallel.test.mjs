import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { slimPinpointResult } from './accuracy-pinpoint-shard-worker.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, 'accuracy-pinpoint-shard-worker.mjs');

/*
 * The reads the seven pinpoint partition scorers make on a pinpointField result.
 * Comparisons against strings treat null and undefined alike, so both count as
 * absent here. The miss text is built from the raw values and stays exact.
 */
function scorerReads(res) {
  const top = res && res.top;
  const absent = (v) => (v === undefined ? null : v);
  return {
    verdict: absent(res && res.verdict),
    hasTop: Boolean(top),
    className: absent(top && top.className),
    fieldName: absent(top && top.field && top.field.name),
    message: top ? `${top.className}.${top.field && top.field.name}` : 'none',
  };
}

test('slimPinpointResult keeps every field the scorers read, across the IPC JSON round trip', () => {
  const cases = [
    { verdict: 'confirmed', top: { className: 'Foo', field: { name: 'bar', offset: 8n, sites: [{ addr: 16n }] } } },
    { verdict: 'likely', top: { className: 'Foo', field: null } },
    { top: { className: 'Foo' } },
    { top: { field: { name: 'orphan' } } },
    { top: null, verdict: 'likely' },
    { top: undefined },
    {},
    null,
    undefined,
  ];
  for (const res of cases) {
    const slim = slimPinpointResult(res);
    const wire = JSON.parse(JSON.stringify(slim));
    assert.deepEqual(scorerReads(wire), scorerReads(res), `reads differ for ${JSON.stringify(String(res && res.verdict))}`);
  }
});

test('slimPinpointResult drops BigInt-bearing payload so the reply stays JSON-safe', () => {
  const res = { verdict: 'confirmed', top: { className: 'Foo', field: { name: 'bar', offset: 8n } }, candidates: [{ addr: 4n }] };
  assert.doesNotThrow(() => JSON.stringify(slimPinpointResult(res)));
});

function request(child, msg) {
  return new Promise((resolve, reject) => {
    const onMessage = (reply) => { cleanup(); resolve(reply); };
    const onExit = (code) => { cleanup(); reject(new Error(`worker exited with ${code}`)); };
    const cleanup = () => { child.off('message', onMessage); child.off('exit', onExit); };
    child.on('message', onMessage);
    child.on('exit', onExit);
    child.send(msg);
  });
}

const MISSING = path.join(os.tmpdir(), `hex-pinpoint-parallel-missing-${process.pid}.bin`);

test('records mode reports errors and stays alive for the next shard', async () => {
  assert.equal(fs.existsSync(MISSING), false);
  const child = fork(WORKER, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const job = { mode: 'records', targetPath: MISSING, queries: ['anything'], includeScanAccess: true, includeStrings: true, skipNullGoal: true, extraOpts: null };
    const first = await request(child, job);
    assert.equal(first.ok, false);
    assert.equal(child.exitCode, null, 'records worker must not exit after an error');
    const second = await request(child, job);
    assert.equal(second.ok, false);
    assert.equal(child.exitCode, null, 'records worker must still be alive for the next job');
  } finally {
    child.kill();
  }
});

test('one-shot mode still answers once and exits with code 1 on error', async () => {
  const child = fork(WORKER, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exit = new Promise((resolve) => child.once('exit', resolve));
  try {
    const reply = await request(child, { targetPath: MISSING, cases: [] });
    assert.equal(reply.ok, false);
    assert.equal(await exit, 1);
  } finally {
    child.kill();
  }
});
