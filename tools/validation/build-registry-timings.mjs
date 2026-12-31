#!/usr/bin/env node
/**
 * Builds tools/validation/registry-timings.json from run-registry --json-out
 * summaries (for example the `registry-pr-fast-{1..4}` / `registry-pr-full-{1..4}`
 * CI artifacts). The table only feeds the LPT shard split in run-registry.mjs;
 * it never changes which tests run, so stale or missing rows are harmless.
 *
 * Usage:
 *   node tools/validation/build-registry-timings.mjs --out tools/validation/registry-timings.json \
 *        --run <github-run-id> [--run <id> ...] <summary.json> [<summary.json> ...]
 *
 * Summaries are treated as untrusted data: only details[].path (string) and
 * details[].durationMs (positive finite number) are read.
 */
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

export const TIMINGS_SCHEMA = 'hex.registry-timings.v1';

export function buildTimingTable(summaries, generatedFrom = []) {
  const durations = new Map();
  for (const summary of summaries) {
    const details = Array.isArray(summary?.details) ? summary.details : [];
    for (const d of details) {
      if (typeof d?.path !== 'string' || d.path === '') continue;
      const ms = d.durationMs;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) continue;
      // Several sources for one path: keep the larger observation (conservative).
      durations.set(d.path, Math.max(durations.get(d.path) || 0, Math.max(1, Math.round(ms))));
    }
  }
  const durationsMs = {};
  for (const key of [...durations.keys()].sort()) durationsMs[key] = durations.get(key);
  return { schema: TIMINGS_SCHEMA, generatedFrom: [...generatedFrom], durationsMs };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  let out = 'tools/validation/registry-timings.json';
  const runs = [];
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out') out = args[++i];
    else if (args[i] === '--run') runs.push(args[++i]);
    else files.push(args[i]);
  }
  if (files.length === 0) { console.error('usage: build-registry-timings.mjs [--out f] [--run id]... <summary.json>...'); process.exit(2); }
  const table = buildTimingTable(files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))), runs);
  // REG-TIMINGS-PUBLISH: empty input and short writes must never replace usable
  // shard weights. See tests/validation/run-registry-lpt.test.mjs.
  if (Object.keys(table.durationsMs).length === 0) throw new Error('No usable timing observations');
  // Follow existing regular-file symlinks, as the previous direct writer did.
  const target = fs.lstatSync(out, { throwIfNoEntry: false })?.isSymbolicLink()
    ? fs.realpathSync(out) : path.resolve(out);
  const previous = fs.lstatSync(target, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw new Error('Timing output must be a regular file');
  // One rename cannot atomically replace multiple hardlink names. Refuse rather
  // than silently leaving other consumers on the old table.
  if (previous?.nlink > 1) throw new Error('Cannot atomically update a hard-linked timing output');
  if (previous) fs.accessSync(target, fs.constants.W_OK);
  const stage = fs.mkdtempSync(path.join(path.dirname(target), '.registry-timings-'));
  try {
    const file = path.join(stage, 'timings.json');
    fs.writeFileSync(file, `${JSON.stringify(table, null, 2)}\n`, { mode: previous?.mode ?? 0o666 });
    // Creation applies the caller's umask. For an existing file, preserve its
    // ordinary permission bits, not its privileged bits.
    if (previous) fs.chmodSync(file, previous.mode & 0o777);
    fs.renameSync(file, target);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  console.log(`wrote ${out}: ${Object.keys(table.durationsMs).length} paths from ${files.length} summaries`);
}
