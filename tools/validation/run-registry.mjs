#!/usr/bin/env node
/**
 * WO-2 Test Registry Runner (L5).
 *
 * Executes tests registered under tests/registry/*.json by lane and optional shard.
 * Usage:
 *   node tools/validation/run-registry.mjs --lane pr-fast [--shard 1/4] [--owner WO-2]
 *        [--jobs N] [--timeout-ms MS] [--json-out file] [--list] [--dry-run]
 *
 * Output is quiet: one summary line, plus the bounded output tail of every failure.
 *
 * Optional entry fields: `timeoutMs` (per-entry budget, default 300000) and
 * `serial: true` (run alone after the parallel pool; for tests that rebuild
 * shared outputs such as .runtime-build/ or userscript/*).
 *
 * known-failing entries (`knownFailing: { reason, owner, expires: YYYY-MM-DD }`):
 *   - still executed; a failure is reported as KNOWN-FAILING and does not fail the run;
 *   - a pass is reported as XPASS (remove the knownFailing marker) and does not fail the run;
 *   - once `expires` is in the past (or missing/malformed) the entry fails the run.
 */
import { spawn, spawnSync } from 'node:child_process';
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

let clangAvailable = null;
export function checkNeeds(needs = [], repoRoot = DEFAULT_ROOT) {
  for (const need of needs) {
    if (need === 'fixtures:large') {
      if (!fs.existsSync(path.join(repoRoot, 'tests/.real-fixtures/battlecats'))) {
        return { ok: false, reason: 'SKIP[needs:fixtures:large]' };
      }
    } else if (need === 'clang') {
      if (clangAvailable === null) {
        const r = spawnSync('clang++', ['--version'], { stdio: 'ignore' });
        clangAvailable = !r.error && r.status === 0;
      }
      if (!clangAvailable) return { ok: false, reason: 'SKIP[needs:clang]' };
    } else if (need === 'playwright') {
      if (!fs.existsSync(path.join(repoRoot, 'node_modules/playwright'))) {
        return { ok: false, reason: 'SKIP[needs:playwright]' };
      }
    } else if (need === 'wasm-build') {
      if (!fs.existsSync(path.join(repoRoot, 'wasm/hex_engine.wasm'))) {
        return { ok: false, reason: 'SKIP[needs:wasm-build]' };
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

/**
 * Deterministic entry selection. Shards are a round-robin split of the
 * path-sorted lane, so the union of shards 1..n is exactly the lane and the
 * shards are pairwise disjoint.
 */
export function selectEntries({ repoRoot = DEFAULT_ROOT, lane = null, owner = null, shard = null, registries = null } = {}) {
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
  if (sh) entries = entries.filter((_, i) => (i % sh.total) === (sh.index - 1));
  return entries;
}

export function commandForEntry(entry) {
  if (entry.runner === 'node-test') return { cmd: process.execPath, args: ['--test', entry.path] };
  if (entry.runner === 'node-script') return { cmd: process.execPath, args: [entry.path] };
  if (entry.runner === 'cpp-native') {
    return { cmd: process.execPath, args: ['scripts/run-cpp-native-tests.mjs', '--filter', path.basename(entry.path)] };
  }
  return null;
}

function appendTail(buf, chunk) {
  const next = Buffer.concat([buf, chunk]);
  return next.length <= TAIL_BYTES ? next : next.subarray(next.length - TAIL_BYTES);
}

function runProcess(cmd, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = Buffer.alloc(0);
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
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
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    child.stdout.on('data', (c) => { out = appendTail(out, c); });
    child.stderr.on('data', (c) => { out = appendTail(out, c); });
    child.on('error', (err) => { out = appendTail(out, Buffer.from(`\n${err.message}\n`)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Reap any grandchildren the test left behind (servers, workers).
      if (process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none left */ } }
      const tail = out.toString('utf8').trim().split('\n').slice(-TAIL_LINES).join('\n');
      resolve({ code, signal, timedOut, durationMs: Date.now() - started, tail });
    });
  });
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
  lane = null,
  owner = null,
  shard = null,
  dryRun = false,
  jobs = 1,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = new Date(),
  registries = null,
  onResult = null,
} = {}) {
  const started = Date.now();
  const entries = selectEntries({ repoRoot, lane, owner, shard, registries });
  const results = {
    lane, shard, selected: entries.length,
    passed: 0, failed: 0, skipped: 0, knownFailing: 0, xpass: 0, expiredKnownFailing: 0,
    durationMs: 0, details: [],
  };

  const runOne = async (entry) => {
    const needCheck = checkNeeds(entry.needs || [], repoRoot);
    let detail;
    if (entry.knownFailing && isKnownFailingExpired(entry.knownFailing, now) && dryRun) {
      detail = { status: 'expired-known-failing', expires: entry.knownFailing.expires || '(missing)' };
    } else if (!needCheck.ok) {
      // Expired known-failing deadlines still fail even when prerequisites are absent.
      detail = entry.knownFailing && isKnownFailingExpired(entry.knownFailing, now)
        ? { status: 'expired-known-failing', expires: entry.knownFailing.expires || '(missing)' }
        : { status: 'skipped', reason: needCheck.reason };
    } else if (dryRun) {
      detail = { status: 'dry-run' };
    } else {
      const command = commandForEntry(entry);
      if (!command) {
        detail = { status: 'failed', reason: `unknown runner: ${entry.runner}` };
      } else {
        const proc = await runProcess(command.cmd, command.args, {
          cwd: repoRoot,
          timeoutMs: Number(entry.timeoutMs) > 0 ? Number(entry.timeoutMs) : timeoutMs,
        });
        detail = { ...classifyResult(entry, proc, now), durationMs: proc.durationMs };
      }
    }
    detail = { path: entry.path, runner: entry.runner, registry: entry.registry, ...detail };
    if (onResult) onResult(detail);
    return detail;
  };
  // `serial: true` entries share mutable build outputs (e.g. .runtime-build/,
  // userscript/*) and run alone, after the parallel pool has drained.
  const parallelEntries = entries.filter((e) => !e.serial);
  const serialEntries = entries.filter((e) => e.serial);
  const details = [
    ...(await mapPool(parallelEntries, jobs, runOne)),
    ...(await mapPool(serialEntries, 1, runOne)),
  ];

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
  return results;
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const lane = getArg('--lane');
  const owner = getArg('--owner');
  const shard = getArg('--shard');
  const jsonOut = getArg('--json-out');
  const jobsArg = Number.parseInt(getArg('--jobs') || process.env.HEX_REGISTRY_JOBS || '', 10);
  const jobs = Number.isFinite(jobsArg) && jobsArg >= 1 ? jobsArg : Math.max(1, (os.availableParallelism?.() || os.cpus().length || 2));
  const timeoutArg = Number.parseInt(getArg('--timeout-ms') || '', 10);
  const timeoutMs = Number.isFinite(timeoutArg) && timeoutArg >= 1000 ? timeoutArg : DEFAULT_TIMEOUT_MS;
  const dryRun = args.includes('--dry-run');

  if (args.includes('--list')) {
    for (const e of selectEntries({ lane, owner, shard })) console.log(`${e.lane}\t${e.runner}\t${e.path}${e.knownFailing ? '\t(known-failing)' : ''}`);
    process.exit(0);
  }

  let done = 0;
  let lastProgress = Date.now();
  const res = await runRegistry({
    lane, owner, shard, dryRun, jobs, timeoutMs,
    onResult: () => {
      done += 1;
      // Heartbeat every 60s so CI logs show liveness without streaming per-test lines.
      if (Date.now() - lastProgress > 60_000) {
        lastProgress = Date.now();
        console.log(`[run-registry] progress ${done} entries done`);
      }
    },
  });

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
  console.log(`[run-registry] lane=${lane || 'all'} shard=${shard || 'all'} selected=${res.selected} passed=${res.passed} failed=${res.failed} skipped=${res.skipped} knownFailing=${res.knownFailing} xpass=${res.xpass} expiredKnownFailing=${res.expiredKnownFailing} jobs=${jobs} duration=${formatSeconds(res.durationMs)}`);
  if (jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
    fs.writeFileSync(jsonOut, `${JSON.stringify({ ...res, details: res.details.map(({ tail, ...rest }) => (rest.status === 'failed' ? { ...rest, tail } : rest)) }, null, 2)}\n`);
  }
  process.exit(res.failed > 0 ? 1 : 0);
}
