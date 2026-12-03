#!/usr/bin/env node
/**
 * WO-2 Test Registry Runner (L5).
 *
 * Executes tests registered under tests/registry/*.json by lane and optional shard.
 * Usage:
 *   node tools/validation/run-registry.mjs --lane pr-fast [--shard 1/4] [--owner WO-2] [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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

export function checkNeeds(needs = [], repoRoot = DEFAULT_ROOT) {
  for (const need of needs) {
    if (need === 'fixtures:large') {
      if (!fs.existsSync(path.join(repoRoot, 'tests/.real-fixtures/battlecats'))) {
        return { ok: false, reason: 'SKIP[needs:fixtures:large]' };
      }
    } else if (need === 'clang') {
      const r = spawnSync('clang++', ['--version'], { stdio: 'ignore' });
      if (r.status !== 0) return { ok: false, reason: 'SKIP[needs:clang]' };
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

export function runRegistry({
  repoRoot = DEFAULT_ROOT,
  lane = null,
  owner = null,
  shard = null,
  dryRun = false,
  now = new Date(),
} = {}) {
  const regs = loadRegistries(repoRoot);
  let entries = [];
  for (const reg of regs) {
    if (owner && reg.owner !== owner) continue;
    for (const entry of reg.tests) {
      if (lane && entry.lane !== lane) continue;
      entries.push({ ...entry, owner: reg.owner });
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  if (shard) {
    const m = String(shard).match(/^(\d+)\/(\d+)$/);
    if (!m) throw new Error(`Invalid --shard format: ${shard} (expected i/n, 1-indexed)`);
    const idx = Number(m[1]);
    const total = Number(m[2]);
    if (idx < 1 || idx > total) throw new Error(`Invalid shard range: ${shard}`);
    entries = entries.filter((_, i) => (i % total) === (idx - 1));
  }

  const results = { passed: 0, failed: 0, skipped: 0, knownFailing: 0, expiredKnownFailing: 0, details: [] };
  for (const entry of entries) {
    if (entry.knownFailing && isKnownFailingExpired(entry.knownFailing, now)) {
      results.expiredKnownFailing += 1;
      results.failed += 1;
      results.details.push({ path: entry.path, status: 'expired-known-failing', expires: entry.knownFailing.expires });
      continue;
    }
    const needCheck = checkNeeds(entry.needs || [], repoRoot);
    if (!needCheck.ok) {
      results.skipped += 1;
      results.details.push({ path: entry.path, status: 'skipped', reason: needCheck.reason });
      continue;
    }
    if (dryRun) {
      results.passed += 1;
      results.details.push({ path: entry.path, status: 'dry-run' });
      continue;
    }

    let cmd = process.execPath;
    let args = [];
    if (entry.runner === 'node-test') {
      args = ['--test', entry.path];
    } else if (entry.runner === 'node-script') {
      args = [entry.path];
    } else if (entry.runner === 'cpp-native') {
      cmd = process.execPath;
      args = ['scripts/run-cpp-native-tests.mjs', '--filter', path.basename(entry.path)];
    } else {
      results.failed += 1;
      results.details.push({ path: entry.path, status: 'failed', reason: `unknown runner: ${entry.runner}` });
      continue;
    }

    const res = spawnSync(cmd, args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (res.status === 0) {
      results.passed += 1;
      results.details.push({ path: entry.path, status: 'passed' });
    } else if (entry.knownFailing) {
      results.knownFailing += 1;
      results.details.push({ path: entry.path, status: 'known-failing', reason: entry.knownFailing.reason, expires: entry.knownFailing.expires });
    } else {
      results.failed += 1;
      const tail = String(res.stderr || res.stdout || '').trim().split('\n').slice(-20).join('\n');
      results.details.push({ path: entry.path, status: 'failed', tail });
    }
  }
  return results;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const lane = getArg('--lane');
  const owner = getArg('--owner');
  const shard = getArg('--shard');
  const dryRun = args.includes('--dry-run');
  const res = runRegistry({ lane, owner, shard, dryRun });
  for (const d of res.details) {
    if (d.status === 'failed') {
      console.error(`FAIL ${d.path}\n${d.tail || d.reason || ''}`);
    } else if (d.status === 'expired-known-failing') {
      console.error(`FAIL ${d.path}: known-failing expired on ${d.expires}`);
    } else if (d.status === 'skipped') {
      console.log(`${d.reason} ${d.path}`);
    } else if (d.status === 'known-failing') {
      console.log(`KNOWN-FAILING (expires ${d.expires}) ${d.path}: ${d.reason}`);
    }
  }
  console.log(`[run-registry] lane=${lane || 'all'} passed=${res.passed} failed=${res.failed} skipped=${res.skipped} knownFailing=${res.knownFailing}`);
  if (res.failed > 0) process.exit(1);
}
