import fs from "node:fs";
import path from "node:path";

/**
 * Decision cache — the reason OpenJEV usage does not grow with session length.
 *
 * Keyed by content digest (content + tool + scope + policy version), so:
 *   - the same tool result is never classified twice;
 *   - a changed file/command output produces a new digest and therefore a fresh
 *     judgement instead of a stale one.
 *
 * This is deliberately NOT a provider prompt cache. It stores only the local
 * verdict (`keep`/`drop` plus scores), never conversation content, and lives
 * entirely on disk here. `jev-prune cache clear` removes it.
 *
 * The cache is a performance device, never a correctness device: a corrupt,
 * truncated or unreadable file degrades to "no cached decisions" and the run
 * continues.
 */

const MAX_ENTRIES = 20000;
const DEFAULT_STALE_LOCK_MS = 30_000;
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

function acquireLock(lockPath, { timeoutMs = 3000, staleLockMs = DEFAULT_STALE_LOCK_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid} ${Date.now()}\n`);
      return fd;
    } catch (error) {
      if (!error || error.code !== "EEXIST") return null;
      if (tryReapStaleLock(lockPath, staleLockMs)) continue;
      if (Date.now() >= deadline) return null;
      // Fail-open backoff: wait up to 10ms or remaining time.
      Atomics.wait(LOCK_SLEEP, 0, 0, Math.min(10, Math.max(1, deadline - Date.now())));
    }
  }
}

function releaseLock(lockPath, fd) {
  try {
    if (fd != null) fs.closeSync(fd);
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
}

export function createDecisionCache(options = {}) {
  const filePath = options.path;
  const policyVersion = options.policyVersion || "";
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : MAX_ENTRIES;
  const lockTimeoutMs = Number.isInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0
    ? options.lockTimeoutMs
    : 3000;
  const staleLockMs = Number.isInteger(options.staleLockMs) && options.staleLockMs >= 0
    ? options.staleLockMs
    : DEFAULT_STALE_LOCK_MS;

  let entries = new Map();
  const dirtyKeys = new Set();
  let loaded = false;
  let lastFileSig = null;
  let recovered = false;
  let corrupt = false;
  let hits = 0;
  let misses = 0;

  function readFileSig() {
    if (!filePath) return null;
    try {
      const stat = fs.statSync(filePath);
      return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
    } catch (error) {
      if (error && error.code === "ENOENT") return { exists: false };
      return null;
    }
  }

  function sameFileSig(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (a.exists !== b.exists) return false;
    if (!a.exists) return true;
    return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
  }

  function load() {
    if (!filePath) {
      loaded = true;
      return summary();
    }
    const sig = readFileSig();
    if (loaded && sameFileSig(lastFileSig, sig)) return summary();
    const hadLoaded = loaded;
    loaded = true;
    if (sig && !sig.exists) {
      entries = new Map();
      dirtyKeys.clear();
      corrupt = false;
      recovered = false;
      lastFileSig = sig;
      return summary();
    }
    const nextEntries = new Map();
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const source = parsed && typeof parsed === "object" && parsed.entries ? parsed.entries : parsed;
      if (source && typeof source === "object") {
        for (const [key, value] of Object.entries(source)) {
          if (value && typeof value === "object" && value.v === policyVersion) {
            nextEntries.set(key, value);
          }
        }
      }
      if (hadLoaded && dirtyKeys.size > 0) {
        for (const key of dirtyKeys) {
          const entry = entries.get(key);
          if (entry) nextEntries.set(key, entry);
        }
      }
      entries = nextEntries;
      corrupt = false;
      // A valid JSON file (empty `{}` or superseded policy version) is not corrupt/recovered.
      recovered = false;
      lastFileSig = readFileSig() || sig;
    } catch (error) {
      // Missing file is normal; anything else is recorded and discarded.
      if (error && error.code !== "ENOENT") {
        corrupt = true;
        recovered = true;
      } else {
        corrupt = false;
        recovered = false;
      }
      entries = new Map();
      dirtyKeys.clear();
      lastFileSig = readFileSig() || sig;
    }
    return summary();
  }

  function get(digest) {
    load();
    const entry = entries.get(digest);
    if (!entry || entry.v !== policyVersion) {
      misses += 1;
      return null;
    }
    hits += 1;
    return entry;
  }

  function set(digest, decision) {
    load();
    if (!digest) return;
    const entry = {
      a: decision.action,
      c: decision.confidence ?? 0,
      p: decision.dropProbability ?? 0,
      r: decision.reason || "",
      v: policyVersion,
      t: decision.timestamp || Date.now(),
    };
    entries.set(digest, entry);
    dirtyKeys.add(digest);

    // Bounded growth: drop the oldest insertion order entries.
    if (entries.size > maxEntries) {
      const overflow = entries.size - maxEntries;
      let index = 0;
      for (const key of entries.keys()) {
        if (index >= overflow) break;
        entries.delete(key);
        dirtyKeys.delete(key);
        index += 1;
      }
    }
  }

  function save(saveOptions = {}) {
    if (!filePath || dirtyKeys.size === 0) return { saved: false };
    const lockPath = `${filePath}.lock`;
    const tmp = `${filePath}.${process.pid}.${Date.now()}-${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    } catch (error) {
      return { saved: false, error: String(error && error.message ? error.message : error).slice(0, 200) };
    }

    const requestedWait = saveOptions?.maxWaitMs ?? saveOptions?.lockTimeoutMs;
    const effectiveWaitMs = Number.isInteger(requestedWait) && requestedWait > 0 ? requestedWait : lockTimeoutMs;
    const effectiveStaleMs = Number.isInteger(saveOptions?.staleLockMs) && saveOptions.staleLockMs >= 0
      ? saveOptions.staleLockMs
      : staleLockMs;
    const lock = acquireLock(lockPath, { timeoutMs: effectiveWaitMs, staleLockMs: effectiveStaleMs });
    if (lock == null) {
      return { saved: false, error: "could not acquire cache lock" };
    }

    try {
      let diskEntries = new Map();
      try {
        if (fs.existsSync(filePath)) {
          const raw = fs.readFileSync(filePath, "utf8");
          const parsed = JSON.parse(raw);
          const source = parsed && typeof parsed === "object" && parsed.entries ? parsed.entries : parsed;
          if (source && typeof source === "object") {
            for (const [key, value] of Object.entries(source)) {
              if (value && typeof value === "object" && value.v === policyVersion) {
                diskEntries.set(key, value);
              }
            }
          }
        }
      } catch (error) {
        if (error && error.code !== "ENOENT") {
          corrupt = true;
          recovered = true;
        }
        diskEntries = new Map();
      }

      // Merge this writer's dirty decisions into the latest on-disk entries
      for (const key of dirtyKeys) {
        const entry = entries.get(key);
        if (entry) {
          diskEntries.delete(key);
          diskEntries.set(key, entry);
        }
      }

      if (diskEntries.size > maxEntries) {
        const overflow = diskEntries.size - maxEntries;
        let index = 0;
        for (const key of diskEntries.keys()) {
          if (index >= overflow) break;
          diskEntries.delete(key);
          index += 1;
        }
      }

      const payload = {
        policyVersion,
        savedAt: new Date().toISOString(),
        entries: Object.fromEntries(diskEntries),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
      entries = diskEntries;
      dirtyKeys.clear();
      loaded = true;
      lastFileSig = readFileSig();
      return { saved: true, entries: entries.size };
    } catch (error) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      return { saved: false, error: String(error && error.message ? error.message : error).slice(0, 200) };
    } finally {
      releaseLock(lockPath, lock);
    }
  }

  function clear() {
    load();
    const removed = entries.size;
    entries = new Map();
    dirtyKeys.clear();
    const lockPath = filePath ? `${filePath}.lock` : null;
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      /* ignore */
    }
    try {
      if (lockPath && fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
    lastFileSig = { exists: false };
    loaded = true;
    return { removed };
  }

  function summary() {
    return { size: entries.size, hits, misses, corrupt, recovered, policyVersion };
  }

  return {
    load,
    get,
    set,
    save,
    clear,
    summary,
    get hitCount() {
      return hits;
    },
    get missCount() {
      return misses;
    },
  };
}
