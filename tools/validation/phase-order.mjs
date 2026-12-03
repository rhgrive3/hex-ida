#!/usr/bin/env node
/**
 * WO-2 G-ORDER Gate (L6).
 *
 * Reads `Phase: <id>` from PR title/body and verifies that every prerequisite
 * phase in docs/ledger/phases.json has status === "done" and real passing evidence.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PHASES_REL = 'docs/ledger/phases.json';
const SHA40_RE = /^[0-9a-f]{40}$/;

export function extractDeclaredPhases(text) {
  const phases = [];
  const re = /(?:^|\n)\s*Phase:\s*([A-Za-z0-9_-]+)/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    phases.push(m[1].trim());
  }
  return [...new Set(phases)];
}

export function checkPhaseOrder({
  repoRoot = DEFAULT_ROOT,
  title = '',
  body = '',
  phasesData = null,
} = {}) {
  const declared = extractDeclaredPhases(`${title}\n${body}`);
  if (declared.length === 0) {
    return { ok: true, declared: [], errors: [], message: 'No Phase: tag declared' };
  }

  const data = phasesData || JSON.parse(fs.readFileSync(path.join(repoRoot, PHASES_REL), 'utf8'));
  const byId = new Map((data.phases || []).map((p) => [p.id, p]));
  const errors = [];

  for (const id of declared) {
    const phase = byId.get(id);
    if (!phase) {
      errors.push(`Unknown phase "${id}" not found in ${PHASES_REL}`);
      continue;
    }
    for (const reqId of phase.requires || []) {
      const req = byId.get(reqId);
      if (!req) {
        errors.push(`Phase ${id} requires unknown phase "${reqId}"`);
        continue;
      }
      if (req.status !== 'done') {
        errors.push(`Phase ${id} requires ${reqId} to be "done", but status is "${req.status}"`);
        continue;
      }
      const ev = Array.isArray(req.evidence) ? req.evidence : [];
      if (ev.length === 0) {
        errors.push(`Phase ${id} requires ${reqId} to have verified CI evidence, but evidence is empty`);
        continue;
      }
      for (const row of ev) {
        if (!SHA40_RE.test(String(row.sha || '')) || !Number.isSafeInteger(Number(row.run_id)) || Number(row.run_id) <= 0 || row.conclusion !== 'success') {
          errors.push(`Phase ${id} prerequisite ${reqId} has invalid/non-passing evidence: ${JSON.stringify(row)}`);
        }
      }
    }
  }

  return { ok: errors.length === 0, declared, errors };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
  const title = getArg('--title') || process.env.PR_TITLE || '';
  const body = getArg('--body') || process.env.PR_BODY || '';
  const res = checkPhaseOrder({ title, body });
  if (res.ok) {
    console.log(`[G-ORDER] PASS: ${res.declared.length ? `verified phases ${res.declared.join(', ')}` : res.message}`);
  } else {
    console.error('[G-ORDER] FAIL:');
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
}
