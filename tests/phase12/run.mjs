import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { spawn as spawnAsync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(ROOT, '../..');
const CHILD_MAX_BUFFER = 512 * 1024 * 1024;

export function findTests(dir = ROOT) {
  const results = [];
  for (const file of readdirSync(dir).sort()) {
    const fullPath = join(dir, file);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) results.push(...findTests(fullPath));
    else if (file.endsWith('.test.mjs')) results.push(fullPath);
  }
  return results.sort();
}

function runIsolatedTest(file, { cwd, spawn = spawnSync } = {}) {
  const child = spawn(process.execPath, [
    '--test',
    '--test-reporter=spec',
    resolve(file),
  ], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env },
    maxBuffer: CHILD_MAX_BUFFER,
  });
  if (child?.error) throw child.error;
  return child;
}

function isSerialSensitivePhase12Test(file, root) {
  const rel = relative(root, file).replaceAll('\\', '/');
  return /(?:^|\/)(?:performance|benchmark|verif(?:ier|ication))\/|budget\.test\.mjs$|issue-8652-bounded-remote-admission\.test\.mjs$|issue-8737-swift-conformance-join-index\.test\.mjs$/i.test(rel);
}

function runIsolatedTestAsync(file, { cwd, activeChildren } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawnAsync(process.execPath, [
      '--test',
      '--test-reporter=spec',
      resolve(file),
    ], {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren?.add(proc);
    let stdout = '';
    let stderr = '';
    let bufferedBytes = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      activeChildren?.delete(proc);
      fn(value);
    };
    const appendChunk = (chunk, isStderr) => {
      bufferedBytes += Buffer.byteLength(chunk, 'utf8');
      if (bufferedBytes > CHILD_MAX_BUFFER) {
        proc.kill('SIGKILL');
        finish(rejectPromise, new Error(`phase12: maxBuffer exceeded for ${file}`));
        return;
      }
      if (isStderr) stderr += chunk;
      else stdout += chunk;
    };
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => appendChunk(chunk, false));
    proc.stderr.on('data', (chunk) => appendChunk(chunk, true));
    proc.once('error', (error) => finish(rejectPromise, error));
    proc.once('close', (status, signal) => {
      finish(resolvePromise, { status, signal, stdout, stderr });
    });
  });
}

function outputOf(child) {
  return [child?.stdout, child?.stderr]
    .filter((value) => value != null && String(value).length > 0)
    .map(String)
    .join('');
}

export async function runPhase12Tests(argv = [], { root = ROOT, cwd = REPOSITORY_ROOT, spawn = spawnSync } = {}) {
  if (argv.length) throw new TypeError(`phase12: unknown test argument: ${argv[0]}`);
  const testFiles = findTests(root);
  if (!testFiles.length) throw new Error('phase12: no tests discovered');
  console.log(`Phase 12 tests: discovered ${testFiles.length} files`);
  const concurrency = spawn === spawnSync
    ? Math.min(testFiles.length, Math.max(1, Math.min(4, os.availableParallelism())))
    : 1;
  const children = new Array(testFiles.length);
  if (concurrency <= 1) {
    for (let index = 0; index < testFiles.length; index += 1) {
      children[index] = runIsolatedTest(testFiles[index], { cwd, spawn });
    }
  } else {
    const parallelIndices = [];
    const serialIndices = [];
    for (let index = 0; index < testFiles.length; index += 1) {
      if (isSerialSensitivePhase12Test(testFiles[index], root)) serialIndices.push(index);
      else parallelIndices.push(index);
    }
    if (parallelIndices.length > 0) {
      let nextPos = 0;
      const activeChildren = new Set();
      const worker = async () => {
        while (true) {
          const pos = nextPos++;
          if (pos >= parallelIndices.length) return;
          const index = parallelIndices[pos];
          children[index] = await runIsolatedTestAsync(testFiles[index], { cwd, activeChildren });
        }
      };
      try {
        const workerCount = Math.min(parallelIndices.length, concurrency);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } catch (error) {
        for (const proc of activeChildren) proc.kill('SIGKILL');
        throw error;
      }
    }
    for (const index of serialIndices) {
      children[index] = runIsolatedTest(testFiles[index], { cwd, spawn });
    }
  }
  let passed = 0;
  const failures = [];
  for (let index = 0; index < testFiles.length; index += 1) {
    const file = testFiles[index];
    const child = children[index];
    if (child?.status === 0) {
      passed++;
      continue;
    }
    const failure = Object.freeze({
      file: relative(root, file),
      status: child?.status ?? null,
      signal: child?.signal ?? null,
      stdout: String(child?.stdout || ''),
      stderr: String(child?.stderr || ''),
    });
    failures.push(failure);
    console.error(`FAIL: ${failure.file}`);
    const output = outputOf(child);
    if (output) console.error(output.trimEnd());
    else console.error(`phase12 child exited with status=${failure.status} signal=${failure.signal || 'none'}`);
  }
  console.log(`Phase 12 results: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    const error = new Error(`phase12: ${failures.length} tests failed`);
    error.failures = Object.freeze(failures);
    throw error;
  }
  return Object.freeze({ passed, failed: failures.length, total: testFiles.length, files: testFiles });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runPhase12Tests(process.argv.slice(2)).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
