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

// #10042: retry transient transport failures, not integrity or permanent
// HTTP failures. The final byte count and Git blob identity are unchanged.
async function fetchResponse(name, url, fetchImpl, delay) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    let response;
    try {
      response = await fetchImpl(url, {redirect: 'follow', signal: AbortSignal.timeout(120000)});
    } catch (error) {
      if (attempt === 3 || !(error instanceof TypeError || error?.name === 'TimeoutError')) throw error;
      console.warn(name + ': transient fetch failure, retry ' + attempt + '/2');
      await delay(1000 * attempt);
      continue;
    }
    if (response.ok && response.body) return response;
    await response.body?.cancel().catch(() => {});
    if (attempt === 3 || ![429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(name + ': download failed (' + response.status + ')');
    }
    console.warn(name + ': HTTP ' + response.status + ', retry ' + attempt + '/2');
    await delay(1000 * attempt);
  }
  throw new Error(name + ': retry budget exhausted');
}

export async function fetchFixture(name, fixture, {sourceCommit, targetDir = REAL_FIXTURES_DIR, fetchImpl = fetch, delay = sleep} = {}) {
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
  const response = await fetchResponse(name, url, fetchImpl, delay);

  const hash = createHash('sha1');
  hash.update(`blob ${fixture.size}\0`);
  let received = 0;
  const verifier = new TransformStream({
    transform(chunk, controller) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      received += bytes.byteLength;
      if (received > fixture.size) {
        controller.error(new Error(`${name}: size exceeded limit (${received} > ${fixture.size})`));
        return;
      }
      hash.update(bytes);
      controller.enqueue(bytes);
    },
  });

  try {
    await pipeline(Readable.fromWeb(response.body.pipeThrough(verifier)), createWriteStream(temp, { flags: 'wx' }));
    if (received !== fixture.size) throw new Error(`${name}: size mismatch (${received} != ${fixture.size})`);
    const digest = hash.digest('hex');
    if (digest !== fixture.gitBlobSha1) throw new Error(`${name}: Git blob hash mismatch (${digest})`);
    await rename(temp, target);
    console.log(`${name}: fetched and verified ${relTarget} (${received} bytes)`);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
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
