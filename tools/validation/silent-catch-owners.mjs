#!/usr/bin/env node
/**
 * WO-2 G-SILENT Per-Owner Ratchet (L9).
 *
 * Splits silent-catch counts across Roadmap §5 work-order owners (wo1..wo5)
 * into tools/validation/silent-catch-baseline.wo{1..5}.json and fails if any
 * owner's total or per-file count increases above its committed baseline.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildBaselineObject, newLineFallbacks, scanSilentCatches } from './no-silent-catch.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OWNERS = ['wo1', 'wo2', 'wo3', 'wo4', 'wo5'];

export function ownerForJsPath(relPath) {
  const p = String(relPath).replace(/\\/g, '/');
  if (
    p === 'js/decompile.js'
    || p === 'js/decompile-legacy.js'
    || p === 'js/decompile-base.js'
    || p.startsWith('js/decompiler/')
    || p === 'js/core/hex-engine-bridge.js'
  ) return 'wo1';

  if (
    p === 'js/program.js'
    || p === 'js/pinpoint.js'
    || p.startsWith('js/pinpoint/')
    || p.startsWith('js/analysis/cxx/')
    || [
      'js/analysis/virtual-tree.js',
      'js/analysis/cocitation-clusters.js',
      'js/analysis/va-locality-expander.js',
      'js/analysis/semantic-namer.js',
      'js/evidence.js',
      'js/goals.js',
      'js/narrate.js',
      'js/rank.js',
      'js/role.js',
      'js/vendors.js',
    ].includes(p)
  ) return 'wo3';

  if (
    p.startsWith('js/platform/engine-worker')
    || p === 'js/platform/work-budget.js'
    || p === 'js/analysis/wasm-suite.js'
    || (p.startsWith('js/analysis/wasm-') && p !== 'js/analysis/wasm-input-builder.js')
    || p === 'js/auto.js'
    || p === 'js/analysis/investigation-service.js'
    || p.startsWith('js/analysis/query/')
    || p.startsWith('js/ai/')
    || p === 'js/tools-base.js'
    || p === 'js/script.js'
  ) return 'wo4';

  if (
    p === 'js/app.js'
    || p === 'js/backend.js'
    || p.startsWith('js/binary/')
    || p.startsWith('js/bytesource/')
    || p.startsWith('js/analysis/apple/')
    || p.startsWith('js/cache/')
    || p === 'js/platform/worker.js'
    || p.startsWith('js/scan-')
    || p === 'js/names.js'
    || p === 'js/chained.js'
    || [
      'js/analysis/wasm-input-builder.js',
      'js/analysis/crypto-entropy.js',
      'js/analysis/binary-identity-digest.js',
    ].includes(p)
  ) return 'wo5';

  return 'wo2';
}

export function groupSilentCatchesByOwner(scanResult) {
  const byOwner = Object.fromEntries(OWNERS.map((o) => [o, { total: 0, files: {} }]));
  for (const [file, count] of Object.entries(scanResult.files || {})) {
    const owner = ownerForJsPath(file);
    byOwner[owner].files[file] = count;
    byOwner[owner].total += count;
  }
  return byOwner;
}

export function checkOwnerBaselines({ repoRoot = DEFAULT_ROOT, update = false } = {}) {
  const raw = scanSilentCatches({ repoRoot });
  // REG-OWNER-COUNT (tests/validation/wo2-gates.test.mjs): an empty js/ tree
  // must fail before --update can replace all five baselines with zeroes.
  if (!raw.totalScannedFiles) throw new Error('No JavaScript files scanned under js/');
  const scan = buildBaselineObject(raw);
  const grouped = groupSilentCatchesByOwner(scan);
  const failures = [];
  if (!update && Object.keys(raw.legacyFallbacks).length) {
    const globalPath = path.join(repoRoot, 'tools/validation/silent-catch-baseline.json');
    const baseline = fs.existsSync(globalPath) ? JSON.parse(fs.readFileSync(globalPath, 'utf8')) : {};
    failures.push(...newLineFallbacks(raw, baseline));
  }
  const summary = {};

  for (const owner of OWNERS) {
    const rel = `tools/validation/silent-catch-baseline.${owner}.json`;
    const abs = path.join(repoRoot, rel);
    const cur = grouped[owner];
    if (update) {
      fs.writeFileSync(abs, `${JSON.stringify({
        schemaVersion: 1,
        owner: owner.toUpperCase(),
        total: cur.total,
        fileCount: Object.keys(cur.files).length,
        files: cur.files,
      }, null, 2)}\n`);
      summary[owner] = { current: cur.total, baseline: cur.total, delta: 0 };
      continue;
    }

    if (!fs.existsSync(abs)) {
      failures.push(`Missing owner baseline ${rel}`);
      continue;
    }
    const base = JSON.parse(fs.readFileSync(abs, 'utf8'));
    // REG-OWNER-COUNT: "oops" compares as NaN and would admit any increase.
    // Require the same typed owner and counts that --update writes.
    const entries = Object.entries(base?.files ?? {});
    if (base?.schemaVersion !== 1 || base.owner !== owner.toUpperCase() ||
        !base.files || typeof base.files !== 'object' || Array.isArray(base.files) ||
        base.fileCount !== entries.length || !Number.isSafeInteger(base.total) ||
        entries.some(([file, n]) => ownerForJsPath(file) !== owner || !Number.isSafeInteger(n) || n < 0) ||
        entries.reduce((sum, [, n]) => sum + n, 0) !== base.total) {
      failures.push(`Invalid owner or silent-catch counts in ${rel}`);
      continue;
    }
    const { total: baseTotal, files: baseFiles } = base;
    summary[owner] = { current: cur.total, baseline: baseTotal, delta: cur.total - baseTotal };

    if (cur.total > baseTotal) {
      failures.push(`${owner.toUpperCase()}: total silent catches increased ${baseTotal} -> ${cur.total} (+${cur.total - baseTotal})`);
    }
    for (const [file, count] of Object.entries(cur.files)) {
      const prev = baseFiles[file] ?? 0;
      if (count > prev) {
        failures.push(`${owner.toUpperCase()} ${file}: silent catches increased ${prev} -> ${count} (+${count - prev})`);
      }
    }
  }

  const total = OWNERS.reduce((s, o) => s + (summary[o]?.current || 0), 0);
  return { ok: failures.length === 0, total, summary, failures };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const update = process.argv.includes('--update');
  const res = checkOwnerBaselines({ update });
  if (update) {
    console.log(`[G-SILENT] Updated per-owner baselines (total=${res.total}): ${OWNERS.map((o) => `${o}=${res.summary[o].current}`).join(', ')}`);
    process.exit(0);
  }
  if (res.ok) {
    console.log(`[G-SILENT] PASS (total=${res.total}): ${OWNERS.map((o) => `${o}=${res.summary[o].current}/${res.summary[o].baseline}`).join(', ')}`);
  } else {
    console.error('[G-SILENT] FAIL:');
    for (const f of res.failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}
