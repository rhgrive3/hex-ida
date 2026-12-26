import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export const DEFAULT_STALE_LOCK_MS = 30_000;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function tryReapStaleLock(lockPath, staleLockMs) {
  try {
    const stat = fs.statSync(lockPath);
    const ageMs = Date.now() - stat.mtimeMs;
    if (!Number.isFinite(ageMs) || ageMs < staleLockMs) return false;
    let pid = null;
    try {
      const raw = fs.readFileSync(lockPath, "utf8").trim();
      const match = /^(\d+)\b/.exec(raw);
      if (match) pid = Number(match[1]);
    } catch {
      /* unreadable lock file past stale threshold is treated as stale */
    }
    if (pid != null && isProcessAlive(pid)) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(lockPath, { timeoutMs = 3000, staleLockMs = null } = {}) {
  // Invalid timeout overrides must not turn a held lock into an infinite wait.
  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0);
  while (true) {
    let fd;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid} ${Date.now()}\n`);
      return fd;
    } catch (error) {
      if (fd != null) {
        // #10194 CLI-R2-007: a failed PID stamp must release only the
        // file we just created (tests/audit-track-r2-06-jev-context.test.mjs).
        releaseLock(lockPath, fd);
        return null;
      }
      if (!error || error.code !== "EEXIST") return null;
      if (staleLockMs != null && tryReapStaleLock(lockPath, staleLockMs)) continue;
      if (Date.now() >= deadline) return null;
      // Fail-open backoff: wait up to 10ms or remaining time.
      Atomics.wait(LOCK_SLEEP, 0, 0, Math.min(10, Math.max(1, deadline - Date.now())));
    }
  }
}

export function releaseLock(lockPath, fd) {
  if (fd == null) return;
  try {
    fs.closeSync(fd);
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
}

// #10194 CLI-R2-007 (tests/audit-track-r2-06-jev-context.test.mjs):
// a writer can exit between reading and replacing metrics.json. Publish
// the PID and a unique owner name together by renaming a nonempty directory.
// A delayed reaper can only unlink that exact name. Even if the directory
// was replaced, rmdir cannot remove a new owner's nonempty directory.
export function releaseProcessLock(lockPath, owner) {
  try {
    fs.unlinkSync(path.join(lockPath, owner));
    fs.rmdirSync(lockPath);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
  }
}

function retireExitedWriter(lockPath) {
  try {
    const names = fs.readdirSync(lockPath);
    if (!names.length) {
      // Release may have stopped immediately after unlinking the marker.
      fs.rmdirSync(lockPath);
      return;
    }
    const match = names.length === 1 && /^([1-9]\d*)-[0-9a-f-]{36}$/.exec(names[0]);
    if (match && Number(match[1]) <= 0x7fffffff && !isProcessAlive(Number(match[1]))) {
      releaseProcessLock(lockPath, names[0]);
    }
  } catch (error) {
    // A legacy regular file, an unknown marker or an inaccessible owner
    // conveys no authority to delete it.
    if (!["ENOTDIR", "ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
  }
}

export function acquireProcessLock(lockPath, timeoutMs) {
  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0);
  const owner = `${process.pid}-${randomUUID()}`;
  const staging = fs.mkdtempSync(lockPath + ".");
  let acquired = false;
  try {
    const fd = acquireLock(path.join(staging, owner), { timeoutMs:0 });
    if (fd == null) return null;
    fs.closeSync(fd);
    while (true) {
      try {
        fs.renameSync(staging, lockPath);
        acquired = true;
        return owner;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "ENOTDIR"].includes(error?.code)) throw error;
      }
      retireExitedWriter(lockPath);
      if (Date.now() >= deadline) return null;
      Atomics.wait(LOCK_SLEEP, 0, 0, Math.min(10, Math.max(1, deadline - Date.now())));
    }
  } finally {
    if (!acquired) fs.rmSync(staging, { force:true, recursive:true });
  }
}
