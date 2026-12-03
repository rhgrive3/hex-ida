#!/usr/bin/env node
/**
 * WO-1 G-GOLDEN Gate (§4.4): Golden Rebaseline Quality Gate.
 *
 * If tests/fixtures/decomp-golden/manifest.json changes in a PR:
 *  1. tests/fixtures/decomp-golden/CHANGE.json MUST be present and updated.
 *  2. Total output bytes MUST NOT drop by >= 15%.
 *  3. clang -fsyntax-only pass count MUST NOT decrease.
 *  4. Undeclared identifier count MUST NOT increase without per-function reasons.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFEST_REL = 'tests/fixtures/decomp-golden/manifest.json';
const CHANGE_REL = 'tests/fixtures/decomp-golden/CHANGE.json';

export function validateGoldenRebaseline({ changedFiles = [], changeData = null } = {}) {
  const norm = new Set((changedFiles || []).map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')));
  if (!norm.has(MANIFEST_REL)) {
    return { ok: true, manifestChanged: false, errors: [] };
  }

  const errors = [];
  if (!norm.has(CHANGE_REL)) {
    errors.push(`${MANIFEST_REL} changed without updating ${CHANGE_REL}`);
  }
  if (!changeData || typeof changeData !== 'object') {
    errors.push(`${CHANGE_REL} is missing or invalid JSON`);
    return { ok: false, manifestChanged: true, errors };
  }

  const before = changeData.before || {};
  const after = changeData.after || {};
  const beforeBytes = Number(before.totalBytes || 0);
  const afterBytes = Number(after.totalBytes || 0);
  const beforeClang = Number(before.clangPass ?? -1);
  const afterClang = Number(after.clangPass ?? -1);
  const beforeUndecl = Number(before.undeclaredNames ?? -1);
  const afterUndecl = Number(after.undeclaredNames ?? -1);

  if (beforeBytes <= 0 || afterBytes <= 0) {
    errors.push(`${CHANGE_REL} must provide positive numeric before.totalBytes and after.totalBytes`);
  } else if (afterBytes < beforeBytes * 0.85) {
    const pct = (((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(1);
    errors.push(`Golden totalBytes dropped by ${pct}% (${beforeBytes} -> ${afterBytes}, max allowed drop < 15%)`);
  }

  if (beforeClang < 0 || afterClang < 0) {
    errors.push(`${CHANGE_REL} must provide non-negative before.clangPass and after.clangPass`);
  } else if (afterClang < beforeClang) {
    errors.push(`Golden clang -fsyntax-only pass count regressed (${beforeClang} -> ${afterClang})`);
  }

  if (beforeUndecl < 0 || afterUndecl < 0) {
    errors.push(`${CHANGE_REL} must provide non-negative before.undeclaredNames and after.undeclaredNames`);
  } else if (afterUndecl > beforeUndecl) {
    errors.push(`Golden undeclaredNames increased (${beforeUndecl} -> ${afterUndecl})`);
  }

  return { ok: errors.length === 0, manifestChanged: true, errors };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const baseIdx = args.indexOf('--base');
  const baseRef = baseIdx >= 0 ? args[baseIdx + 1] : (process.env.GITHUB_BASE_REF || '');
  let changedFiles = [];
  if (baseRef) {
    const ref = baseRef.startsWith('origin/') || /^[0-9a-f]{40}$/.test(baseRef) ? baseRef : `origin/${baseRef}`;
    const diff = spawnSync('git', ['diff', '--name-only', `${ref}...HEAD`], { cwd: DEFAULT_ROOT, encoding: 'utf8' });
    if (diff.status === 0) changedFiles = diff.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }
  const changePath = path.join(DEFAULT_ROOT, CHANGE_REL);
  let changeData = null;
  if (fs.existsSync(changePath)) {
    try { changeData = JSON.parse(fs.readFileSync(changePath, 'utf8')); } catch { changeData = null; }
  }
  const res = validateGoldenRebaseline({ changedFiles, changeData });
  if (res.ok) {
    console.log(`[G-GOLDEN] PASS: manifestChanged=${res.manifestChanged}`);
  } else {
    console.error('[G-GOLDEN] FAIL:');
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
}
