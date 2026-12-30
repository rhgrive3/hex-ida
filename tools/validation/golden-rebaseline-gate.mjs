#!/usr/bin/env node
/**
 * WO-1 G-GOLDEN Gate (§4.4): Golden Rebaseline Quality Gate.
 *
 * If tests/fixtures/decomp-golden/manifest.json changes in a PR:
 *  1. tests/fixtures/decomp-golden/CHANGE.json MUST be present and updated.
 *  2. Total output bytes MUST NOT drop by >= 15%.
 *  3. clang -fsyntax-only pass count MUST NOT decrease.
 *  4. Undeclared identifier count MUST NOT increase without per-function reasons.
 *  5. Both totalBytes values MUST match their respective manifests.
 */
import { prComparison } from './pr-merge-base.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFEST_REL = 'tests/fixtures/decomp-golden/manifest.json';
const CHANGE_REL = 'tests/fixtures/decomp-golden/CHANGE.json';

function parseFiniteMetric(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NaN;
  return value;
}

export function computeManifestTotalBytes(manifestData) {
  if (!manifestData || typeof manifestData !== 'object') return NaN;
  const entries = manifestData.functions || manifestData.entries;
  if (!Array.isArray(entries) || entries.length === 0) return NaN;
  let total = 0;
  for (const fn of entries) {
    if (typeof fn?.output_bytes === 'number' && Number.isFinite(fn.output_bytes) && fn.output_bytes >= 0) {
      total += fn.output_bytes;
    } else if (typeof fn?.expected_c === 'string') {
      total += Buffer.byteLength(fn.expected_c, 'utf8');
    } else if (typeof fn?.c === 'string') {
      total += Buffer.byteLength(fn.c, 'utf8');
    } else if (typeof fn?.output === 'string') {
      total += Buffer.byteLength(fn.output, 'utf8');
    } else {
      return NaN;
    }
  }
  return total;
}

export function validateGoldenRebaseline({ changedFiles = [], changeData = null, manifestData = null, baseManifestData = null } = {}) {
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

  const before = changeData.before && typeof changeData.before === 'object' ? changeData.before : {};
  const after = changeData.after && typeof changeData.after === 'object' ? changeData.after : {};
  const beforeBytes = parseFiniteMetric(before.totalBytes);
  const afterBytes = parseFiniteMetric(after.totalBytes);
  const beforeClang = parseFiniteMetric(before.clangPass);
  const afterClang = parseFiniteMetric(after.clangPass);
  const beforeUndecl = parseFiniteMetric(before.undeclaredNames);
  const afterUndecl = parseFiniteMetric(after.undeclaredNames);

  // REG-GOLDEN-BASE (tests/validation/wo2-gates.test.mjs): reject a
  // fabricated 8000 -> 8000 claim when the actual base contains 10000 bytes.
  const originalBytes = computeManifestTotalBytes(baseManifestData);
  if (!Number.isFinite(originalBytes) || originalBytes <= 0) {
    errors.push(`Invalid merge-base ${MANIFEST_REL}`);
  } else if (beforeBytes !== originalBytes) {
    errors.push(`${CHANGE_REL} before.totalBytes (${beforeBytes}) does not match merge-base ${MANIFEST_REL} totalBytes (${originalBytes})`);
  }
  if (!Number.isFinite(beforeBytes) || !Number.isFinite(afterBytes) || beforeBytes <= 0 || afterBytes <= 0) {
    errors.push(`${CHANGE_REL} must provide positive finite numeric before.totalBytes and after.totalBytes`);
  } else if (afterBytes * 100 <= beforeBytes * 85) {
    const pct = (((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(1);
    errors.push(`Golden totalBytes dropped by ${pct}% (${beforeBytes} -> ${afterBytes}, max allowed drop < 15%)`);
  }

  if (!Number.isFinite(beforeClang) || !Number.isFinite(afterClang) || beforeClang < 0 || afterClang < 0) {
    errors.push(`${CHANGE_REL} must provide non-negative finite numeric before.clangPass and after.clangPass`);
  } else if (afterClang < beforeClang) {
    errors.push(`Golden clang -fsyntax-only pass count regressed (${beforeClang} -> ${afterClang})`);
  }

  if (!Number.isFinite(beforeUndecl) || !Number.isFinite(afterUndecl) || beforeUndecl < 0 || afterUndecl < 0) {
    errors.push(`${CHANGE_REL} must provide non-negative finite numeric before.undeclaredNames and after.undeclaredNames`);
  } else if (afterUndecl > beforeUndecl) {
    errors.push(`Golden undeclaredNames increased (${beforeUndecl} -> ${afterUndecl})`);
  }

  // REG-GOLDEN-MISSING (tests/validation/wo1-quality-gates.test.mjs): a
  // deleted or JSON-null manifest cannot verify a claimed 100-byte output.
  const actualTotalBytes = computeManifestTotalBytes(manifestData);
  if (!Number.isFinite(actualTotalBytes) || actualTotalBytes <= 0) {
    errors.push(`${MANIFEST_REL} is invalid or missing output_bytes for verification`);
  } else if (Number.isFinite(afterBytes) && afterBytes !== actualTotalBytes) {
    errors.push(`${CHANGE_REL} after.totalBytes (${afterBytes}) does not match actual ${MANIFEST_REL} totalBytes (${actualTotalBytes})`);
  }

  return { ok: errors.length === 0, manifestChanged: true, errors };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const baseIdx = args.indexOf('--base');
  const rawBase = baseIdx >= 0 ? args[baseIdx + 1] : '';
  const baseRef = ((rawBase && !rawBase.startsWith('--') ? rawBase : '') || process.env.GITHUB_BASE_REF || '').trim();
  const isPullRequest = process.env.GITHUB_EVENT_NAME === 'pull_request';

  let changedFiles = [];
  let baseManifestData = null;
  if (isPullRequest && !baseRef) {
    console.error('[G-GOLDEN] FAIL: pull_request requires a non-empty --base ref or GITHUB_BASE_REF');
    process.exit(1);
  }
  if (baseRef) {
    const ref = baseRef.startsWith('origin/') || /^[0-9a-f]{40}$/.test(baseRef) ? baseRef : `origin/${baseRef}`;
    // REG-GOLDEN-MISSING: a rename away from manifest.json is a deletion too.
    try {
      const comparison = prComparison(DEFAULT_ROOT, ref);
      changedFiles = comparison.diff(['--name-only', '--no-renames', '-z'], [MANIFEST_REL, CHANGE_REL]).split('\0').filter(Boolean);
      if (changedFiles.includes(MANIFEST_REL)) baseManifestData = comparison.originalJson(MANIFEST_REL);
    } catch (error) {
      console.error(`[G-GOLDEN] FAIL: git diff failed or invalid merge-base manifest: ${error.message}`);
      process.exit(1);
    }
  }

  const changePath = path.join(DEFAULT_ROOT, CHANGE_REL);
  let changeData = null;
  if (fs.existsSync(changePath)) {
    try { changeData = JSON.parse(fs.readFileSync(changePath, 'utf8')); } catch { changeData = null; }
  }
  const manifestPath = path.join(DEFAULT_ROOT, MANIFEST_REL);
  let manifestData = null;
  if (fs.existsSync(manifestPath)) {
    try { manifestData = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { manifestData = {}; }
  }
  const res = validateGoldenRebaseline({ changedFiles, changeData, manifestData, baseManifestData });
  if (res.ok) {
    console.log(`[G-GOLDEN] PASS: manifestChanged=${res.manifestChanged}`);
  } else {
    console.error('[G-GOLDEN] FAIL:');
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
}
