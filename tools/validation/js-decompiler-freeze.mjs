#!/usr/bin/env node
/**
 * WO-1 G-JSDECOMP Gate (§4.4 / Roadmap D-5): Freeze js/decompiler/ line count.
 *
 * Counts total lines across js/decompiler/ and fails if the total
 * exceeds tools/validation/js-decompiler-lines-baseline.json.
 * When `--base <ref>` is provided, also rejects any increase of `maxLines`
 * in tools/validation/js-decompiler-lines-baseline.json relative to `<ref>`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_REL = 'tools/validation/js-decompiler-lines-baseline.json';

export function countJsDecompilerLines(repoRoot = DEFAULT_ROOT) {
  const targetDir = path.join(repoRoot, 'js/decompiler');
  const files = {};
  let totalLines = 0;

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(js|mjs|cjs)$/.test(entry.name)) {
        const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
        const content = fs.readFileSync(full, 'utf8');
        const count = content.length === 0 ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
        files[rel] = count;
        totalLines += count;
      }
    }
  }

  walk(targetDir);
  const sorted = {};
  for (const k of Object.keys(files).sort()) sorted[k] = files[k];
  return { totalLines, fileCount: Object.keys(sorted).length, files: sorted };
}

function readBaselineFromGitRef(repoRoot, baseRef) {
  const ref = baseRef.startsWith('origin/') || /^[0-9a-f]{40}$/.test(baseRef) ? baseRef : `origin/${baseRef}`;
  const show = spawnSync('git', ['show', `${ref}:${BASELINE_REL}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (show.error || show.status !== 0) {
    const detail = (show.stderr || show.error?.message || '').trim();
    return { ok: false, error: `Failed to read ${BASELINE_REL} from base "${ref}": ${detail}` };
  }
  try {
    const parsed = JSON.parse(show.stdout);
    const baseMaxLines = parsed?.maxLines;
    if (typeof baseMaxLines !== 'number' || !Number.isFinite(baseMaxLines) || baseMaxLines < 0) {
      return { ok: false, error: `Invalid maxLines in ${ref}:${BASELINE_REL}` };
    }
    return { ok: true, baseMaxLines };
  } catch (err) {
    return { ok: false, error: `Malformed JSON in ${ref}:${BASELINE_REL}: ${err.message}` };
  }
}

export function checkJsDecompilerFreeze({
  repoRoot = DEFAULT_ROOT,
  maxLinesOverride = null,
  baseRef = '',
  baseMaxLinesOverride = null,
} = {}) {
  const cur = countJsDecompilerLines(repoRoot);
  let maxLines = maxLinesOverride;
  if (maxLines == null) {
    const bp = path.join(repoRoot, BASELINE_REL);
    if (!fs.existsSync(bp)) {
      return { ok: false, currentLines: cur.totalLines, maxLines: 0, delta: cur.totalLines, reason: `Missing baseline ${BASELINE_REL}` };
    }
    maxLines = Number(JSON.parse(fs.readFileSync(bp, 'utf8')).maxLines || 0);
  }

  let baseMaxLines = baseMaxLinesOverride;
  const trimmedBase = String(baseRef || '').trim();
  if (baseMaxLines == null && trimmedBase) {
    const baseRes = readBaselineFromGitRef(repoRoot, trimmedBase);
    if (!baseRes.ok) {
      return {
        ok: false,
        currentLines: cur.totalLines,
        maxLines,
        delta: cur.totalLines - maxLines,
        fileCount: cur.fileCount,
        reason: baseRes.error,
      };
    }
    baseMaxLines = baseRes.baseMaxLines;
  }

  if (baseMaxLines != null && maxLines > baseMaxLines) {
    return {
      ok: false,
      currentLines: cur.totalLines,
      maxLines,
      baseMaxLines,
      delta: maxLines - baseMaxLines,
      fileCount: cur.fileCount,
      reason: `Baseline maxLines increased (${baseMaxLines} -> ${maxLines}); ratchet cannot be raised`,
    };
  }

  const delta = cur.totalLines - maxLines;
  const ok = cur.totalLines <= maxLines;
  return {
    ok,
    currentLines: cur.totalLines,
    maxLines,
    baseMaxLines,
    delta,
    fileCount: cur.fileCount,
    reason: ok ? 'within freeze ceiling' : `js/decompiler/ grew by +${delta} lines (${maxLines} -> ${cur.totalLines})`,
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  if (process.argv.includes('--update-baseline')) {
    const cur = countJsDecompilerLines(DEFAULT_ROOT);
    fs.writeFileSync(
      path.join(DEFAULT_ROOT, BASELINE_REL),
      `${JSON.stringify({ schemaVersion: 1, maxLines: cur.totalLines, fileCount: cur.fileCount, files: cur.files }, null, 2)}\n`,
    );
    console.log(`[G-JSDECOMP] Updated ${BASELINE_REL}: maxLines=${cur.totalLines} across ${cur.fileCount} files`);
    process.exit(0);
  }
  const args = process.argv.slice(2);
  const baseIdx = args.indexOf('--base');
  const rawBase = baseIdx >= 0 ? args[baseIdx + 1] : '';
  const baseRef = ((rawBase && !rawBase.startsWith('--') ? rawBase : '') || process.env.GITHUB_BASE_REF || '').trim();
  const res = checkJsDecompilerFreeze({ baseRef });
  if (res.ok) {
    console.log(`[G-JSDECOMP] PASS: ${res.currentLines} lines across ${res.fileCount} files (max=${res.maxLines}, delta=${res.delta})`);
  } else {
    console.error(`[G-JSDECOMP] FAIL: ${res.reason}`);
    process.exit(1);
  }
}
