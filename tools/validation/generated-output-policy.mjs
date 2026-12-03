import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
/*
 * Generated userscript ownership is a transaction boundary. Component lanes
 * build the outputs ephemerally; PRs into release branches and explicit
 * integration lanes own the committed projection. Keep this decision in one
 * small, testable policy so workflows cannot bypass protected-branch rules.
 */

export const GENERATED_OUTPUT_MODE = Object.freeze({
  ENFORCE: 'enforce',
  EPHEMERAL: 'ephemeral',
});

export const CANONICAL_GENERATED_OUTPUT_PATHS = Object.freeze([
  'userscript/hex.user.template.js',
  'userscript/release-version.json',
]);

const RELEASE_CONTEXTS = Object.freeze(['release']);
const WRITE_CONTEXTS = Object.freeze(['release']);
const CANONICAL_OUTPUT_PATH_SET = new Set(CANONICAL_GENERATED_OUTPUT_PATHS);

function normalizeRepoPath(value) {
  let normalized = String(value).replaceAll('\\', '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  return normalized;
}

/*
 * Direct generated-output commits are never permitted on protected main.
 * The legacy publisher remains available only for an explicit release branch,
 * while main receives canonical outputs through its pull-request transaction.
 */
export function resolveCanonicalGeneratedOutputCommit({
  eventName = '',
  refName = '',
  changedPaths = [],
  deletedPaths = [],
} = {}) {
  const event = String(eventName || '');
  const branch = String(refName || '');
  const permitted = WRITE_CONTEXTS.includes(branch)
    && (event === 'push' || event === 'workflow_dispatch');
  const changed = Object.freeze([
    ...new Set((Array.isArray(changedPaths) ? changedPaths : [])
      .map(normalizeRepoPath)
      .filter(Boolean)),
  ]);
  const deletions = Object.freeze([
    ...new Set((Array.isArray(deletedPaths) ? deletedPaths : [])
      .map(normalizeRepoPath)
      .filter((file) => CANONICAL_OUTPUT_PATH_SET.has(file))),
  ]);
  const offList = Object.freeze(changed.filter((file) => !CANONICAL_OUTPUT_PATH_SET.has(file)));
  return Object.freeze({
    permitted,
    canCommit: permitted && offList.length === 0 && deletions.length === 0 && changed.length > 0,
    offList,
    deletions,
    paths: Object.freeze(changed.filter((file) => CANONICAL_OUTPUT_PATH_SET.has(file))),
  });
}

const INTEGRATION_PREFIXES = Object.freeze([
  'dev-agent-hardening/integration/',
]);

function isValidBranchName(branch) {
  if (typeof branch !== 'string' || !branch) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('\\') || /[\x00-\x20\x7f ~^:?*[]/.test(branch)) return false;
  if (branch.startsWith('/') || branch.endsWith('.lock') || branch.includes('//')) return false;
  return true;
}

export function generatedOutputMode({ eventName = '', headRef = '', baseRef = '', ref = '' } = {}) {
  const event = String(eventName || '');
  const branch = String(headRef || '');
  const base = String(baseRef || '');
  const refName = String(ref || '');

  if (event === 'pull_request' && isValidBranchName(branch)) {
    if (RELEASE_CONTEXTS.includes(base)) return GENERATED_OUTPUT_MODE.ENFORCE;
    if (INTEGRATION_PREFIXES.some((prefix) => branch.startsWith(prefix))) {
      return GENERATED_OUTPUT_MODE.ENFORCE;
    }
    return GENERATED_OUTPUT_MODE.EPHEMERAL;
  }

  void refName;
  return GENERATED_OUTPUT_MODE.ENFORCE;
}

export function shouldEnforceGeneratedOutput(context = {}) {
  return generatedOutputMode(context) === GENERATED_OUTPUT_MODE.ENFORCE;
}


export const ALL_GENERATED_ARTIFACT_PATHS = Object.freeze([
  'wasm/hex_engine.wasm',
  'js/core/hex-engine-wasm.js',
  'userscript/hex.user.template.js',
  'userscript/release-version.json',
  'MANIFEST.json',
]);

const LIVE_SYNCED_GENERATED_DOCS = Object.freeze([
  'docs/generated/facts.json',
  'docs/generated/FACTS.md',
]);

export function isGeneratedArtifactPath(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (LIVE_SYNCED_GENERATED_DOCS.includes(norm)) return false;
  return ALL_GENERATED_ARTIFACT_PATHS.includes(norm) || norm.startsWith('docs/generated/');
}

export function validateGeneratedOutputPr({ changedFiles = [], labels = [] } = {}) {
  const normFiles = [...new Set((changedFiles || []).map(normalizeRepoPath).filter(Boolean))];
  const labelSet = new Set((labels || []).map((l) => String(l).trim().toLowerCase()));
  const generatedTouched = normFiles.filter(isGeneratedArtifactPath);
  const sourceTouched = normFiles.filter((f) => !isGeneratedArtifactPath(f));
  const errors = [];

  if (generatedTouched.length === 0) {
    return { ok: true, generatedTouched, sourceTouched, errors };
  }

  const isTrain = labelSet.has('generated-train');
  const isR0Exception = labelSet.has('wo1-r0-restore');

  if (!isTrain && !isR0Exception) {
    errors.push(`Generated artifacts modified without "generated-train" label: ${generatedTouched.join(', ')}`);
  }
  if (isTrain && sourceTouched.length > 0) {
    errors.push(`"generated-train" PR must not mix source edits with generated artifacts: ${sourceTouched.slice(0, 10).join(', ')}`);
  }
  if (generatedTouched.includes('wasm/hex_engine.wasm')) {
    for (const coupled of ['js/core/hex-engine-wasm.js', 'userscript/hex.user.template.js', 'userscript/release-version.json']) {
      if (!generatedTouched.includes(coupled)) {
        errors.push(`wasm/hex_engine.wasm changed without coupled generated artifact: ${coupled}`);
      }
    }
  }
  return { ok: errors.length === 0, generatedTouched, sourceTouched, errors };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  if (process.argv.includes('--check-pr')) {
    const args = process.argv.slice(2);
    const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
    const rawBase = getArg('--base');
    const baseRef = ((rawBase && !rawBase.startsWith('--') ? rawBase : '') || process.env.GITHUB_BASE_REF || '').trim();
    const labelsRaw = getArg('--labels') || process.env.PR_LABELS || '';
    const labels = labelsRaw ? labelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (!baseRef) {
      console.error('[G-GENERATED] FAIL: --check-pr requires a non-empty --base ref or GITHUB_BASE_REF');
      process.exit(1);
    }
    const ref = baseRef.startsWith('origin/') || /^[0-9a-f]{40}$/.test(baseRef) ? baseRef : `origin/${baseRef}`;
    const diff = spawnSync('git', ['diff', '--name-only', `${ref}...HEAD`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (diff.error || diff.status !== 0) {
      const detail = (diff.stderr || diff.error?.message || '').trim();
      console.error(`[G-GENERATED] FAIL: git diff failed for base "${ref}" (status=${diff.status}): ${detail}`);
      process.exit(1);
    }
    const changedFiles = diff.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    const res = validateGeneratedOutputPr({ changedFiles, labels });
    if (res.ok) {
      console.log(`[G-GENERATED] PASS: generatedTouched=${res.generatedTouched.length}, sourceTouched=${res.sourceTouched.length}`);
      process.exit(0);
    }
    console.error('[G-GENERATED] FAIL:');
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  const mode = generatedOutputMode({
    eventName: process.env.GITHUB_EVENT_NAME,
    headRef: process.env.GITHUB_HEAD_REF,
    baseRef: process.env.GITHUB_BASE_REF,
    ref: process.env.GITHUB_REF,
  });
  process.stdout.write(`${mode}\n`);
}
