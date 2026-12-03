#!/usr/bin/env node
/**
 * WO-2 G-STRENGTH Gate (L5).
 *
 * Counts per-file assertion strength and weakening patterns (skip/todo/if(false)/|| true)
 * across JS and C++ test files and compares against tools/validation/assert-strength-baseline.json.
 *
 * Decreases in assertion count fail unless matched by `MIGRATED-FROM: <file>:<line>`
 * markers added in the same diff. Increases in skip/weakening patterns always fail.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_REL = 'tools/validation/assert-strength-baseline.json';

const JS_ASSERT_RE = /\b(?:assert(?:\.[A-Za-z_$][\w$]*)?|expect|t\.assert(?:\.[A-Za-z_$][\w$]*)?)\s*\(/g;
const CPP_ASSERT_RE = /\b(?:CHECK|REQUIRE|EXPECT_[A-Z0-9_]+|ASSERT_[A-Z0-9_]+)\s*\(/g;
const WEAKEN_RE = /(?:\b(?:test|it|describe)\.(?:skip|todo)\s*\(|\{\s*(?:skip|todo)\s*:\s*true\b|\bif\s*\(\s*false\s*\)|\|\|\s*true\b)/g;
const MIGRATED_FROM_RE = /MIGRATED-FROM:\s*([^\s:]+)(?::\d+)?/g;

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

export function analyzeTestFileStrength(relPath, content) {
  const isCpp = relPath.endsWith('.cpp') || relPath.endsWith('.cc') || relPath.endsWith('.hpp');
  const assertMatches = content.match(isCpp ? CPP_ASSERT_RE : JS_ASSERT_RE);
  const weakenMatches = content.match(WEAKEN_RE);
  return {
    assertions: assertMatches ? assertMatches.length : 0,
    weakenings: weakenMatches ? weakenMatches.length : 0,
  };
}

export function collectStrengthMap(repoRoot = DEFAULT_ROOT) {
  const map = {};
  function walk(relDir) {
    const abs = path.join(repoRoot, relDir);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.real-fixtures') continue;
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(rel);
      } else if (entry.isFile()) {
        const isJsTest = rel.startsWith('tests/') && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'));
        const isCppTest = rel.startsWith('cpp/tests/') && entry.name.endsWith('_native.cpp');
        if (!isJsTest && !isCppTest) continue;
        const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        map[rel] = analyzeTestFileStrength(rel, content);
      }
    }
  }
  walk('tests');
  walk('cpp/tests');
  const sorted = {};
  for (const k of Object.keys(map).sort(cmp)) sorted[k] = map[k];
  return sorted;
}

export function collectMigratedCreditsFromDiff(diffText) {
  const credits = new Map();
  for (const line of String(diffText || '').split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    MIGRATED_FROM_RE.lastIndex = 0;
    let m;
    while ((m = MIGRATED_FROM_RE.exec(line)) !== null) {
      const src = m[1].replace(/^\.\//, '');
      credits.set(src, (credits.get(src) || 0) + 1);
    }
  }
  return credits;
}

export function checkAssertStrength({
  repoRoot = DEFAULT_ROOT,
  baseline = null,
  current = null,
  migratedCredits = new Map(),
} = {}) {
  const cur = current || collectStrengthMap(repoRoot);
  let base = baseline;
  if (!base) {
    const bp = path.join(repoRoot, BASELINE_REL);
    if (!fs.existsSync(bp)) {
      return { ok: false, regressions: [`Missing baseline ${BASELINE_REL}`], weakenRegressions: [] };
    }
    base = JSON.parse(fs.readFileSync(bp, 'utf8')).files || {};
  }

  const regressions = [];
  const weakenRegressions = [];

  for (const [file, prev] of Object.entries(base)) {
    const next = cur[file];
    const prevAsserts = Number(prev?.assertions || 0);
    const prevWeaken = Number(prev?.weakenings || 0);
    const credit = migratedCredits.get(file) || 0;

    if (!next) {
      if (prevAsserts > credit) {
        regressions.push(`${file}: deleted with ${prevAsserts} assertions (MIGRATED-FROM credits: ${credit})`);
      }
      continue;
    }

    if (next.assertions + credit < prevAsserts) {
      regressions.push(`${file}: assertions dropped ${prevAsserts} -> ${next.assertions} (MIGRATED-FROM credits: ${credit})`);
    }
    if (next.weakenings > prevWeaken) {
      weakenRegressions.push(`${file}: weakening/skip patterns increased ${prevWeaken} -> ${next.weakenings}`);
    }
  }

  for (const [file, next] of Object.entries(cur)) {
    if (base[file]) continue;
    if (next.weakenings > 0) {
      weakenRegressions.push(`${file}: new test file introduces ${next.weakenings} weakening/skip pattern(s)`);
    }
  }

  return {
    ok: regressions.length === 0 && weakenRegressions.length === 0,
    fileCount: Object.keys(cur).length,
    regressions,
    weakenRegressions,
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const update = process.argv.includes('--update-baseline');
  const baseIdx = process.argv.indexOf('--base');
  const baseRef = baseIdx >= 0 ? process.argv[baseIdx + 1] : null;

  if (update) {
    const files = collectStrengthMap(DEFAULT_ROOT);
    const totalAssertions = Object.values(files).reduce((s, v) => s + v.assertions, 0);
    const totalWeakenings = Object.values(files).reduce((s, v) => s + v.weakenings, 0);
    fs.writeFileSync(
      path.join(DEFAULT_ROOT, BASELINE_REL),
      `${JSON.stringify({ schemaVersion: 1, totalAssertions, totalWeakenings, files }, null, 2)}\n`,
    );
    console.log(`[G-STRENGTH] Updated ${BASELINE_REL}: files=${Object.keys(files).length}, assertions=${totalAssertions}, weakenings=${totalWeakenings}`);
    process.exit(0);
  }

  let credits = new Map();
  if (baseRef) {
    const diff = spawnSync('git', ['diff', '-U0', `${baseRef}...HEAD`, '--', 'tests/', 'cpp/tests/'], {
      cwd: DEFAULT_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (diff.status === 0) credits = collectMigratedCreditsFromDiff(diff.stdout);
  }

  const res = checkAssertStrength({ migratedCredits: credits });
  if (res.ok) {
    console.log(`[G-STRENGTH] PASS: ${res.fileCount} test files verified (0 assertion drops, 0 skip increases)`);
  } else {
    console.error('[G-STRENGTH] FAIL:');
    for (const r of res.regressions) console.error(`  - ${r}`);
    for (const w of res.weakenRegressions) console.error(`  - ${w}`);
    process.exit(1);
  }
}
