#!/usr/bin/env node
/**
 * WO-2 G-STRENGTH Gate (L5).
 *
 * Counts per-file assertion strength and weakening patterns (skip/todo/if(false)/|| true)
 * across JS and C++ test files and compares against tools/validation/assert-strength-baseline.json.
 *
 * Decreases in assertion count fail unless matched by `MIGRATED-FROM: <file>:<line>`
 * markers on or directly above added assertions in another test file.
 * Increases in skip/weakening patterns always fail.
 */
import { API } from 'typescript/sync';
import { SyntaxKind as K } from 'typescript/ast';
import { prComparison } from './pr-merge-base.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_REL = 'tools/validation/assert-strength-baseline.json';

const JS_ASSERT_RE = /\b(?:assert(?:\.[A-Za-z_$][\w$]*)?|expect|t\.assert(?:\.[A-Za-z_$][\w$]*)?)\s*\(/g;
const CPP_ASSERT_RE = /\b(?:CHECK|REQUIRE|EXPECT_[A-Z0-9_]+|ASSERT_[A-Z0-9_]+)\s*\(/g;
const WEAKEN_RE = /(?:\b(?:test|it|describe|t)\.(?:skip|todo)\s*\(|[{,]\s*(?:skip|todo)\s*:\s*(?:true\b|['"`][^'"`]+['"`])|\bif\s*\(\s*false\s*\)|\|\|\s*true\b)/g;
const MIGRATED_FROM_RE = /\bMIGRATED-FROM:\s*([^\s:]+):([1-9]\d*)\b/g;

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do',
]);
const REGEX_PREV_PUNCT = new Set([
  '', '(', '[', '{', ',', ';', ':', '=', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '=>',
]);

export function stripComments(source, { allowRegex = true, maskLiterals = false, onComment } = {}) {
  const src = String(source || '');
  const n = src.length;
  let out = '';
  let i = 0;
  let prevToken = '';
  function literal(start) {
    const text = src.slice(start, i);
    return maskLiterals ? text.replace(/[^\n]/g, ' ') : text;
  }

  while (i < n) {
    const ch = src[i];

    // Comments first (before regex check so // and /* are always comments)
    if (ch === '/' && src[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      onComment?.(src.slice(start, i), start);
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      if (i < n) i += 2;
      onComment?.(src.slice(start, i), start);
      out += ' ';
      continue;
    }

    // String / template literals
    if (ch === '"' || ch === "'" || ch === '`') {
      const start = i;
      const q = ch;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (c === q) break;
      }
      out += literal(start);
      prevToken = 'lit';
      continue;
    }

    // JS RegExp literal
    if (allowRegex && ch === '/' && (REGEX_PREV_PUNCT.has(prevToken) || REGEX_PREV_KEYWORDS.has(prevToken))) {
      const start = i;
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        else if (c === '\n') break;
      }
      while (i < n && /[a-z]/i.test(src[i])) i++;
      out += literal(start);
      prevToken = 'regex';
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      const ident = src.slice(start, i);
      out += ident;
      prevToken = ident;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9a-zA-Z_.]/.test(src[i])) i++;
      out += src.slice(start, i);
      prevToken = 'num';
      continue;
    }

    if (ch <= ' ') {
      out += ch;
      i++;
      continue;
    }

    if (ch === '=' && src[i + 1] === '>') {
      out += '=>';
      prevToken = '=>';
      i += 2;
      continue;
    }

    out += ch;
    prevToken = ch;
    i++;
  }
  return out;
}

export function analyzeTestFileStrength(relPath, content) {
  const isCpp = relPath.endsWith('.cpp') || relPath.endsWith('.cc') || relPath.endsWith('.hpp');
  const stripped = stripComments(content, { allowRegex: !isCpp });
  const assertMatches = stripped.match(isCpp ? CPP_ASSERT_RE : JS_ASSERT_RE);
  const weakenMatches = stripped.match(WEAKEN_RE);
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

// REG-STRENGTH-CALL / REG-STRENGTH-PATH (tests/validation/wo2-gates.test.mjs):
// function assert() {} earns no credit. assert.ok\n(a) is one call with a
// two-line span. Keep the established baseline metric separate from migration evidence.
function assertionSpans(api, file, text) {
  const calls = [];
  if (!text) return calls;
  if (file.endsWith('.cpp')) {
    // Native tests use assertion macros. Balance their arguments on masked
    // code so comments, strings and nested calls cannot terminate a span.
    const code = stripComments(text, { allowRegex: false, maskLiterals: true });
    for (const match of code.matchAll(CPP_ASSERT_RE)) {
      if (/^\s*#/.test(code.slice(code.lastIndexOf('\n', match.index) + 1, match.index))) continue;
      let end = match.index + match[0].length, depth = 1;
      while (depth && end < code.length) {
        if (code[end] === '(') depth++;
        if (code[end++] === ')') depth--;
      }
      if (depth || /^\s*\{/.test(code.slice(end))) continue;
      const start = code.slice(0, match.index).split('\n').length;
      const body = code.slice(match.index, end);
      calls.push({ start, end: start + body.split('\n').length - 1, key: body.replace(/\s/g, '') });
    }
    return calls;
  }
  const lease = api.createSourceFile(file, text);
  try {
    const source = lease.sourceFile;
    const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
    function visit(node) {
      if (node.kind === K.CallExpression) {
        const name = node.expression.getText().replace(/\s/g, '');
        if (/^(?:(?:t\.)?assert(?:\.[A-Za-z_$][\w$]*)?|expect)$/.test(name)) {
          calls.push({
            start: line(node.getStart()), end: line(node.end - 1),
            key: stripComments(node.getText()).replace(/\s/g, ''),
          });
        }
      }
      node.forEachChild(visit);
    }
    visit(source);
  } finally {
    lease.dispose();
  }
  return calls;
}

function changedLines(patch) {
  const removed = new Set(), added = new Set();
  for (const h of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < Number(h[2] ?? 1); i++) removed.add(Number(h[1]) + i);
    for (let i = 0; i < Number(h[4] ?? 1); i++) added.add(Number(h[3]) + i);
  }
  return { removed, added };
}

// REG-STRENGTH-CALL (tests/validation/wo2-gates.test.mjs): annotating
// assert.ok(b) while adding unrelated assert.ok(c) must not spend b.
// Cancel surviving calls, including moved/reformatted ones, as a multiset.
function unmatched(calls, other, changed) {
  const counts = new Map();
  for (const { key } of other) counts.set(key, (counts.get(key) ?? 0) + 1);
  const candidates = [];
  for (const call of calls) {
    if (changed.has(call.start)) candidates.push(call);
    else counts.set(call.key, (counts.get(call.key) ?? 0) - 1);
  }
  return candidates.filter(({ key }) => {
    if (!(counts.get(key) > 0)) return true;
    counts.set(key, counts.get(key) - 1);
    return false;
  });
}

// REG-STRENGTH-PATH (tests/validation/wo2-gates.test.mjs): Git quotes
// tests/日本語.test.mjs in patch headers. Only --name-status -z supplies
// raw names. --no-renames represents a move as deletion plus addition.
export function collectMigratedCreditsFromDiff(diffText, readScannedTest) {
  const fields = diffText.split('\0');
  const changes = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i + 1];
    if (/^tests\/.+\.m?js$|^cpp\/tests\/.+_native\.cpp$/s.test(file)) changes.set(file, fields[i]);
  }
  const credits = new Map(), cache = new Map();
  let api;
  function evidence(file) {
    if (cache.has(file)) return cache.get(file);
    const status = changes.get(file);
    if (!status) return;
    const { before, after, patch } = readScannedTest(file, status);
    const { removed, added } = changedLines(patch);
    api ??= new API();
    const oldCalls = assertionSpans(api, file, before);
    const newCalls = assertionSpans(api, file, after);
    const data = {
      added, after, remaining: newCalls.length - oldCalls.length,
      lost: unmatched(oldCalls, newCalls, removed),
      gained: unmatched(newCalls, oldCalls, added),
    };
    cache.set(file, data);
    return data;
  }
  try {
    for (const [file, status] of changes) {
      if (status === 'D') continue;
      const after = readScannedTest(file, status).after;
      if (!after?.includes('MIGRATED-FROM:')) continue;
      const dest = evidence(file);
      const markers = [];
      const code = stripComments(after, {
        allowRegex: !file.endsWith('.cpp'), maskLiterals: true,
        onComment(comment, offset) {
          if (comment.includes('\n') || !comment.includes('MIGRATED-FROM:')) return;
          const line = after.slice(0, offset).split('\n').length;
          if (!dest.added.has(line)) return;
          for (const match of comment.matchAll(MIGRATED_FROM_RE)) {
            markers.push({ source: match[1].replace(/^\.\//, ''), from: Number(match[2]), line });
          }
        },
      }).split('\n');
      for (const { source, from, line } of markers) {
        // REG-STRENGTH-DEST / REG-STRENGTH-SOURCE / REG-STRENGTH-UNIQUE
        // (tests/validation/wo2-gates.test.mjs): a marker naming :999,
        // a retained call or a second claim on :1 cannot repay a drop.
        // Consume both spans together, only after both have been verified.
        if (source === file || dest.remaining <= 0) continue;
        const lost = evidence(source)?.lost;
        const old = lost?.findIndex(call => call.start === from);
        if (old == null || old < 0) continue;
        const next = dest.gained.findIndex(call => code[line - 1].trim()
          ? call.start <= line && line <= call.end : call.start === line + 1);
        if (next < 0) continue;
        lost.splice(old, 1);
        dest.gained.splice(next, 1);
        dest.remaining--;
        credits.set(source, (credits.get(source) ?? 0) + 1);
      }
    }
  } finally {
    api?.close();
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
    base = JSON.parse(fs.readFileSync(bp, 'utf8'))?.files;
  }
  if (!base || typeof base !== 'object' || Array.isArray(base) || !Object.keys(base).length) {
    return { ok: false, regressions: [`Invalid files in ${BASELINE_REL}`], weakenRegressions: [] };
  }

  const regressions = [];
  const weakenRegressions = [];

  for (const [file, prev] of Object.entries(base)) {
    const next = cur[file];
    // REG-STRENGTH-COUNT (tests/validation/wo2-gates.test.mjs): an absent
    // files map or assertions: "oops" must not disable drop detection.
    const { assertions: prevAsserts, weakenings: prevWeaken } = prev ?? {};
    if (!Number.isSafeInteger(prevAsserts) || prevAsserts < 0 ||
        !Number.isSafeInteger(prevWeaken) || prevWeaken < 0) {
      regressions.push(`Invalid assertion or weakening count for ${file}`);
      continue;
    }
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
  // REG-STRENGTH-PR (tests/validation/wo2-gates.test.mjs): --base "" on
  // a PR must not let removing a baseline row bypass the original floor.
  const rawBase = baseIdx >= 0 ? process.argv[baseIdx + 1]?.trim() : '';
  const target = process.env.GITHUB_BASE_REF?.trim();
  const fallback = target && !target.startsWith('origin/') && !/^[0-9a-f]{40}$/.test(target)
    ? 'origin/' + target : target;
  const baseRef = rawBase && !rawBase.startsWith('--') ? rawBase : fallback;
  if (!baseRef && process.env.GITHUB_EVENT_NAME === 'pull_request') {
    console.error('[G-STRENGTH] FAIL: pull_request requires a non-empty --base ref or GITHUB_BASE_REF');
    process.exit(1);
  }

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
  let original;
  let comparison;
  if (baseRef) {
    // REG-STRENGTH-BASE (tests/validation/wo2-gates.test.mjs): deleting
    // tests/a.test.mjs's row and its sole assertion must still fail unless
    // the diff credits a migration. Check both baselines against one scan.
    try {
      comparison = prComparison(DEFAULT_ROOT, baseRef);
      original = comparison.originalJson(BASELINE_REL)?.files;
      if (!original) throw new Error(`Invalid merge-base files in ${BASELINE_REL}`);
    } catch (error) {
      // REG-STRENGTH-DIFF: an unresolved all-zero SHA provides no evidence.
      console.error(`[G-STRENGTH] FAIL: git diff failed or invalid merge-base evidence: ${error.message}`);
      process.exit(1);
    }
  }

  const current = collectStrengthMap(DEFAULT_ROOT);
  if (comparison) {
    const diff = comparison.diff(['--name-status', '-z', '--no-renames'], ['tests/', 'cpp/tests/']);
    credits = collectMigratedCreditsFromDiff(diff, (file, status) => ({
      get before() { return status === 'A' ? '' : comparison.originalText(file); },
      get after() { return Object.hasOwn(current, file) ? fs.readFileSync(path.join(DEFAULT_ROOT, file), 'utf8') : ''; },
      get patch() {
        return comparison.diff(['-U0', '--inter-hunk-context=0', '--no-renames', '--no-color'], [':(literal)' + file]);
      },
    }));
  }
  const check = baseline => checkAssertStrength({ baseline, current, migratedCredits: credits });
  const results = [check(null)];
  if (original) results.push(check(original));
  if (results.every(result => result.ok)) {
    console.log(`[G-STRENGTH] PASS: ${results[0].fileCount} test files verified (0 assertion drops, 0 skip increases)`);
  } else {
    console.error('[G-STRENGTH] FAIL:');
    const failures = results.flatMap(result => [...result.regressions, ...result.weakenRegressions]);
    for (const failure of new Set(failures)) console.error(`  - ${failure}`);
    process.exit(1);
  }
}
