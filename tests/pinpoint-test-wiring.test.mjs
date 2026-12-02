import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PKG_PATH = path.join(ROOT, 'package.json');

/**
 * Additional pinpoint-domain tests outside the `tests/pinpoint*` prefix that
 * MUST be wired into `scripts["pinpoint:test"]` (design doc §1.7 / EP-005).
 */
export const REQUIRED_NON_PREFIX_PINPOINT_TESTS = Object.freeze([
  'tests/evidence-verdict.mjs',
  'tests/ir-exact-constant-memo-and-pinpoint-budget.test.mjs',
  'tests/issue-5109-pinpoint-cancel-unexamined.mjs',
]);

/**
 * Discover all required pinpoint tests under `tests/`:
 *  - every `tests/pinpoint*.{mjs,js}` file directly under `tests/`
 *  - REQUIRED_NON_PREFIX_PINPOINT_TESTS (§1.7 unwired tests + evidence-verdict.mjs)
 */
export function discoverRequiredPinpointTests(rootDir = ROOT) {
  const testsDir = path.join(rootDir, 'tests');
  const discovered = new Set();

  for (const entry of fs.readdirSync(testsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (/^pinpoint.*\.m?js$/i.test(entry.name)) {
      discovered.add(`tests/${entry.name}`);
    }
  }

  for (const rel of REQUIRED_NON_PREFIX_PINPOINT_TESTS) {
    if (fs.existsSync(path.join(rootDir, rel))) {
      discovered.add(rel);
    }
  }

  return [...discovered].sort();
}

function globSegmentToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

function expandTestToken(token, rootDir) {
  const normalized = token.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
  if (!normalized.startsWith('tests/')) return [];

  if (!normalized.includes('*')) {
    return [normalized];
  }

  const dirRel = path.posix.dirname(normalized);
  const basePattern = path.posix.basename(normalized);
  const dirAbs = path.join(rootDir, dirRel);
  if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) return [];

  const re = globSegmentToRegex(basePattern);
  const matches = [];
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.isFile() && re.test(entry.name)) {
      matches.push(`${dirRel}/${entry.name}`);
    }
  }
  return matches.sort();
}

/**
 * Extract all `tests/...` files invoked by `node` / `node --test` commands
 * in an npm script string (supports both explicit paths and shell globs).
 */
export function extractWiredTestFiles(scriptText, rootDir = ROOT) {
  if (typeof scriptText !== 'string' || !scriptText.trim()) return new Set();

  const wired = new Set();
  const segments = scriptText.split(/\s*(?:&&|;)\s*/);

  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 2) continue;

    // Skip optional leading env vars (e.g. FOO=1 node ...)
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
    if (tokens[idx] !== 'node') continue;

    for (let i = idx + 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith('-')) continue;
      for (const expanded of expandTestToken(tok, rootDir)) {
        wired.add(expanded);
      }
    }
  }

  return wired;
}

/**
 * Check whether `scripts["test"]` invokes `npm run pinpoint:test` as a
 * standalone command segment.
 */
export function testScriptCallsPinpointTest(testScript) {
  if (typeof testScript !== 'string' || !testScript.trim()) return false;
  const segments = testScript.split(/\s*(?:&&|;)\s*/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
    if (tokens[idx] === 'npm' && tokens[idx + 1] === 'run') {
      const rest = tokens.slice(idx + 2).filter((t) => !t.startsWith('-'));
      if (rest[0] === 'pinpoint:test') return true;
    }
  }
  return false;
}

/**
 * Audit `package.json` scripts for EP-005 pinpoint test wiring completeness.
 */
export function auditPinpointTestWiring({ pkg, requiredFiles = discoverRequiredPinpointTests(ROOT), rootDir = ROOT }) {
  const scripts = pkg && typeof pkg === 'object' && pkg.scripts && typeof pkg.scripts === 'object'
    ? pkg.scripts
    : {};
  const pinpointScript = typeof scripts['pinpoint:test'] === 'string' ? scripts['pinpoint:test'].trim() : '';
  const testScript = typeof scripts.test === 'string' ? scripts.test : '';

  const hasPinpointScript = pinpointScript.length > 0;
  const calledFromTestScript = testScriptCallsPinpointTest(testScript);
  const wiredFiles = extractWiredTestFiles(pinpointScript, rootDir);
  const missingFiles = requiredFiles.filter((file) => !wiredFiles.has(file));

  return {
    hasPinpointScript,
    calledFromTestScript,
    wiredFiles: [...wiredFiles].sort(),
    missingFiles,
    ok: hasPinpointScript && calledFromTestScript && missingFiles.length === 0,
  };
}

test('package.json defines scripts["pinpoint:test"] (EP-005)', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const audit = auditPinpointTestWiring({ pkg });
  assert.equal(
    audit.hasPinpointScript,
    true,
    'package.json must define a non-empty scripts["pinpoint:test"] entry aggregating all pinpoint tests',
  );
});

test('package.json scripts["test"] invokes `npm run pinpoint:test` (EP-005)', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const audit = auditPinpointTestWiring({ pkg });
  assert.equal(
    audit.calledFromTestScript,
    true,
    'package.json scripts["test"] must call `npm run pinpoint:test` so CI executes every pinpoint test',
  );
});

test('all tests/pinpoint*, §1.7 unwired tests, and evidence-verdict.mjs are wired into scripts["pinpoint:test"]', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const requiredFiles = discoverRequiredPinpointTests(ROOT);
  const audit = auditPinpointTestWiring({ pkg, requiredFiles });
  assert.deepEqual(
    audit.missingFiles,
    [],
    `Unwired pinpoint tests missing from scripts["pinpoint:test"] (${audit.missingFiles.length}/${requiredFiles.length}):\n  - ${audit.missingFiles.join('\n  - ')}`,
  );
});

test('auditPinpointTestWiring self-check: detects §1.7 unwired tests and passes on wired manifest', () => {
  const requiredFiles = discoverRequiredPinpointTests(ROOT);
  const section17Five = [
    'tests/pinpoint-legacy-hygiene.test.mjs',
    'tests/pinpoint-precision-tempo.test.mjs',
    'tests/pinpoint-rmw-structural.test.mjs',
    'tests/issue-5109-pinpoint-cancel-unexamined.mjs',
    'tests/ir-exact-constant-memo-and-pinpoint-budget.test.mjs',
  ];

  for (const file of section17Five) {
    assert.ok(requiredFiles.includes(file), `requiredFiles must include §1.7 test ${file}`);
  }
  assert.ok(requiredFiles.includes('tests/evidence-verdict.mjs'));

  // Unwired package.json (only old scripts.test entries, no pinpoint:test) must fail and report all 5 §1.7 tests.
  const unwiredAudit = auditPinpointTestWiring({
    pkg: {
      scripts: {
        test: 'node tests/evidence-verdict.mjs && node tests/pinpoint-false-likely-confidence.mjs',
      },
    },
    requiredFiles,
  });
  assert.equal(unwiredAudit.ok, false);
  assert.equal(unwiredAudit.hasPinpointScript, false);
  assert.equal(unwiredAudit.calledFromTestScript, false);
  for (const file of section17Five) {
    assert.ok(
      unwiredAudit.missingFiles.includes(file),
      `unwired audit must report §1.7 missing file: ${file}`,
    );
  }

  // Wired package.json using glob + explicit scripts must pass cleanly.
  const wiredGlobAudit = auditPinpointTestWiring({
    pkg: {
      scripts: {
        'pinpoint:test': [
          'node tests/evidence-verdict.mjs',
          'node tests/pinpoint-false-likely-confidence.mjs',
          'node tests/pinpoint-p4-field-2group-likely.mjs',
          'node tests/pinpoint-ui-runtime.mjs',
          'node tests/issue-5109-pinpoint-cancel-unexamined.mjs',
          'node tests/pinpoint-cxx-query-recovery-browser.mjs',
          'node --test tests/pinpoint-*.test.mjs tests/pinpoint-jev-eligibility.mjs tests/ir-exact-constant-memo-and-pinpoint-budget.test.mjs',
        ].join(' && '),
        test: 'npm run core:test && npm run pinpoint:test && npm run wiring:test',
      },
    },
    requiredFiles,
  });
  assert.equal(wiredGlobAudit.ok, true, `expected wired glob manifest to pass, missing: ${wiredGlobAudit.missingFiles.join(', ')}`);
  assert.deepEqual(wiredGlobAudit.missingFiles, []);

  // Partial wiring missing a single §1.7 file must fail and report that exact file.
  const partialAudit = auditPinpointTestWiring({
    pkg: {
      scripts: {
        'pinpoint:test': [
          'node tests/evidence-verdict.mjs',
          'node tests/pinpoint-false-likely-confidence.mjs',
          'node tests/pinpoint-p4-field-2group-likely.mjs',
          'node tests/pinpoint-ui-runtime.mjs',
          'node tests/pinpoint-cxx-query-recovery-browser.mjs',
          'node --test tests/pinpoint-*.test.mjs tests/pinpoint-jev-eligibility.mjs tests/ir-exact-constant-memo-and-pinpoint-budget.test.mjs',
        ].join(' && '),
        test: 'npm run pinpoint:test',
      },
    },
    requiredFiles,
  });
  assert.equal(partialAudit.ok, false);
  assert.deepEqual(partialAudit.missingFiles, ['tests/issue-5109-pinpoint-cancel-unexamined.mjs']);
});
