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

/**
 * Three-way G-GENERATED path classification:
 *   A. SOURCE                — source code (everything outside B and C)
 *   B. TRAIN_GENERATED       — generated-train-only artifacts (WASM, userscript, MANIFEST, other docs/generated/**)
 *   C. SYNCED_GENERATED_DOC  — generated docs that may be live-synced in both source PRs and generated-train PRs
 *                              (content integrity remains strictly enforced by `gen-facts.mjs --check`)
 */
export const GENERATED_OUTPUT_FILE_CLASS = Object.freeze({
  SOURCE: 'source',
  TRAIN_GENERATED: 'generated-train-only',
  SYNCED_GENERATED_DOC: 'synced-generated-doc',
});

export const ALL_GENERATED_ARTIFACT_PATHS = Object.freeze([
  'wasm/hex_engine.wasm',
  'js/core/hex-engine-wasm.js',
  'userscript/hex.user.template.js',
  'userscript/release-version.json',
  'MANIFEST.json',
]);

export const SYNCED_GENERATED_DOC_PATHS = Object.freeze([
  'docs/generated/facts.json',
  'docs/generated/FACTS.md',
]);

export function classifyGeneratedOutputPath(filePath) {
  return classifyGitPath(normalizeRepoPath(filePath));
}

// REG-GIT-PATH (tests/validation/wo2-gates.test.mjs): Git separates path
// components only with '/'. A root file named docs\generated\ordinary-source.mjs
// must count as source even when the PR also changes MANIFEST.json.
function classifyGitPath(file) {
  if (SYNCED_GENERATED_DOC_PATHS.includes(file)) {
    return GENERATED_OUTPUT_FILE_CLASS.SYNCED_GENERATED_DOC;
  }
  if (ALL_GENERATED_ARTIFACT_PATHS.includes(file) || file.startsWith('docs/generated/')) {
    return GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED;
  }
  return GENERATED_OUTPUT_FILE_CLASS.SOURCE;
}

export function isGeneratedArtifactPath(filePath) {
  return classifyGeneratedOutputPath(filePath) === GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED;
}

export function isGeneratedGitArtifactPath(file) {
  return classifyGitPath(file) === GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED;
}

export function isSyncedGeneratedDocPath(filePath) {
  return classifyGeneratedOutputPath(filePath) === GENERATED_OUTPUT_FILE_CLASS.SYNCED_GENERATED_DOC;
}

export function validateGeneratedOutputPr({ changedFiles = [], labels = [] } = {}) {
  const gitFiles = new Set(changedFiles.filter(Boolean));
  const labelSet = new Set((labels || []).map((l) => String(l).trim().toLowerCase()));
  const generatedTouched = [];
  const syncedDocsTouched = [];
  const sourceTouched = [];

  for (const file of gitFiles) {
    const fileClass = classifyGitPath(file);
    if (fileClass === GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED) {
      generatedTouched.push(file);
    } else if (fileClass === GENERATED_OUTPUT_FILE_CLASS.SYNCED_GENERATED_DOC) {
      syncedDocsTouched.push(file);
    } else {
      sourceTouched.push(file);
    }
  }

  const errors = [];

  if (generatedTouched.length === 0) {
    return { ok: true, generatedTouched, syncedDocsTouched, sourceTouched, errors };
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
  return { ok: errors.length === 0, generatedTouched, syncedDocsTouched, sourceTouched, errors };
}

export function collectChangedFilesFromGit({ baseRef = '', cwd = process.cwd() } = {}) {
  const trimmedBase = String(baseRef || '').trim();
  if (!trimmedBase) {
    return {
      ok: false,
      changedFiles: [],
      error: 'Missing base ref for --check-pr (pass --base <ref> or set GITHUB_BASE_REF).',
    };
  }
  const ref = trimmedBase.startsWith('origin/') || /^[0-9a-f]{40}$/i.test(trimmedBase)
    ? trimmedBase
    : `origin/${trimmedBase}`;
  // REG-GENERATED-RENAME (tests/validation/wo2-gates.test.mjs): moving
  // MANIFEST.json to source.json must still report the train-only deletion.
  const diff = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', `${ref}...HEAD`], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (diff.error) {
    return {
      ok: false,
      changedFiles: [],
      error: `Failed to execute git diff for ${ref}...HEAD: ${diff.error.message}`,
    };
  }
  if (diff.status !== 0) {
    const detail = String(diff.stderr || diff.stdout || '').trim().split('\n')[0] || `exit ${diff.status}`;
    return {
      ok: false,
      changedFiles: [],
      error: `git diff --name-only ${ref}...HEAD failed (${detail}).`,
    };
  }
  const changedFiles = String(diff.stdout || '')
    .split('\0')
    .filter(Boolean);
  return { ok: true, changedFiles, error: null };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  if (process.argv.includes('--check-pr')) {
    const args = process.argv.slice(2);
    const getArg = (flag) => {
      const i = args.indexOf(flag);
      if (i < 0 || i + 1 >= args.length) return '';
      const next = args[i + 1];
      return next.startsWith('--') ? '' : next;
    };
    const baseRef = getArg('--base') || process.env.GITHUB_BASE_REF || '';
    const eventName = String(process.env.GITHUB_EVENT_NAME || '').trim();
    if (!baseRef && eventName === 'workflow_dispatch') {
      console.log('[G-GENERATED] SKIP: workflow_dispatch without base ref');
      process.exit(0);
    }
    const labelsRaw = getArg('--labels') || process.env.PR_LABELS || '';
    const labels = labelsRaw ? labelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const diffResult = collectChangedFilesFromGit({ baseRef });
    if (!diffResult.ok) {
      console.error('[G-GENERATED] FAIL:');
      console.error(`  - ${diffResult.error}`);
      process.exit(1);
    }
    const res = validateGeneratedOutputPr({ changedFiles: diffResult.changedFiles, labels });
    if (res.ok) {
      console.log(`[G-GENERATED] PASS: generatedTouched=${res.generatedTouched.length}, syncedDocsTouched=${res.syncedDocsTouched.length}, sourceTouched=${res.sourceTouched.length}`);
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
