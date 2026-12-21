#!/usr/bin/env node
/**
 * WO-2 G-REGISTERED Gate (L5).
 *
 * Ensures every test file in the repository is registered exactly once in
 * tests/registry/*.json, no dangling registry entries exist, all known-failing
 * entries have valid non-expired deadlines, and the unregistered test count
 * never increases above tools/validation/unregistered-tests-baseline.json.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isKnownFailingExpired, loadRegistries, validateNodeFlags, validateScriptArgs } from './run-registry.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_REL = 'tools/validation/unregistered-tests-baseline.json';
const VALID_LANES = new Set(['pr-fast', 'pr-full', 'cpp-native', 'browser', 'nightly']);
const VALID_RUNNERS = new Set(['node-test', 'node-script', 'cpp-native']);

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

export function discoverTestFiles(repoRoot = DEFAULT_ROOT) {
  const found = [];

  function walk(relDir) {
    const abs = path.join(repoRoot, relDir);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.real-fixtures') continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(rel);
      } else if (entry.isFile()) {
        if (rel.endsWith('.test.mjs')) {
          found.push(rel);
        } else if (rel.startsWith('cpp/tests/') && entry.name.endsWith('_native.cpp')) {
          found.push(rel);
        } else if (rel.startsWith('tests/') && entry.name.endsWith('.mjs')) {
          if (rel.includes('/support/') || rel.includes('/fixtures/') || entry.name === 'run.mjs' || entry.name === 'check.mjs') continue;
          const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
          if (/\bnode:test\b|\bnode:assert\b|\bassert\./.test(content)) {
            found.push(rel);
          }
        }
      }
    }
  }

  walk('tests');
  walk('cpp/tests');
  return [...new Set(found)].sort(cmp);
}

export function checkTestRegistry({ repoRoot = DEFAULT_ROOT, baselinePath = null, now = new Date() } = {}) {
  const regs = loadRegistries(repoRoot);
  const discovered = discoverTestFiles(repoRoot);
  const discoveredSet = new Set(discovered);

  const seen = new Map();
  const duplicates = [];
  const dangling = [];
  const invalidEntries = [];
  const expiredKnownFailing = [];

  for (const reg of regs) {
    for (const entry of reg.tests) {
      const p = String(entry?.path || '');
      if (!p) {
        invalidEntries.push(`${reg.file}: missing path`);
        continue;
      }
      if (!VALID_LANES.has(entry.lane)) {
        invalidEntries.push(`${reg.file}:${p}: invalid lane "${entry.lane}"`);
      }
      if (!VALID_RUNNERS.has(entry.runner)) {
        invalidEntries.push(`${reg.file}:${p}: invalid runner "${entry.runner}"`);
      }
      const argError = validateScriptArgs(entry);
      if (argError) invalidEntries.push(`${reg.file}:${p}: ${argError}`);
      const flagCheck = validateNodeFlags(entry);
      if (!flagCheck.ok) {
        invalidEntries.push(`${reg.file}:${p}: ${flagCheck.error}`);
      }
      if (seen.has(p)) {
        duplicates.push(`${p} (in ${seen.get(p)} and ${reg.file})`);
      } else {
        seen.set(p, reg.file);
      }
      if (!fs.existsSync(path.join(repoRoot, p))) {
        dangling.push(`${p} (listed in ${reg.file})`);
      }
      if (entry.knownFailing) {
        if (!entry.knownFailing.reason || !entry.knownFailing.owner) {
          invalidEntries.push(`${reg.file}:${p}: knownFailing requires reason and owner`);
        }
        if (isKnownFailingExpired(entry.knownFailing, now)) {
          expiredKnownFailing.push(`${p} (expired ${entry.knownFailing.expires || 'missing'})`);
        }
      }
    }
  }

  // Validate suiteHost references after all registries are loaded so entry order cannot hide errors.
  const entriesByPath = new Map();
  for (const reg of regs) {
    for (const entry of reg.tests) {
      const p = String(entry?.path || '');
      if (p && !entriesByPath.has(p)) entriesByPath.set(p, { entry, file: reg.file });
    }
  }
  // Parse each suite once, without loading its dependencies or running test code.
  // Only real ESM edges can justify running a child through the host.
  const hostImports = new Map();
  const importsOf = (file) => {
    if (!hostImports.has(file)) {
      const { buildSync } = createRequire(import.meta.url)('esbuild');
      const { metafile } = buildSync({
        stdin: { contents: fs.readFileSync(file, 'utf8'), sourcefile: file },
        bundle: true, external: ['*'], format: 'esm', platform: 'node',
        metafile: true, write: false, logLevel: 'silent',
      });
      const imports = Object.values(metafile.inputs)[0].imports;
      hostImports.set(file, new Set(imports
        .filter(({ kind }) => kind === 'import-statement' || kind === 'dynamic-import')
        .map(({ path }) => path)));
    }
    return hostImports.get(file);
  };
  const sameNeeds = (a, b) => {
    const sa = [...new Set(Array.isArray(a) ? a : [])].sort(cmp);
    const sb = [...new Set(Array.isArray(b) ? b : [])].sort(cmp);
    return sa.length === sb.length && sa.every((v, idx) => v === sb[idx]);
  };
  for (const reg of regs) {
    for (const entry of reg.tests) {
      if (entry.suiteHost === undefined) continue;
      const p = String(entry?.path || '');
      const host = entry.suiteHost;
      if (entry.runner !== 'node-script') {
        invalidEntries.push(`${reg.file}:${p}: suiteHost is only supported for runner "node-script"`);
      } else if (typeof host !== 'string' || !host || host === p) {
        invalidEntries.push(`${reg.file}:${p}: suiteHost must be a different non-empty registered test path`);
      } else if (path.posix.dirname(host) !== path.posix.dirname(p)) {
        invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" must live in the same directory`);
      } else {
        const hostRec = entriesByPath.get(host);
        const hostAbs = path.join(repoRoot, host);
        if (!hostRec || !fs.existsSync(hostAbs)) {
          invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" must exist and be registered`);
        } else if (hostRec.entry.runner !== 'node-script') {
          invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" must use runner "node-script"`);
        } else if (hostRec.entry.lane !== entry.lane) {
          invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" lane "${hostRec.entry.lane}" must match "${entry.lane}"`);
        } else if (hostRec.entry.suiteHost !== undefined) {
          invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" cannot chain to another suiteHost`);
        } else if (hostRec.entry.knownFailing) {
          invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" cannot be marked knownFailing`);
        } else if (!sameNeeds(hostRec.entry.needs, entry.needs)) {
          invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" needs must match entry needs`);
        } else {
          const expectedSpec = `./${path.posix.basename(p)}`;
          try {
            if (!importsOf(hostAbs).has(expectedSpec)) {
              invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" does not import ${expectedSpec}`);
            }
          } catch (error) {
            invalidEntries.push(`${reg.file}:${p}: cannot parse suiteHost "${host}": ${error.message}`);
          }
        }
      }
    }
  }

  const unregistered = discovered.filter((f) => !seen.has(f));
  const resolvedBaselinePath = baselinePath || path.join(repoRoot, BASELINE_REL);
  let baselineCount = 0;
  let baselineSet = new Set();
  if (fs.existsSync(resolvedBaselinePath)) {
    const raw = JSON.parse(fs.readFileSync(resolvedBaselinePath, 'utf8'));
    baselineCount = Number(raw.maxUnregistered ?? (Array.isArray(raw.files) ? raw.files.length : 0));
    baselineSet = new Set(Array.isArray(raw.files) ? raw.files : []);
  }

  const newlyUnregistered = baselineSet.size > 0
    ? unregistered.filter((f) => !baselineSet.has(f))
    : (unregistered.length > baselineCount ? unregistered : []);

  const ok = duplicates.length === 0
    && dangling.length === 0
    && invalidEntries.length === 0
    && expiredKnownFailing.length === 0
    && unregistered.length <= baselineCount
    && newlyUnregistered.length === 0;

  return {
    ok,
    discoveredCount: discovered.length,
    registeredCount: seen.size,
    unregisteredCount: unregistered.length,
    baselineCount,
    newlyUnregistered,
    unregistered,
    duplicates,
    dangling,
    invalidEntries,
    expiredKnownFailing,
    discoveredSet,
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const update = process.argv.includes('--update-baseline');
  const res = checkTestRegistry();
  if (update) {
    const outPath = path.join(DEFAULT_ROOT, BASELINE_REL);
    const payload = {
      schemaVersion: 1,
      description: 'WO-2 G-REGISTERED ratchet baseline. Stage C burns maxUnregistered down to 0.',
      maxUnregistered: res.unregisteredCount,
      files: res.unregistered,
    };
    fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`[G-REGISTERED] Updated ${BASELINE_REL}: discovered=${res.discoveredCount}, registered=${res.registeredCount}, maxUnregistered=${res.unregisteredCount}`);
    process.exit(0);
  }

  if (res.ok) {
    console.log(`[G-REGISTERED] PASS: discovered=${res.discoveredCount}, registered=${res.registeredCount}, unregistered=${res.unregisteredCount} (baseline=${res.baselineCount})`);
  } else {
    console.error(`[G-REGISTERED] FAIL: discovered=${res.discoveredCount}, registered=${res.registeredCount}, unregistered=${res.unregisteredCount} (baseline=${res.baselineCount})`);
    if (res.duplicates.length) console.error('  Duplicates:\n    ' + res.duplicates.join('\n    '));
    if (res.dangling.length) console.error('  Dangling entries:\n    ' + res.dangling.join('\n    '));
    if (res.invalidEntries.length) console.error('  Invalid entries:\n    ' + res.invalidEntries.join('\n    '));
    if (res.expiredKnownFailing.length) console.error('  Expired known-failing:\n    ' + res.expiredKnownFailing.join('\n    '));
    if (res.newlyUnregistered.length) console.error('  Newly unregistered tests:\n    ' + res.newlyUnregistered.slice(0, 30).join('\n    '));
    process.exit(1);
  }
}
