#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_FAILURE_TAIL_BYTES = 64 * 1024;
const DEFAULT_TERMINATION_GRACE_MS = 1_000;
const DEFAULT_FORCE_SETTLE_MS = 1_000;

export function parseQuietCommandArgs(argv) {
  let label = 'command';
  let separator = -1;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--') {
      separator = index;
      break;
    }
    if (argv[index] === '--label') {
      label = String(argv[++index] ?? '').trim();
      if (!label) throw new TypeError('--label requires a non-empty value');
      continue;
    }
    throw new TypeError(`unknown argument before --: ${argv[index]}`);
  }
  if (separator < 0 || separator === argv.length - 1) {
    throw new TypeError('usage: node scripts/run-quiet-command.mjs [--label name] -- <command> [args...]');
  }
  return Object.freeze({ label, command: argv[separator + 1], args: argv.slice(separator + 2) });
}

export function safeLabel(value) {
  const sanitized = String(value).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'command';
  if (sanitized.length <= 96) return sanitized;
  const digest = createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
  return `${sanitized.slice(0, 96)}-${digest}`;
}

// QUIET-TAIL-LINEAR: small writes from a verbose child used to recopy
// the accumulated 64 KiB on every data event, even when the command passed.
// Retain exactly the newest bytes; allocate only as output arrives.
function createFailureTail() {
  let buf = null;
  let used = 0;
  let end = 0;
  return {
    append(bytes) {
      if (!bytes.length) return;
      const limit = MAX_FAILURE_TAIL_BYTES;
      const needed = Math.min(limit, used + bytes.length);
      if (!buf || needed > buf.length) {
        // A wrapped buffer must already be at the final capacity.
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(needed, (buf?.length || 128) * 2)));
        if (used && bytes.length < limit) buf.copy(next, 0, 0, used);
        buf = next;
        end = used;
      }
      if (bytes.length >= limit) {
        bytes.copy(buf, 0, bytes.length - limit);
        used = limit;
        end = 0;
        return;
      }
      const first = Math.min(bytes.length, buf.length - end);
      bytes.copy(buf, end, 0, first);
      if (first < bytes.length) bytes.copy(buf, 0, first);
      end = (end + bytes.length) % buf.length;
      used = needed;
    },
    text() {
      if (!used) return '';
      if (used < buf.length || end === 0) return buf.toString('utf8', 0, used);
      // Decode after joining: the ring seam may split one UTF-8 character.
      return Buffer.concat([buf.subarray(end), buf.subarray(0, end)]).toString('utf8');
    },
  };
}

function commandForPlatform(command) {
  if (process.platform === 'win32' && command === 'npm') return 'npm.cmd';
  if (process.platform === 'win32' && command === 'npx') return 'npx.cmd';
  return command;
}

function waitForChild(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once('error', (error) => finish({ code: null, signal: null, error }));
    child.once('close', (code, signal) => finish({ code, signal, error: null }));
  });
}

function ownsPosixProcessGroup(child) {
  return process.platform !== 'win32' && Number.isInteger(child?.pid) && child.pid > 0;
}

export function signalOwnedProcessTree(child, signal) {
  if (ownsPosixProcessGroup(child)) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error?.code === 'ESRCH') return false;
      throw error;
    }
  }
  try { return child.kill(signal) !== false; } catch { return false; }
}

function posixProcessGroupAlive(child) {
  if (!ownsPosixProcessGroup(child)) return null;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    throw error;
  }
}

function createTerminationController(child, { graceMs, forceSettleMs }) {
  let requested = false;
  let stopped = false;
  let childClosed = false;
  let closeStatus = null;
  let graceTimer = null;
  let forceSettleTimer = null;
  let resolveRequested;
  let resolveSettled;
  const requestedPromise = new Promise((resolve) => { resolveRequested = resolve; });
  const settledStatus = new Promise((resolve) => { resolveSettled = resolve; });

  const finish = (status) => {
    if (stopped) return;
    stopped = true;
    if (graceTimer) clearTimeout(graceTimer);
    if (forceSettleTimer) clearTimeout(forceSettleTimer);
    resolveSettled(status);
  };
  const treeAlive = () => {
    const groupAlive = posixProcessGroupAlive(child);
    if (groupAlive != null) return groupAlive;
    return !childClosed && child.exitCode == null && child.signalCode == null;
  };
  const stop = () => {
    stopped = true;
    if (graceTimer) clearTimeout(graceTimer);
    if (forceSettleTimer) clearTimeout(forceSettleTimer);
  };

  child.once('close', (code, signal) => {
    childClosed = true;
    closeStatus = { code, signal, error: null };
    if (!requested || stopped) return;
    queueMicrotask(() => {
      if (!stopped && !treeAlive()) finish(closeStatus);
    });
  });

  const request = () => {
    if (requested || stopped) return;
    requested = true;
    resolveRequested();
    try { signalOwnedProcessTree(child, 'SIGTERM'); } catch {}
    graceTimer = setTimeout(() => {
      if (stopped) return;
      if (!treeAlive()) {
        finish(closeStatus ?? { code: null, signal: 'SIGTERM', error: null });
        return;
      }
      try { signalOwnedProcessTree(child, 'SIGKILL'); } catch {}
      const forceStarted = Date.now();
      const poll = () => {
        if (stopped) return;
        if (!treeAlive()) {
          finish(closeStatus ?? { code: null, signal: 'SIGKILL', error: null });
          return;
        }
        const elapsed = Date.now() - forceStarted;
        if (elapsed >= forceSettleMs) {
          try { child.stdout?.destroy?.(); } catch {}
          try { child.stderr?.destroy?.(); } catch {}
          try { child.unref?.(); } catch {}
          finish(closeStatus ?? { code: null, signal: 'SIGKILL', error: null });
          return;
        }
        forceSettleTimer = setTimeout(poll, Math.min(25, forceSettleMs - elapsed));
      };
      poll();
    }, graceMs);
  };

  return Object.freeze({ requestedPromise, settledStatus, request, stop });
}

// CLI-01 / CLI-R9-002 (issue-9301 test). One handler per runner, even
// when the pool owns many detached process groups. No launches after abort.
export async function runCommandLine(run) {
  const controller = new AbortController();
  const interrupt = signal => controller.abort(signal);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const result = await run(options => runQuietCommand({ ...options, signal:controller.signal }));
    const signal = controller.signal.reason ?? result.signal;
    if (signal && os.constants.signals[signal]) process.exitCode = 128 + os.constants.signals[signal];
    else if (!result.ok) process.exitCode = result.status || 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

async function waitForTree(child, controller, signal) {
  signal?.addEventListener('abort', controller.request);
  try {
    const closed = waitForChild(child);
    if (signal?.aborted) controller.request();
    return await Promise.race([closed, controller.requestedPromise]) ?? await controller.settledStatus;
  } finally {
    signal?.removeEventListener('abort', controller.request);
    controller.stop();
  }
}

// REG-QUIET-CANCEL-CLEAN-EXIT: a child may cleanly exit after TERM or
// cancellation may arrive during log flush. A zero child exit is then
// not a completed command. Preserve independent nonzero exits and errors.
function finalStatus(status, signal) {
  if (status.code !== 0 || status.error || !signal?.aborted) return status;
  const reason = signal.reason;
  const interrupt = typeof reason === 'string' && Object.hasOwn(os.constants.signals, reason) ? reason : null;
  return { ...status, code:null, signal:interrupt, cancelled:true };
}

export async function runQuietCommand({
  signal,
  label,
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  spawnImpl = spawn,
  tempRoot = os.tmpdir(),
  createLogStream = (filePath) => fs.createWriteStream(filePath, { flags: 'wx', mode: 0o600 }),
  removeDirectory = (directory) => fs.rmSync(directory, { recursive: true, force: true }),
  terminationGraceMs = DEFAULT_TERMINATION_GRACE_MS,
  forceSettleMs = DEFAULT_FORCE_SETTLE_MS,
} = {}) {
  if (!label || !command) throw new TypeError('label and command are required');
  if (signal?.aborted) return { ok:false, signal:signal.reason, status:null, durationMs:0 };
  const limits = {
    graceMs: Math.max(0, Number(terminationGraceMs) || 0),
    forceSettleMs: Math.max(0, Number(forceSettleMs) || 0),
  };
  const selectedMode = String(env.HEX_TEST_OUTPUT ?? '').trim().toLowerCase();
  const verbose = selectedMode === 'verbose' || selectedMode === 'full';
  const started = process.hrtime.bigint();

  if (verbose) {
    const child = spawnImpl(commandForPlatform(command), args, { cwd, env, stdio: 'inherit', detached:process.platform !== 'win32' });
    const status = finalStatus(await waitForTree(child, createTerminationController(child, limits), signal), signal);
    if (status.error) throw status.error;
    return Object.freeze({
      ok: status.code === 0,
      status: status.code,
      signal: status.signal,
      logPath: null,
      durationMs: Number(process.hrtime.bigint() - started) / 1e6,
    });
  }

  const directory = fs.mkdtempSync(path.join(tempRoot, `hex-${safeLabel(label)}-`));
  const cleanupDirectory = () => removeDirectory(directory);
  const logPath = path.join(directory, 'full.log');
  // A stream factory may throw before returning a stream (EMFILE/ENFILE/open
  // validation). That happens before the async 'error' path owns cleanup, so
  // the directory created on the line above must be released here without
  // masking the original initialization error.
  let log;
  try {
    log = createLogStream(logPath);
  } catch (error) {
    try { cleanupDirectory(); } catch { /* preserve the initialization error */ }
    throw error;
  }
  // 'finish' flushes writes but can precede descriptor close. NFS cleanup
  // must wait for 'close' so an open log cannot leave a transient .nfs entry.
  const logClosed = new Promise((resolve) => log.once('close', resolve));
  const tail = createFailureTail();
  let logError = null;
  let firstInfrastructureError = null;
  let firstInfrastructureKind = null;
  let child;
  let terminationController = null;

  let backpressured = false;
  const sources = new Set();

  const pauseSources = () => {
    if (backpressured) return;
    backpressured = true;
    for (const source of sources) {
      if (typeof source.pause === 'function') {
        try { source.pause(); } catch {}
      }
    }
  };

  const resumeSources = () => {
    if (!backpressured) return;
    backpressured = false;
    for (const source of sources) {
      if (typeof source.resume === 'function') {
        try { source.resume(); } catch {}
      }
    }
  };

  const recordInfrastructureError = (kind, error) => {
    if (!firstInfrastructureError) {
      firstInfrastructureError = error;
      firstInfrastructureKind = kind;
    }
    if (kind === 'log' && !logError) logError = error;
    terminationController?.request();
  };

  log.on('drain', resumeSources);
  log.on('error', (error) => {
    recordInfrastructureError('log', error);
    resumeSources();
  });

  try {
    child = spawnImpl(commandForPlatform(command), args, {
      cwd,
      env: { ...env, HEX_TEST_OUTPUT: env.HEX_TEST_OUTPUT ?? 'quiet' },
      stdio: ['inherit', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    try { log.end(); } catch {}
    try { await logClosed; } catch {}
    try { cleanupDirectory(); } catch { /* preserve the synchronous launch error */ }
    throw error;
  }

  terminationController = createTerminationController(child, limits);
  const childStatus = waitForTree(child, terminationController, signal);
  if (logError) terminationController.request();

  if (child.stdout) sources.add(child.stdout);
  if (child.stderr) sources.add(child.stderr);
  for (const source of sources) {
    source.on('error', (error) => {
      recordInfrastructureError('pipe', error);
      resumeSources();
    });
    source.once('end', () => sources.delete(source));
    source.once('close', () => sources.delete(source));
  }

  const capture = (source, prefix) => {
    source?.on('data', (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const accepted = log.write(bytes);
      if (prefix) tail.append(prefix);
      tail.append(bytes);
      if (!accepted) {
        pauseSources();
      }
    });
  };
  capture(child.stdout, null);
  capture(child.stderr, Buffer.from('[stderr] '));

  const childOutcome = await childStatus;
  const controlledError = firstInfrastructureKind === 'pipe'
    ? firstInfrastructureError
    : childOutcome.error;
  if (controlledError) {
    const diagnostic = Buffer.from(`${controlledError.stack || controlledError}\n`);
    tail.append(diagnostic);
    try { log.write(diagnostic); } catch {}
  }
  try { log.end(); } catch {}
  try { await logClosed; } catch {}

  if (firstInfrastructureKind === 'log') {
    try { cleanupDirectory(); } catch {}
    throw firstInfrastructureError;
  }
  const status = controlledError ? childOutcome : finalStatus(childOutcome, signal);
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  if (!controlledError && status.code === 0) {
    let cleanupError = null;
    try { cleanupDirectory(); } catch (error) { cleanupError = error; }
    stdout.write(`${label}: PASS (${(durationMs / 1000).toFixed(1)}s)\n`);
    if (cleanupError) {
      stderr.write(`${label}: WARN diagnostic temp cleanup failed (${cleanupError.code || cleanupError.message}); retained ${logPath}\n`);
    }
    return Object.freeze({ ok: true, status: 0, signal: null, logPath: cleanupError ? logPath : null, cleanupError, durationMs });
  }

  const pipeFailure = firstInfrastructureKind === 'pipe';
  const spawnFailure = !pipeFailure && Boolean(status.error);
  const infrastructureFailure = pipeFailure || spawnFailure;
  let spawnCleanupError = null;
  if (infrastructureFailure) {
    try { cleanupDirectory(); } catch (error) { spawnCleanupError = error; }
  }
  const statusText = pipeFailure
    ? `pipe error: ${controlledError.code || controlledError.message}`
    : status.error
      ? `spawn error: ${status.error.code || status.error.message}`
      : status.cancelled ? 'cancelled' : (status.signal ? `signal ${status.signal}` : `exit ${status.code}`);
  stderr.write(`${label}: FAIL (${statusText}, ${(durationMs / 1000).toFixed(1)}s)\n`);
  const text = tail.text().trim();
  if (text) stderr.write(`--- failure tail (max 64 KiB) ---\n${text}\n--- end failure tail ---\n`);
  if (infrastructureFailure) {
    if (spawnCleanupError) {
      stderr.write(`${label}: WARN diagnostic temp cleanup failed (${spawnCleanupError.code || spawnCleanupError.message}); retained ${logPath}\n`);
    } else {
      stderr.write(pipeFailure
        ? 'Pipe failure log cleaned after diagnostic capture.\n'
        : 'Spawn failure log cleaned after diagnostic capture.\n');
    }
  } else stderr.write(`Full log: ${logPath}\n`);
  stderr.write('Rerun with HEX_TEST_OUTPUT=verbose for live full output.\n');
  return Object.freeze({
    ok: false,
    status: status.code,
    signal: status.signal,
    error: controlledError ?? null,
    logPath: infrastructureFailure ? (spawnCleanupError ? logPath : null) : logPath,
    cleanupError: spawnCleanupError,
    durationMs,
  });
}

async function main() {
  const parsed = parseQuietCommandArgs(process.argv.slice(2));
  await runCommandLine(run => run(parsed));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
