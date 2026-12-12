#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_FIXTURES_DIR = path.join(ROOT, 'tests', '.real-fixtures');
async function main() {
  const manifest = JSON.parse(await readFile(path.join(ROOT, 'tests/large-fixtures.json'), 'utf8'));
  const requested = process.argv.slice(2);
  const names = requested.length ? requested : Object.keys(manifest.fixtures);
  for (const name of names) {
    const fixture = manifest.fixtures[name];
    if (!fixture) throw new Error("unknown fixture: " + name);
    await fetchFixture(name, fixture, {sourceCommit: manifest.sourceCommit});
  }
}

// #10042: each attempt covers the headers and the entire body. The idle
// deadline moves on every chunk; integrity failures are never retried.
// The independent 15-minute attempt limit permits slow but progressing
// large transfers (e.g. 63 MB at 500 kB/s), without unbounded trickle.
class TransientFixtureError extends Error {}
const transientStatuses = new Set([429, 500, 502, 503, 504]);
const networkFailure = error => error instanceof TypeError || error?.name === 'TimeoutError' ||
  ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error?.code);

async function downloadAttempt(name, fixture, url, temp, {fetchImpl, idleTimeoutMs, totalTimeoutMs}) {
  const controller = new AbortController();
  let timer, timedOut = false, integrityFailed = false;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(name + ': transfer idle timeout'));
    }, idleTimeoutMs);
  };
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(name + ': transfer total timeout'));
  }, totalTimeoutMs);
  arm();
  try {
    let response;
    try {
      response = await fetchImpl(url, {redirect: 'follow', signal: controller.signal});
    } catch (error) {
      if (timedOut || networkFailure(error)) throw new TransientFixtureError(name + ': transient fetch failure', {cause:error});
      throw error;
    }
    if (!response.ok || !response.body) {
      const status = response.status;
      await response.body?.cancel().catch(() => {});
      if (transientStatuses.has(status)) throw new TransientFixtureError(name + ': HTTP ' + status);
      throw new Error(name + ': download failed (' + status + ')');
    }
    arm();
    const hash = createHash('sha1');
    hash.update(`blob ${fixture.size}\0`);
    let received = 0;
    const verifier = new TransformStream({
      transform(chunk, stream) {
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        received += bytes.byteLength;
        if (received > fixture.size) {
          integrityFailed = true;
          stream.error(new Error(`${name}: size exceeded limit (${received} > ${fixture.size})`));
          return;
        }
        arm();
        hash.update(bytes);
        stream.enqueue(bytes);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body.pipeThrough(verifier)), createWriteStream(temp, {flags:'wx'}), {signal:controller.signal});
    } catch (error) {
      if (!integrityFailed && (timedOut || networkFailure(error))) throw new TransientFixtureError(name + ': transient body transfer failure', {cause:error});
      throw error;
    }
    clearTimeout(timer);
    if (received !== fixture.size) throw new Error(`${name}: size mismatch (${received} != ${fixture.size})`);
    const digest = hash.digest('hex');
    if (digest !== fixture.gitBlobSha1) throw new Error(`${name}: Git blob hash mismatch (${digest})`);
    return received;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
  }
}

export async function fetchFixture(name, fixture, {sourceCommit, targetDir = REAL_FIXTURES_DIR, fetchImpl = fetch, delay = sleep, idleTimeoutMs = 120000, totalTimeoutMs = 900000} = {}) {
  const fileName = path.basename(fixture.path);
  const target = path.join(targetDir, fileName);
  const relTarget = path.relative(ROOT, target);
  const existing = await verifyFile(target, fixture).catch(() => false);
  if (existing) {
    console.log(`${name}: verified existing ${relTarget}`);
    return;
  }

  await mkdir(path.dirname(target), { recursive: true });
  const temp = target + `.tmp-${process.pid}`;
  await rm(temp, { force: true });
  const sourcePath = fixture.path.split('/').map(encodeURIComponent).join('/');
  const url = fixture.url || `https://raw.githubusercontent.com/rhgrive3/hex/${sourceCommit}/${sourcePath}`;
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) throw new Error('invalid fixture idle timeout');
  if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs <= 0 || totalTimeoutMs > 2147483647) throw new Error('invalid fixture total timeout');
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const received = await downloadAttempt(name, fixture, url, temp, {fetchImpl, idleTimeoutMs, totalTimeoutMs});
      await rename(temp, target);
      console.log(`${name}: fetched and verified ${relTarget} (${received} bytes)`);
      return;
    } catch (error) {
      await rm(temp, {force:true});
      if (!(error instanceof TransientFixtureError) || attempt === 3) throw error;
      console.warn(error.message + ', retry ' + attempt + '/2');
      await delay(1000 * attempt);
    }
  }
}

async function verifyFile(file, fixture) {
  const info = await stat(file);
  if (info.size !== fixture.size) return false;
  const hash = createHash('sha1');
  hash.update(`blob ${fixture.size}\0`);
  const { createReadStream } = await import('node:fs');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === fixture.gitBlobSha1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
