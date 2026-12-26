import fs from "node:fs";

export const DEFAULT_STALE_LOCK_MS = 30_000;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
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
