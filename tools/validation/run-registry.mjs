#!/usr/bin/env node
/**
 * WO-2 Test Registry Runner (L5).
 *
 * Executes tests registered under tests/registry/*.json by lane and optional shard.
 * Usage:
 *   node tools/validation/run-registry.mjs --lane pr-fast [--shard 1/4] [--owner WO-2]
 *        [--jobs N] [--timeout-ms MS] [--json-out file] [--list] [--dry-run]
 *        [--shard-strategy lpt|rr] [--no-batch]
 *
 * Output is quiet: one summary line, plus the bounded output tail of every failure.
 *
 * Optional entry fields: `timeoutMs` (per-entry budget, default 300000) and
 * `serial: true` (run alone after the parallel pool; for tests that rebuild
 * shared outputs such as .runtime-build/ or userscript/*).
 *
 * Sharding: `--shard-strategy lpt` (default) balances shards with a deterministic
 * longest-processing-time-first split driven by the committed timing table
 * tools/validation/registry-timings.json (rebuild it with
 * tools/validation/build-registry-timings.mjs). A missing or malformed table
 * falls back to the round-robin split (`rr`) with a warning; the split only ever
 * decides which shard runs a test, never whether it runs.
 *
 * Set batch: false for node-test scripts without a file-level test:summary.
 * Batching: eligible `node-test` entries (no knownFailing, not serial, needs met)
 * with a small expected duration run as chunks of one
 * `node --test --test-concurrency=1 <files...>` (every file still gets its own
 * child process). A batched pass is only accepted when the machine-readable
 * reporter shows that file passing within its own budget and the chunk exited
 * cleanly; everything else is re-run alone through the unbatched path, which is
 * the authoritative result. `--no-batch` / HEX_REGISTRY_BATCH=0 disables it.
 *
 * known-failing entries (`knownFailing: { reason, owner, expires: YYYY-MM-DD }`):
 *   - still executed; a failure is reported as KNOWN-FAILING and does not fail the run;
 *   - a pass is reported as XPASS (remove the knownFailing marker) and does not fail the run;
 *   - once `expires` is in the past (or missing/malformed) the entry fails the run.
 */
import { availableCCompilers } from '../ci/c-compilers.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_TIMEOUT_MS = 300_000;
const TAIL_BYTES = 16 * 1024;
const TAIL_LINES = 20;

export function loadRegistries(repoRoot = DEFAULT_ROOT) {
  const dir = path.join(repoRoot, 'tests/registry');
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  return files.map((file) => {
    const abs = path.join(dir, file);
    const data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return { file: `tests/registry/${file}`, owner: data.owner || file.replace(/\.json$/, ''), tests: Array.isArray(data.tests) ? data.tests : [] };
  });
}

export const ALLOWED_NODE_FLAGS = Object.freeze(['--experimental-vm-modules']);

// REG-REGISTRY-NEEDS: 'playwrigth' and a bare 'clang' used to silently run the
// test with no prerequisite checks. Validate the complete list before probing
// anything: a missing first tool must not mask an invalid later prerequisite.
const SUPPORTED_NEEDS = new Set(['node', 'fixtures:large', 'c-compiler', 'clang', 'playwright', 'wasm-build',
  'userscript-build', 'independent-verify-toolchain']);
export function validateNeeds(needs) {
  if (needs === undefined) return null;
  if (!Array.isArray(needs)) return 'needs must be an array';
  for (const need of needs) {
    if (!SUPPORTED_NEEDS.has(need)) return 'unsupported needs entry: ' + JSON.stringify(need);
  }
  return null;
}

let clangAvailable = null;
export function checkNeeds(needs = [], repoRoot = DEFAULT_ROOT) {
  const invalid = validateNeeds(needs);
  if (invalid) throw new TypeError(invalid);
  for (const need of needs) {
    if (need === 'fixtures:large') {
      if (!fs.existsSync(path.join(repoRoot, 'tests/.real-fixtures/battlecats'))) {
        return { ok: false, reason: 'SKIP[needs:fixtures:large]' };
      }
    } else if (need === 'c-compiler') {
      if (!availableCCompilers().length) {
        if (process.env.CC) throw new Error('Configured C compiler unavailable: ' + process.env.CC);
        return { ok: false, reason: 'SKIP[needs:c-compiler]' };
      }
    } else if (need === 'clang') {
      if (clangAvailable === null) {
        const r = spawnSync('clang++', ['--version'], { stdio: 'ignore' });
        clangAvailable = !r.error && r.status === 0;
      }
      if (!clangAvailable) return { ok: false, reason: 'SKIP[needs:clang]' };
    } else if (need === 'independent-verify-toolchain') {
      const cwd = path.join(repoRoot, 'tools/validation/independent-verify');
      if (!fs.existsSync(cwd)) throw new Error('Independent verifier directory missing: ' + cwd);
      const probe = spawnSync('python3', [
        '-B', '-c',
        'import sys; from iv.selftest import _missing_tools; sys.exit(3 if _missing_tools() else 0)',
      ], {
        cwd,
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 64 * 1024,
      });
      if (probe.error?.code === 'ENOENT' || probe.status === 3) {
        return { ok: false, reason: 'SKIP[needs:independent-verify-toolchain]' };
      }
      if (probe.error || probe.status !== 0) {
        throw new Error('Independent verifier preflight failed: ' +
          (probe.error?.message || probe.stderr?.trim() || probe.status));
      }
    } else if (need === 'playwright') {
      if (!fs.existsSync(path.join(repoRoot, 'node_modules/playwright'))) {
        return { ok: false, reason: 'SKIP[needs:playwright]' };
      }
    } else if (need === 'wasm-build') {
      if (!fs.existsSync(path.join(repoRoot, 'wasm/hex_engine.wasm'))) {
        return { ok: false, reason: 'SKIP[needs:wasm-build]' };
      }
    } else if (need === 'userscript-build') {
      // WO-2 lane1: build-acceptance.mjs & userscript-host.mjs depend on
      // .runtime-build/ emitted by npm run userscript:build (run in userscript-host.yml).
      if (!fs.existsSync(path.join(repoRoot, '.runtime-build/runtime-secrets.js'))
          || !fs.existsSync(path.join(repoRoot, '.runtime-build/standard-runtime.metafile.json'))) {
        return { ok: false, reason: 'SKIP[needs:userscript-build]' };
      }
    }
  }
  return { ok: true, reason: null };
}

export function isKnownFailingExpired(knownFailing, now = new Date()) {
  if (!knownFailing || typeof knownFailing !== 'object') return false;
  if (!knownFailing.expires || !/^\d{4}-\d{2}-\d{2}$/.test(knownFailing.expires)) return true;
  const today = now.toISOString().slice(0, 10);
  return today > knownFailing.expires;
}

export function parseShard(shard) {
  if (shard === null || shard === undefined || shard === '') return null;
  const m = String(shard).match(/^(\d+)\/(\d+)$/);
  if (!m) throw new Error(`Invalid --shard format: ${shard} (expected i/n, 1-indexed)`);
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (total < 1 || index < 1 || index > total) throw new Error(`Invalid shard range: ${shard}`);
  return { index, total };
}

export const TIMINGS_SCHEMA = 'hex.registry-timings.v1';
export const DEFAULT_TIMINGS_FILE = 'tools/validation/registry-timings.json';
// Serial entries run alone after the pool, so their cost is not divided by the
// pool width. CI shards run with 4 workers; a fixed factor keeps the split
// independent of the host it is computed on.
const SERIAL_WEIGHT_FACTOR = 4;

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Loads the static timing table. Never throws: returns `{ ok: false, reason }`
 * for a missing or malformed table so the caller can fall back to round robin.
 * Individual bad rows are ignored; a table with no usable row is malformed.
 */
export function loadTimings(repoRoot = DEFAULT_ROOT, file = null) {
  const abs = file ? path.resolve(file) : path.join(repoRoot, DEFAULT_TIMINGS_FILE);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `cannot read timing table ${abs}: ${err?.code || err?.message || err}` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: `timing table ${abs} is not an object` };
  if (data.schema !== TIMINGS_SCHEMA) return { ok: false, reason: `timing table ${abs} has unexpected schema ${JSON.stringify(data.schema)}` };
  const raw = data.durationsMs;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: `timing table ${abs} has no durationsMs object` };
  const durations = new Map();
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) durations.set(key, value);
  }
  if (durations.size === 0) return { ok: false, reason: `timing table ${abs} has no usable durations` };
  return { ok: true, durations, fallbackMs: medianOf([...durations.values()]) };
}

/** Weight of one entry: table value, else the table median (deterministic). */
export function entryWeight(entry, timings) {
  // REG-CI-CORPUS: hosted children have no process of their own. Their
  // old standalone timings would charge the same work to a second shard.
  if (entry.suiteHost) return 0;
  const known = timings?.durations?.get(entry.path);
  const base = known !== undefined ? known : timings.fallbackMs;
  return entry.serial ? base * SERIAL_WEIGHT_FACTOR : base;
}

/**
 * Greedy LPT: heaviest first (ties by path), each onto the least-loaded shard
 * (ties by lowest shard index). Returns the 0-based shard of every entry.
 */
export function lptAssign(entries, total, timings) {
  // REG-CI-SETUP-WEIGHT (#10281, ci-sharding-optimization): the runner
  // spends 8+19 s restoring/provisioning browsers and 21 s on a private
  // build before its parallel pool starts. Keep setup out of test budgets.
  const order = [];
  let userscript;
  entries.forEach((entry, i) => {
    const item = { i, path: entry.path, weight: entryWeight(entry, timings) };
    if (entry.lane === 'pr-fast' && !entry.suiteHost) {
      if (entry.path === 'tests/machine-effects/x86-long64-closure-matrix.test.mjs') {
        item.weight += 27000 * SERIAL_WEIGHT_FACTOR;
      }
      // REG-CI-USERSCRIPT-AFFINITY (#10278): schedule all serial readers
      // together, retaining every weight and paying for just one build.
      if (entry.serial && entry.needs?.includes('userscript-build')) {
        if (userscript) {
          userscript.weight += item.weight;
          userscript.readers.push(i);
          return;
        }
        userscript = item;
        userscript.readers = [];
        userscript.weight += 21000 * SERIAL_WEIGHT_FACTOR;
      }
    }
    order.push(item);
  });
  order.sort((a, b) => (b.weight - a.weight) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || (a.i - b.i));
  const loads = new Array(total).fill(0);
  const assigned = new Array(entries.length);
  for (const item of order) {
    let best = 0;
    for (let s = 1; s < total; s += 1) if (loads[s] < loads[best]) best = s;
    loads[best] += item.weight;
    assigned[item.i] = best;
    if (item.readers) for (const i of item.readers) assigned[i] = best;
  }
  return assigned;
}

/**
 * Deterministic entry selection. Entries are path-sorted. A shard is either a
 * timing-weighted LPT split (default) or the old round robin over the sorted
 * lane; in both cases the union of shards 1..n is exactly the lane and the
 * shards are pairwise disjoint. If the timing table is unusable the split falls
 * back to round robin and `onWarning` is told why.
 */
export function selectEntries({
  repoRoot = DEFAULT_ROOT, lane = null, owner = null, shard = null, registries = null,
  shardStrategy = 'lpt', timings = null, timingsFile = null, onWarning = null,
} = {}) {
  const regs = registries || loadRegistries(repoRoot);
  let entries = [];
  for (const reg of regs) {
    if (owner && reg.owner !== owner) continue;
    for (const entry of reg.tests) {
      if (lane && entry.lane !== lane) continue;
      entries.push({ ...entry, owner: reg.owner, registry: reg.file });
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sh = parseShard(shard);
  if (sh) {
    if (shardStrategy !== 'lpt' && shardStrategy !== 'rr') throw new Error(`Invalid --shard-strategy: ${shardStrategy} (expected lpt or rr)`);
    let table = null;
    if (shardStrategy === 'lpt' && sh.total > 1) {
      table = timings || loadTimings(repoRoot, timingsFile);
      if (!table.ok) {
        if (onWarning) onWarning(`${table.reason}; falling back to round-robin sharding`);
        table = null;
      }
    }
    if (table) {
      const assigned = lptAssign(entries, sh.total, table);
      entries = entries.filter((_, i) => assigned[i] === sh.index - 1);
    } else {
      entries = entries.filter((_, i) => (i % sh.total) === (sh.index - 1));
    }
  }
  return entries;
}

export function validateNodeFlags(entry) {
  if (entry?.nodeFlags === undefined) return { ok: true, flags: [], error: null };
  if (entry.runner !== 'node-test' && entry.runner !== 'node-script') {
    return { ok: false, flags: [], error: `nodeFlags is only supported for node runners (${entry.path})` };
  }
  if (!Array.isArray(entry.nodeFlags) || entry.nodeFlags.length === 0
      || entry.nodeFlags.some((f) => typeof f !== 'string' || !ALLOWED_NODE_FLAGS.includes(f))
      || new Set(entry.nodeFlags).size !== entry.nodeFlags.length) {
    return { ok: false, flags: [], error: `disallowed nodeFlags for ${entry.path}: ${JSON.stringify(entry.nodeFlags)}` };
  }
  return { ok: true, flags: entry.nodeFlags, error: null };
}

// #10079 (tests/validation/wo2-gates.test.mjs): without --self-test
// these CLIs only print usage. Keep arguments after the path, and do not
// let unrelated registry entries replace their tests with a help mode.
const SELF_TEST_PATHS = new Set(['tests/accuracy-merge.mjs', 'tests/accuracy-pseudoc-shard-merge.mjs']);
export function validateScriptArgs(entry) {
  if (entry.args === undefined) return null;
  if (entry.runner !== 'node-script' || !SELF_TEST_PATHS.has(entry.path) ||
      !Array.isArray(entry.args) || entry.args.length !== 1 || entry.args[0] !== '--self-test') {
    return `disallowed script arguments for ${entry.path}`;
  }
  return null;
}

export function commandForEntry(entry) {
  const argError = validateScriptArgs(entry);
  if (argError) throw new Error(argError);
  const checked = validateNodeFlags(entry);
  if (!checked.ok) throw new Error(checked.error);
  const nodeFlags = checked.flags;
  if (entry.runner === 'node-test') return { cmd: process.execPath, args: [...nodeFlags, '--test', entry.path] };
  if (entry.runner === 'node-script') return { cmd: process.execPath, args: [...nodeFlags, entry.path, ...(entry.args ?? [])] };
  if (entry.runner === 'cpp-native') {
    return { cmd: process.execPath, args: ['scripts/run-cpp-native-tests.mjs', '--filter', path.basename(entry.path)] };
  }
  return null;
}

function appendTail(buf, chunk) {
  const next = Buffer.concat([buf, chunk]);
  return next.length <= TAIL_BYTES ? next : next.subarray(next.length - TAIL_BYTES);
}

/**
 * Spawns one process in its own process group, enforces a kill timer and reaps
 * leftovers. `onStdout(chunk)` may return a number to re-arm the kill timer
 * (batched chunks use it to give every file its own budget).
 */
function runProcess(cmd, args, { cwd, timeoutMs, env = null, onStdout = null, native = false, cancellation = null }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = Buffer.alloc(0);
    let timedOut = false;
    let child;
    if (cancellation?.aborted) {
      resolve({ code: null, signal: null, timedOut: false, durationMs: 0, tail: '' });
      return;
    }
    try {
      child = spawn(cmd, args, { cwd, env: env || process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (err) {
      resolve({ code: 1, signal: null, timedOut: false, durationMs: 0, tail: String(err?.message || err) });
      return;
    }
    const kill = () => {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    };
    const terminate = () => {
      clearTimeout(timer);
      // Native compilers own their linker groups. Let the runner stop them
      // and clean its workspace before enforcing the outer hard deadline.
      if (native && process.platform !== 'win32' && child.kill('SIGTERM')) {
        timer = setTimeout(kill, 2000);
      } else {
        kill();
      }
    };
    const arm = (ms) => setTimeout(() => { timedOut = true; terminate(); }, ms);
    let timer = arm(timeoutMs);
    cancellation?.addEventListener('abort', terminate, { once: true });
    child.stdout.on('data', (c) => {
      out = appendTail(out, c);
      if (onStdout && !timedOut && !cancellation?.aborted) {
        const rearm = onStdout(c);
        if (typeof rearm === 'number' && rearm > 0) { clearTimeout(timer); timer = arm(rearm); }
      }
    });
    child.stderr.on('data', (c) => { out = appendTail(out, c); });
    child.on('error', (err) => { out = appendTail(out, Buffer.from(`\n${err.message}\n`)); });
    child.on('close', (code, signal) => {
      cancellation?.removeEventListener('abort', terminate);
      clearTimeout(timer);
      // Reap any grandchildren the test left behind (servers, workers).
      if (process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none left */ } }
      const tail = out.toString('utf8').trim().split('\n').slice(-TAIL_LINES).join('\n');
      resolve({ code, signal, timedOut, durationMs: Date.now() - started, tail });
    });
  });
}

// REG-CI-LONG-TAIL (#10281, run-registry-lpt.test.mjs): in run
// 52883847284 the verifier occupied one worker for 332 s but waited ~144 s
// to start. Promote only the largest unit if it needs over half a worker's
// share and the preceding work would push it past the pool's ideal finish.
// Sorting all heavy jobs first previously caused concurrent corpus timeouts.
export function planPool(units, jobs) {
  if (jobs < 2 || units.length <= jobs) return units;
  let largest = 0, total = 0, before = 0;
  for (let i = 0; i < units.length; i++) {
    if (units[i].weight > units[largest].weight) {
      largest = i;
      before = total;
    }
    total += units[i].weight;
  }
  const longest = units[largest].weight;
  if (largest < jobs || longest <= total / jobs / 2 || before / jobs + longest <= total / jobs) return units;
  return [units[largest], ...units.slice(0, largest), ...units.slice(largest + 1)];
}

async function mapPool(items, jobs, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(jobs, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---- batching of node-test entries -----------------------------------------
// Verified on Node 22: with the default process isolation `node --test a b`
// runs every file in its own child process (in sorted order at concurrency 1),
// but the built-in tap/spec reporters flatten the children's tests, losing the
// file attribution. This tiny reporter keeps it: one line per file-level result
// (test:complete at nesting 0 whose name is the file), one per failing test and
// the final fail/cancelled/tests counters. It is passed as a data: URL so no
// file has to be written.
const BATCH_MARK = '\u0001HEXBATCH ';
const BATCH_REPORTER_SOURCE = `
import path from 'node:path';
export default async function* (source) {
  const cwd = process.cwd();
  const mark = ${JSON.stringify(BATCH_MARK)};
  for await (const ev of source) {
    const d = ev.data || {};
    const t = ev.type;
    if (t === 'test:summary' && typeof d.file === 'string') {
      yield mark + JSON.stringify({ k: 'summary', file: d.file, ok: d.success === true && d.counts?.failed === 0 && d.counts?.cancelled === 0 }) + '\\n';
    } else if (t === 'test:complete' && d.nesting === 0 && typeof d.file === 'string' && typeof d.name === 'string'
        && (d.name === d.file || path.resolve(cwd, d.name) === d.file)) {
      yield mark + JSON.stringify({ k: 'file', file: d.file, err: Boolean(d.details && d.details.error), dur: d.details ? d.details.duration_ms : null }) + '\\n';
    } else if (t === 'test:fail' && typeof d.file === 'string') {
      yield mark + JSON.stringify({ k: 'fail', file: d.file }) + '\\n';
    } else if (t === 'test:diagnostic' && d.nesting === 0 && typeof d.message === 'string' && /^(fail|cancelled|tests) [0-9]+$/.test(d.message)) {
      yield mark + JSON.stringify({ k: 'diag', msg: d.message }) + '\\n';
    }
  }
}`;
const BATCH_REPORTER_URL = `data:text/javascript;base64,${Buffer.from(BATCH_REPORTER_SOURCE).toString('base64')}`;
const BATCH_MAX_FILES = 12;
const BATCH_MAX_ENTRY_MS = 2000; // longer tests gain nothing from sharing a parent
const BATCH_MAX_CHUNK_MS = 4000;
const BATCH_FALLBACK_WEIGHT_MS = 250;

export function createBatchParser() {
  const state = { files: new Map(), summaries: new Map(), failedFiles: new Set(), diag: {}, events: 0 };
  let pending = '';
  state.feed = (chunk) => {
    pending += chunk.toString('utf8');
    let sawFile = false;
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (!line.startsWith(BATCH_MARK)) continue;
      let ev;
      try { ev = JSON.parse(line.slice(BATCH_MARK.length)); } catch { continue; }
      state.events += 1;
      if (ev.k === 'file' && typeof ev.file === 'string') {
        state.files.set(ev.file, { err: ev.err !== false, dur: typeof ev.dur === 'number' ? ev.dur : null });
        sawFile ||= state.summaries.has(ev.file);
      } else if (ev.k === 'summary' && typeof ev.file === 'string') {
        state.summaries.set(ev.file, ev.ok === true);
        sawFile ||= state.files.has(ev.file);
      } else if (ev.k === 'fail' && typeof ev.file === 'string') {
        state.failedFiles.add(ev.file);
      } else if (ev.k === 'diag' && typeof ev.msg === 'string') {
        const m = ev.msg.match(/^(\w+) (\d+)$/);
        if (m) state.diag[m[1]] = Number(m[2]);
      }
    }
    return sawFile;
  };
  return state;
}

export function classifyResult(entry, proc, now = new Date()) {
  const passed = proc.code === 0 && !proc.timedOut;
  const reasonSuffix = proc.timedOut ? `timeout after ${proc.durationMs}ms` : null;
  if (entry.knownFailing) {
    if (isKnownFailingExpired(entry.knownFailing, now)) {
      return { status: 'expired-known-failing', expires: entry.knownFailing.expires || '(missing)', passedNow: passed };
    }
    if (passed) return { status: 'xpass', reason: entry.knownFailing.reason, expires: entry.knownFailing.expires };
    return { status: 'known-failing', reason: entry.knownFailing.reason, expires: entry.knownFailing.expires };
  }
  if (passed) return { status: 'passed' };
  return { status: 'failed', reason: reasonSuffix, tail: proc.tail };
}

export async function runRegistry({
  repoRoot = DEFAULT_ROOT,
  sourceRoot = process.env.HEX_REGISTRY_SOURCE_ROOT,
  lane = null,
  owner = null,
  shard = null,
  dryRun = false,
  jobs = 1,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = new Date(),
  registries = null,
  onResult = null,
  shardStrategy = 'lpt',
  timingsFile = null,
  onWarning = null,
  batch = process.env.HEX_REGISTRY_BATCH !== '0',
  batchChunkFiles = null,
  cancellation = null,
} = {}) {
  const started = Date.now();
  const timings = loadTimings(repoRoot, timingsFile);
  const entries = selectEntries({ repoRoot, lane, owner, shard, registries, shardStrategy, timings, timingsFile, onWarning });
  const results = {
    lane, shard, selected: entries.length,
    passed: 0, failed: 0, skipped: 0, knownFailing: 0, xpass: 0, expiredKnownFailing: 0,
    durationMs: 0, details: [],
  };
  const batching = { chunks: 0, batchedPass: 0, rerun: 0 };
  // Nested parallelism: phase8 metric collection fans out worker threads by
  // default, which only adds contention while the pool already saturates the CPU.
  const childEnv = jobs > 1 && process.env.HEX_PHASE8_METRIC_WORKERS === undefined
    ? { ...process.env, HEX_PHASE8_METRIC_WORKERS: '1' }
    : process.env;
  const budgetOf = (entry) => (Number(entry.timeoutMs) > 0 ? Number(entry.timeoutMs) : timeoutMs);
  const weightOf = (entry) => (timings.ok ? entryWeight(entry, timings) : 0);

  const finish = (entry, detail) => {
    const full = { path: entry.path, runner: entry.runner, registry: entry.registry, ...detail };
    if (onResult) onResult(full);
    return full;
  };

  const cancelled = () => ({ status: 'failed', reason: 'registry run cancelled' });
  // The unbatched path: exactly what every entry went through before batching.
  const runOne = async (entry) => {
    if (cancellation?.aborted) return finish(entry, cancelled());
    let needCheck;
    try {
      needCheck = checkNeeds(entry.needs, repoRoot);
    } catch (error) {
      return finish(entry, { status: 'failed', reason: String(error) });
    }
    let detail;
    if (entry.knownFailing && isKnownFailingExpired(entry.knownFailing, now) && dryRun) {
      detail = { status: 'expired-known-failing', expires: entry.knownFailing.expires || '(missing)' };
    } else if (entry.suiteHost) {
      // WO-2 lane1: non-standalone sub-modules validated by test-registry-check.mjs
      // execute inside their registered same-lane suiteHost entry.
      detail = entry.knownFailing && isKnownFailingExpired(entry.knownFailing, now)
        ? { status: 'expired-known-failing', expires: entry.knownFailing.expires || '(missing)' }
        : { status: 'skipped', reason: `SKIP[suiteHost:${entry.suiteHost}]` };
    } else if (!needCheck.ok) {
      // Expired known-failing deadlines still fail even when prerequisites are absent.
      detail = entry.knownFailing && isKnownFailingExpired(entry.knownFailing, now)
        ? { status: 'expired-known-failing', expires: entry.knownFailing.expires || '(missing)' }
        : { status: 'skipped', reason: needCheck.reason };
    } else if (dryRun) {
      detail = { status: 'dry-run' };
    } else if (entry.runner === 'node-test' && childEnv.NODE_TEST_CONTEXT !== undefined) {
      // REG-NESTED-TEST: Node exits 0 without running any files for a recursive
      // --test invocation. Do not bypass its guard or attribute a pass to it.
      detail = { status: 'failed', reason: 'NODE_TEST_CONTEXT: nested node --test cannot execute test files' };
    } else {
      let command;
      try {
        command = commandForEntry(entry);
      } catch (error) {
        return finish(entry, { status: 'failed', reason: String(error?.message || error) });
      }
      if (!command) {
        detail = { status: 'failed', reason: `unknown runner: ${entry.runner}` };
      } else {
        // A7 must attest the same commit as the projected shard. Its own
        // clean-tree check still applies, including during local execution.
        let cwd = repoRoot;
        if (sourceRoot && (entry.path === 'tests/stage2/a7-cross-target-real-fixtures.test.mjs' ||
            entry.path === 'tests/stage2/a7-lldb-real-fixture.test.mjs')) {
          const head = (dir) => execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
            cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          }).trim();
          try {
            if (head(sourceRoot) !== head(repoRoot)) {
              return finish(entry, { status: 'failed', reason: 'A7 source HEAD differs from the registry checkout' });
            }
            cwd = sourceRoot;
          } catch (error) {
            return finish(entry, { status: 'failed', reason: String(error.message) });
          }
        }
        const proc = await runProcess(command.cmd, command.args, {
          cwd,
          timeoutMs: budgetOf(entry),
          cancellation,
          native: entry.runner === 'cpp-native',
          env: childEnv,
        });
        detail = { ...(cancellation?.aborted ? cancelled() : classifyResult(entry, proc, now)), durationMs: proc.durationMs };
      }
    }
    return finish(entry, detail);
  };

  // Runs one chunk as a single `node --test` and returns, per member, either a
  // batched pass or null (= unclear: the caller re-runs it alone).
  let uselessChunks = 0;
  const runChunkBatched = async (chunk) => {
    const budget = budgetOf(chunk[0]); // chunks only group equal budgets
    const byFile = new Map();
    for (const entry of chunk) {
      byFile.set(path.resolve(repoRoot, entry.path), entry);
      try { byFile.set(fs.realpathSync(path.resolve(repoRoot, entry.path)), entry); } catch { /* missing file: runs unbatched */ }
    }
    const parser = createBatchParser();
    const proc = await runProcess(process.execPath, [
      '--test', '--test-concurrency=1', `--test-reporter=${BATCH_REPORTER_URL}`, ...chunk.map((e) => e.path),
    ], {
      cwd: repoRoot,
      // The first file's budget starts now; each reported file re-arms it for the
      // next one. Files run one at a time, so a hang is killed after its own
      // budget, exactly like the unbatched timer.
      timeoutMs: budget,
      cancellation,
      env: childEnv,
      onStdout: (c) => (parser.feed(c) ? budget : undefined),
    });
    if (cancellation?.aborted) return chunk.map(() => null);
    const verdicts = chunk.map(() => null);
    const clean = chunk.map((entry) => {
      for (const [file, e] of byFile) {
        if (e !== entry) continue;
        const v = parser.files.get(file);
        if (v && parser.summaries.get(file) === true && !v.err && !parser.failedFiles.has(file) && typeof v.dur === 'number' && v.dur <= budget) return v;
      }
      return null;
    });
    // A clean chunk exits 0 with zero failed/cancelled tests and was not killed.
    const chunkClean = !proc.timedOut && proc.code === 0 && parser.diag.fail === 0 && parser.diag.cancelled === 0;
    const allFilesClean = clean.every(Boolean);
    // Every member looks fine but the chunk as a whole does not: any doubt goes
    // to the unbatched path.
    const trust = !proc.timedOut && !proc.signal && (allFilesClean ? chunkClean : true);
    if (parser.events === 0) uselessChunks += 1; else uselessChunks = 0;
    chunk.forEach((entry, i) => {
      if (trust && clean[i]) {
        const durationMs = Math.max(1, Math.round(clean[i].dur));
        verdicts[i] = { ...classifyResult(entry, { code: 0, signal: null, timedOut: false, durationMs, tail: '' }, now), durationMs };
      }
    });
    return verdicts;
  };

  const runChunk = async (chunk) => {
    if (cancellation?.aborted) return chunk.map(entry => finish(entry, cancelled()));
    batching.chunks += 1;
    const verdicts = uselessChunks >= 2 ? chunk.map(() => null) : await runChunkBatched(chunk);
    const out = [];
    for (let i = 0; i < chunk.length; i += 1) {
      if (cancellation?.aborted) {
        out.push(finish(chunk[i], cancelled()));
      } else if (verdicts[i]) {
        batching.batchedPass += 1;
        out.push(finish(chunk[i], verdicts[i]));
      } else {
        batching.rerun += 1;
        out.push(await runOne(chunk[i]));
      }
    }
    return out;
  };

  // `serial: true` entries share mutable build outputs (e.g. .runtime-build/,
  // userscript/*) and run alone, after the parallel pool has drained.
  const parallelEntries = entries.filter((e) => !e.serial);
  const serialEntries = entries.filter((e) => e.serial);

  // Units of pool work: one entry, or a chunk of batch-eligible entries.
  const pathCounts = new Map();
  for (const e of parallelEntries) pathCounts.set(e.path, (pathCounts.get(e.path) || 0) + 1);
  const eligible = (e) => {
    // #10281: top-level assertions and re-exec wrappers may emit no Node
    // file summary. Run those once through the authoritative path.
    if (!batch || e.batch === false || dryRun || childEnv.NODE_TEST_CONTEXT !== undefined
        || e.runner !== 'node-test' || e.knownFailing || e.serial || e.suiteHost

        || e.nodeFlags !== undefined || e.args !== undefined
        || pathCounts.get(e.path) !== 1
        || (timings.ok ? entryWeight(e, timings) : BATCH_FALLBACK_WEIGHT_MS) > BATCH_MAX_ENTRY_MS) return false;
    // Let runOne report preflight errors without aborting the whole registry.
    try { return checkNeeds(e.needs, repoRoot).ok; } catch { return false; }
  };
  const units = []; // { indices, weight }
  const candidates = [];
  parallelEntries.forEach((e, i) => { if (eligible(e)) candidates.push(i); else units.push({ indices: [i], weight: weightOf(e) }); });
  const maxFiles = Number.isInteger(batchChunkFiles) && batchChunkFiles >= 1
    ? batchChunkFiles
    : Math.min(BATCH_MAX_FILES, Math.ceil(candidates.length / (Math.max(1, jobs) * 3)));
  if (maxFiles < 2) {
    for (const i of candidates) units.push({ indices: [i], weight: weightOf(parallelEntries[i]) });
  } else {
    const groups = new Map(); // equal budgets share a chunk so one timer fits all members
    for (const i of candidates) {
      const key = budgetOf(parallelEntries[i]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    }
    for (const list of groups.values()) {
      let cur = [];
      let curWeight = 0;
      const flush = () => { if (cur.length) { units.push({ indices: cur, weight: curWeight, chunk: cur.length > 1 }); } cur = []; curWeight = 0; };
      for (const i of list) {
        const w = timings.ok ? entryWeight(parallelEntries[i], timings) : BATCH_FALLBACK_WEIGHT_MS;
        if (cur.length && (cur.length >= maxFiles || curWeight + w > BATCH_MAX_CHUNK_MS)) flush();
        cur.push(i);
        curWeight += w;
      }
      flush();
    }
  }
  const schedule = lane === 'pr-fast' && shardStrategy === 'lpt' && timings.ok && !dryRun
    ? planPool(units, jobs) : units;
  const unitResults = await mapPool(schedule, jobs, async (unit) => {
    if (unit.chunk) return runChunk(unit.indices.map((i) => parallelEntries[i]));
    return [await runOne(parallelEntries[unit.indices[0]])];
  });
  const parallelDetails = new Array(parallelEntries.length);
  schedule.forEach((unit, u) => unit.indices.forEach((entryIndex, k) => { parallelDetails[entryIndex] = unitResults[u][k]; }));
  // #10281 (run-registry-lpt): Wrangler replaces the staged userscript
  // build. Run both readers before any serial builder, even when LPT
  // assigns userscript-embed-route ahead of userscript-host on one shard.
  // Keep the original order in the report and within each group.
  const serialOrder = serialEntries.map((entry, index) => ({
    entry, index, reader: Array.isArray(entry.needs) && entry.needs.includes('userscript-build'),
  }));
  if (lane === 'pr-fast') serialOrder.sort((a, b) => Number(b.reader) - Number(a.reader));
  const serialDetails = new Array(serialEntries.length);
  for (const { entry, index } of serialOrder) serialDetails[index] = await runOne(entry);
  const details = [...parallelDetails, ...serialDetails];

  for (const d of details) {
    if (d.status === 'passed' || d.status === 'dry-run') results.passed += 1;
    else if (d.status === 'skipped') results.skipped += 1;
    else if (d.status === 'known-failing') results.knownFailing += 1;
    else if (d.status === 'xpass') results.xpass += 1;
    else if (d.status === 'expired-known-failing') { results.expiredKnownFailing += 1; results.failed += 1; }
    else results.failed += 1;
  }
  results.details = details;
  results.durationMs = Date.now() - started;
  // Telemetry only: not enumerable, so it never reaches the JSON summary.
  Object.defineProperty(results, 'batching', { value: batching, enumerable: false });
  return results;
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const usageError = flag => { console.error('Invalid or missing value for ' + flag); process.exit(2); };
  // #10196: validate the actual lane and shard, including --flag=value.
  function filterValue(flag) {
    const flags = args.filter(a => a === flag || a.startsWith(flag + '='));
    if (!flags.length) return null;
    const value = flags[0] === flag ? getArg(flag) : flags[0].slice(flag.length + 1);
    if (flags.length !== 1 || !value || value.startsWith('--')) usageError(flag);
    return value;
  }
  const lane = filterValue('--lane');
  if (lane && !['pr-fast','pr-full','cpp-native','browser','nightly'].includes(lane)) usageError('--lane');
  for (const [flag, min] of [['--jobs',1], ['--timeout-ms',1000]]) {
    const raw = getArg(flag);
    if (args.includes(flag) && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min)) usageError(flag);
  }
  // #10196: a misspelled owner must not turn a gate into an empty
  // successful run (tests/validation/run-registry-lpt.test.mjs).
  const owner = filterValue('--owner');
  const registries = loadRegistries();
  if (owner && !registries.some(reg => reg.owner === owner)) usageError('--owner');
  const shard = filterValue('--shard');
  function requireSelection(count) {
    if ((owner || shard) && count === 0) {
      console.error('[run-registry] No tests selected by --owner or --shard in the requested lane');
      process.exit(2);
    }
  }
  const jsonOut = getArg('--json-out');
  const jobsArg = Number.parseInt(getArg('--jobs') || process.env.HEX_REGISTRY_JOBS || '', 10);
  const jobs = Number.isFinite(jobsArg) && jobsArg >= 1 ? jobsArg : Math.max(1, (os.availableParallelism?.() || os.cpus().length || 2));
  const timeoutArg = Number.parseInt(getArg('--timeout-ms') || '', 10);
  const timeoutMs = Number.isFinite(timeoutArg) && timeoutArg >= 1000 ? timeoutArg : DEFAULT_TIMEOUT_MS;
  const dryRun = args.includes('--dry-run');
  const shardStrategy = getArg('--shard-strategy') || 'lpt';
  const batch = !args.includes('--no-batch') && process.env.HEX_REGISTRY_BATCH !== '0';
  const onWarning = (msg) => console.warn(`[run-registry] WARNING: ${msg}`);

  if (args.includes('--list')) {
    const entries = selectEntries({ registries, lane, owner, shard, shardStrategy, onWarning });
    requireSelection(entries.length);
    for (const e of entries) console.log(`${e.lane}\t${e.runner}\t${e.path}${e.knownFailing ? '\t(known-failing)' : ''}`);
    process.exit(0);
  }

  let done = 0;
  let lastProgress = Date.now();
  // REG-CLI-CANCEL: detached test groups do not receive signals sent to this
  // runner. Stop queued work and reap owned groups before reporting exit.
  const cancellation = new AbortController();
  const onInt = () => cancellation.abort('SIGINT');
  const onTerm = () => cancellation.abort('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const res = await runRegistry({
    cancellation: cancellation.signal,
    registries, lane, owner, shard, dryRun, jobs, timeoutMs, shardStrategy, onWarning, batch,
    onResult: () => {
      done += 1;
      // Heartbeat every 60s so CI logs show liveness without streaming per-test lines.
      if (Date.now() - lastProgress > 60_000) {
        lastProgress = Date.now();
        console.log(`[run-registry] progress ${done} entries done`);
      }
    },
  });

  process.removeListener('SIGINT', onInt);
  process.removeListener('SIGTERM', onTerm);
  if (cancellation.signal.aborted) {
    console.error('[run-registry] cancelled: ' + cancellation.signal.reason);
    process.exit(cancellation.signal.reason === 'SIGINT' ? 130 : 143);
  }
  requireSelection(res.selected);
  for (const d of res.details) {
    if (d.status === 'failed') {
      console.error(`FAIL ${d.path}${d.reason ? ` (${d.reason})` : ''}\n${d.tail || ''}\n`);
    } else if (d.status === 'expired-known-failing') {
      console.error(`FAIL ${d.path}: known-failing deadline expired on ${d.expires}${d.passedNow ? ' (test now passes: remove the knownFailing marker)' : ''}`);
    } else if (d.status === 'skipped') {
      console.log(`${d.reason} ${d.path}`);
    } else if (d.status === 'known-failing') {
      console.log(`KNOWN-FAILING (expires ${d.expires}) ${d.path}: ${d.reason}`);
    } else if (d.status === 'xpass') {
      console.log(`XPASS (known-failing now passes; remove marker) ${d.path}`);
    }
  }
  const slowest = res.details.filter((d) => d.durationMs).sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
  if (slowest.length) console.log(`[run-registry] slowest: ${slowest.map((d) => `${d.path}=${formatSeconds(d.durationMs)}`).join(', ')}`);
  if (res.batching?.chunks) console.log(`[run-registry] batching: chunks=${res.batching.chunks} batchedPass=${res.batching.batchedPass} rerunUnbatched=${res.batching.rerun}`);
  console.log(`[run-registry] lane=${lane || 'all'} shard=${shard || 'all'} selected=${res.selected} passed=${res.passed} failed=${res.failed} skipped=${res.skipped} knownFailing=${res.knownFailing} xpass=${res.xpass} expiredKnownFailing=${res.expiredKnownFailing} jobs=${jobs} duration=${formatSeconds(res.durationMs)}`);
  if (jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
    fs.writeFileSync(jsonOut, `${JSON.stringify({ ...res, details: res.details.map(({ tail, ...rest }) => (rest.status === 'failed' ? { ...rest, tail } : rest)) }, null, 2)}\n`);
  }
  process.exit(res.failed > 0 ? 1 : 0);
}
