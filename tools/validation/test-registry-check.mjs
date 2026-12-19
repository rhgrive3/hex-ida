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
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ALLOWED_NODE_FLAGS, isKnownFailingExpired, loadRegistries } from './run-registry.mjs';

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
      if (entry.nodeFlags !== undefined) {
        if (entry.runner !== 'node-test' && entry.runner !== 'node-script') {
          invalidEntries.push(`${reg.file}:${p}: nodeFlags is only supported for node runners`);
        } else if (!Array.isArray(entry.nodeFlags) || entry.nodeFlags.length === 0
            || entry.nodeFlags.some((f) => typeof f !== 'string' || !ALLOWED_NODE_FLAGS.includes(f))
            || new Set(entry.nodeFlags).size !== entry.nodeFlags.length) {
          invalidEntries.push(`${reg.file}:${p}: nodeFlags must be a non-empty array of unique allowlisted flags`);
        }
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
  const extractRelativeImportSpecifiers = (src) => {
    const tokens = [];
    let i = 0;
    const n = src.length;
    const readQuoted = (quote) => {
      let out = '';
      i += 1;
      while (i < n) {
        const ch = src[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) { i += 1; return out; }
        out += ch;
        i += 1;
      }
      return out;
    };
    const REGEX_PREV_KEYWORDS = new Set(['return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do']);
    const REGEX_PREV_PUNCT = new Set(['(', '[', '{', '}', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);
    const canStartRegex = () => {
      if (tokens.length === 0) return true;
      const prev = tokens[tokens.length - 1];
      if (prev.type === 'ident') return REGEX_PREV_KEYWORDS.has(prev.value);
      return prev.type === 'punct' && REGEX_PREV_PUNCT.has(prev.value);
    };
    while (i < n) {
      const ch = src[i];
      const next = src[i + 1];
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < n && src[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      if (ch === '/' && canStartRegex()) {
        // Skip regex literal (including escaped chars and character classes [...])
        // so quotes like /"/ or /[/'"]/ do not get tokenized as strings.
        i += 1;
        let inClass = false;
        while (i < n) {
          const rc = src[i];
          if (rc === '\\') { i += 2; continue; }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) { i += 1; break; }
          else if (rc === '\n') { break; }
          i += 1;
        }
        while (i < n && /[a-z]/i.test(src[i])) i += 1;
        tokens.push({ type: 'other', value: 'regex' });
        continue;
      }
      if (ch === "'" || ch === '"') {
        tokens.push({ type: 'string', value: readQuoted(ch) });
        continue;
      }
      if (ch === '`') {
        // Treat template literal contents as opaque so embedded text cannot spoof imports.
        i += 1;
        while (i < n) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '`') { i += 1; break; }
          i += 1;
        }
        tokens.push({ type: 'other', value: '`' });
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j += 1;
        tokens.push({ type: 'ident', value: src.slice(i, j) });
        i = j;
        continue;
      }
      if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        tokens.push({ type: 'other', value: ch + next });
        i += 2;
        continue;
      }
      if (/\s/.test(ch)) { i += 1; continue; }
      tokens.push({ type: 'punct', value: ch });
      i += 1;
    }
    const specs = new Set();
    for (let k = 0; k < tokens.length; k += 1) {
      const tok = tokens[k];
      const prev = tokens[k - 1];
      const isMember = prev?.type === 'punct' && prev.value === '.';
      if (tok.type === 'ident' && !isMember && tok.value === 'import') {
        const t1 = tokens[k + 1];
        const t2 = tokens[k + 2];
        const t3 = tokens[k + 3];
        // Bare side-effect import: import './sub.test.mjs'
        if (t1?.type === 'string') specs.add(t1.value);
        // Dynamic import: import('./sub.test.mjs')
        else if (t1?.type === 'punct' && t1.value === '(' && t2?.type === 'string' && t3?.type === 'punct' && t3.value === ')') {
          specs.add(t2.value);
        }
      } else if (tok.type === 'ident' && !isMember && tok.value === 'from') {
        const t1 = tokens[k + 1];
        // Static import/export ... from './sub.test.mjs' (must not follow string/literal directly)
        if (t1?.type === 'string' && prev && (prev.type === 'ident' || prev.value === '}' || prev.value === '*')) {
          specs.add(t1.value);
        }
      }
    }
    return specs;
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
          const specs = extractRelativeImportSpecifiers(fs.readFileSync(hostAbs, 'utf8'));
          if (!specs.has(expectedSpec)) {
            invalidEntries.push(`${reg.file}:${p}: suiteHost "${host}" does not import ${expectedSpec}`);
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
