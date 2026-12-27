#!/usr/bin/env node
/**
 * Cross-binary accuracy planner.
 *
 *   node scripts/accuracy-plan.mjs keys
 *     -> GitHub output lines: `keys=<json {"<Target>-<partition>": key}>`,
 *        `node=<process.version>`, `restore=<json [{id,key,path}]>`.
 *   node scripts/accuracy-plan.mjs matrix [--dir .]
 *     -> after the exact-key restores and validation, emits `matrix=` (only
 *        the missing partitions; heavy Pinpoint partitions first = LPT order),
 *        `misses=<n>` and `hits=<n>`.
 *
 * Exact keys only (no restore-keys); a missing or invalid restored result is
 * simply measured again. The aggregate job still validates all 24 results.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { partitionDigest } from './accuracy-partition-cache-key.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export const TARGETS = Object.freeze([
  Object.freeze({ name: 'BattleCats', fixture: 'battlecats', file: 'battlecats', oracle: 'tests/oracle.battlecats.ci.json.gz' }),
  Object.freeze({ name: 'YWP', fixture: 'YWP', file: 'YWP', oracle: 'tests/oracle.YWP.ci.json.gz' }),
  Object.freeze({ name: 'TsumTsum', fixture: 'TsumTsum', file: 'bainary-test', oracle: 'tests/oracle.TsumTsum.ci.json.gz' }),
]);
// Heavy partitions get a runner each, longest first (LPT); the five light
// partitions of a target share one runner (they were ~7% of the compute but
// held 15 of 24 runners).
export const HEAVY_PARTITIONS = Object.freeze(['pinpoint', 'pinpoint-partial-full', 'pinpoint-full']);
export const LIGHT_PARTITIONS = Object.freeze(['core', 'pseudoc-0', 'pseudoc-1', 'pseudoc-2', 'pseudoc-3']);
export const ALL_PARTITIONS = Object.freeze([...HEAVY_PARTITIONS, ...LIGHT_PARTITIONS]);

export const resultFile = (target, partition) => `accuracy-part-${target}-${partition}.json`;

export function resultKeys({
  root = ROOT, runnerOs = process.env.RUNNER_OS || process.platform,
  runnerArch = process.env.RUNNER_ARCH || process.arch, digest = partitionDigest,
  oraclePythonVersion = process.env.ORACLE_PYTHON_VERSION,
  oracleInputHash = process.env.ORACLE_INPUT_HASH,
} = {}) {
  // #10194 B-R5-003: callers outside main must also reject an unspecified
  // oracle instead of sharing one cache key (tests/ci/issue-10194-build-audit.test.mjs).
  if (typeof oraclePythonVersion !== 'string' || !oraclePythonVersion.trim()
      || typeof oracleInputHash !== 'string' || !/^[a-f0-9]{64}$/.test(oracleInputHash)) {
    throw new Error('accuracy result keys require the exact oracle Python version and input hash');
  }
  const digests = new Map(ALL_PARTITIONS.map((partition) => [partition, digest(root, partition)]));
  const keys = {};
  for (const target of TARGETS) {
    for (const partition of ALL_PARTITIONS) {
      keys[`${target.name}-${partition}`] = `accuracy-result-v9-${runnerOs}-${runnerArch}-${target.name}-${partition}-oracle-v3-py${oraclePythonVersion}-${oracleInputHash}-${digests.get(partition)}`;
    }
  }
  return keys;
}

// `present` = set of "<Target>-<partition>" whose restored result validated.
export function missMatrix(present) {
  const include = [];
  for (const partition of HEAVY_PARTITIONS) {
    for (const target of TARGETS) {
      if (!present.has(`${target.name}-${partition}`)) {
        include.push({ target, kind: 'heavy', label: partition, partitions: partition });
      }
    }
  }
  for (const target of TARGETS) {
    const missing = LIGHT_PARTITIONS.filter((partition) => !present.has(`${target.name}-${partition}`));
    if (missing.length) include.push({ target, kind: 'light', label: 'light', partitions: missing.join(' ') });
  }
  return { include };
}

function writeOutputs(lines) {
  const text = `${lines.join('\n')}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  const dir = rest.length === 0 ? '.' : rest[1];
  if (command === 'keys' && !rest.length) {
    const keys = resultKeys();
    writeOutputs([`keys=${JSON.stringify(keys)}`, `node=${process.version}`]);
  } else if (command === 'matrix' && (!rest.length ||
      (rest.length === 2 && rest[0] === '--dir' && dir.trim() && !dir.startsWith('--')))) {
    const present = new Set();
    for (const target of TARGETS) {
      for (const partition of ALL_PARTITIONS) {
        if (fs.existsSync(path.join(dir, resultFile(target.name, partition)))) present.add(`${target.name}-${partition}`);
      }
    }
    const matrix = missMatrix(present);
    const misses = TARGETS.length * ALL_PARTITIONS.length - present.size;
    writeOutputs([`matrix=${JSON.stringify(matrix)}`, `misses=${misses}`, `hits=${present.size}`]);
  } else {
    console.error('Usage: accuracy-plan.mjs keys | matrix [--dir DIR]');
    process.exit(2);
  }
}
