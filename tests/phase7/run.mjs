import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

/**
 * Canonical Phase 7 test runner.
 *
 * Discovery is recursive over the whole owned subtree. Phase 4 shipped nested
 * owned tests the canonical runner never discovered, so they passed locally and
 * were invisible to CI (EP-005); tests/phase7/foundation/discovery.test.mjs
 * asserts a sentinel in every allowed subtree is reachable from here.
 */
export function discoverPhase7Tests(root = DIRECTORY) {
  const discovered = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith('.test.mjs')) discovered.push(absolute);
    }
  }
  visit(root);
  return discovered.sort((left, right) => Buffer.from(left).compare(Buffer.from(right)));
}

function selectedGroup(argv) {
  if (argv.length === 0) return null;
  if (argv.length !== 2 || argv[0] !== '--group' || !/^[a-z0-9][a-z0-9/-]*$/.test(argv[1])) {
    throw new TypeError('usage: node tests/phase7/run.mjs [--group <relative-directory>]');
  }
  return argv[1].replace(/\/$/, '');
}

export function runPhase7Tests(argv = process.argv.slice(2), { root = DIRECTORY } = {}) {
  const all = discoverPhase7Tests(root);
  if (all.length === 0) throw new Error('phase7: no contract tests discovered');
  const group = selectedGroup(argv);
  const selected = group == null ? all : all.filter((file) => {
    const relative = path.relative(root, file).replaceAll('\\', '/');
    return relative === `${group}.test.mjs` || relative.startsWith(`${group}/`);
  });
  if (selected.length === 0) throw new Error(`phase7: group has no discovered tests: ${group}`);
  for (const file of selected) process.stdout.write(`[phase7] ${path.relative(root, file).replaceAll('\\', '/')}\n`);
  // The spec reporter preserves full diagnostic lines; the metrics ledger the
  // release verifier consumes is larger than TAP will keep on one line.
  const isExclusive = (file) => {
    const rel = path.relative(root, file).replaceAll('\\', '/');
    return rel === 'foundation/handoff-contract.test.mjs'
      || rel.startsWith('verifier/') || rel.includes('/verifier/')
      || rel.startsWith('performance/') || rel.includes('/performance/')
      || /(?:^|\/)benchmark(?:\/|$)/.test(rel)
      || /budget\.test\.mjs$/i.test(rel);
  };
  const maxConcurrency = Math.max(1, Math.min(4, os.availableParallelism()));
  const ordinary = selected.filter((file) => !isExclusive(file));
  const exclusive = selected.filter((file) => isExclusive(file));
  const batches = [];
  if (ordinary.length > 0) batches.push({ files: ordinary, concurrency: Math.min(ordinary.length, maxConcurrency) });
  if (exclusive.length > 0) batches.push({ files: exclusive, concurrency: 1 });
  let failedStatus = null;
  for (const batch of batches) {
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=spec', `--test-concurrency=${batch.concurrency}`, ...batch.files], {
      cwd: path.resolve(root, '../..'),
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
    });
    if (child.stderr) process.stderr.write(child.stderr);
    if (child.stdout) process.stdout.write(child.stdout);
    if (child.error) throw child.error;
    if (child.status !== 0 && failedStatus === null) failedStatus = child.status ?? 'signal';
  }
  if (failedStatus !== null) throw new Error(`phase7: test runner failed with status ${failedStatus}`);
  console.log(`phase7: PASS (${selected.length}/${all.length} discovered test files${group ? `, group ${group}` : ''})`);
  return Object.freeze({ selected: selected.length, total: all.length, group });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runPhase7Tests();
  } catch (error) {
    // #10098: let the pending spec report drain to Stage 2's pipe on failure.
    // An uncaught exception exits before the last diagnostics reach the reader.
    process.exitCode = 1;
    console.error(error);
  }
}
