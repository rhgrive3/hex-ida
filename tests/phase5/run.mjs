import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

export function discoverPhase5Tests(root = DIRECTORY) {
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
    throw new TypeError('usage: node tests/phase5/run.mjs [--group <relative-directory>]');
  }
  return argv[1].replace(/\/$/, '');
}

export function runPhase5Tests(argv = process.argv.slice(2), { root = DIRECTORY } = {}) {
  const all = discoverPhase5Tests(root);
  if (all.length === 0) throw new Error('phase5: no contract tests discovered');
  const group = selectedGroup(argv);
  const selected = group == null ? all : all.filter((file) => {
    const relative = path.relative(root, file).replaceAll('\\', '/');
    return relative === `${group}.test.mjs` || relative.startsWith(`${group}/`);
  });
  if (selected.length === 0) throw new Error(`phase5: group has no discovered tests: ${group}`);
  for (const file of selected) process.stdout.write(`[phase5] ${path.relative(root, file).replaceAll('\\', '/')}\n`);
  const isSerialSensitive = (file) => /(?:^|\/)?(?:performance|benchmark|verif(?:ier|ication))\/|budget\.test\.mjs$/i.test(path.relative(root, file).replaceAll('\\', '/'));
  const serialFiles = selected.filter(isSerialSensitive);
  const parallelFiles = selected.filter((file) => !isSerialSensitive(file));
  const concurrency = Math.max(1, Math.min(4, os.availableParallelism()));
  const batches = [];
  if (parallelFiles.length > 0) batches.push({ concurrency: Math.min(parallelFiles.length, concurrency), files: parallelFiles });
  if (serialFiles.length > 0) batches.push({ concurrency: 1, files: serialFiles });
  let failedStatus = null;
  for (const batch of batches) {
    const child = spawnSync(process.execPath, ['--test', `--test-concurrency=${batch.concurrency}`, ...batch.files], {
      cwd: path.resolve(root, '../..'),
      encoding: 'utf8',
      stdio: 'inherit',
    });
    if (child.error) throw child.error;
    if (child.status !== 0 && failedStatus === null) failedStatus = child.status ?? 'signal';
  }
  if (failedStatus !== null) throw new Error(`phase5: test runner failed with status ${failedStatus}`);
  console.log(`phase5: PASS (${selected.length}/${all.length} discovered test files${group ? `, group ${group}` : ''})`);
  return Object.freeze({ selected: selected.length, total: all.length, group });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runPhase5Tests();
