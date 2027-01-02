#!/usr/bin/env node
/**
 * WO-2 G-ORDER Gate (L6).
 *
 * 1. Ledger consistency (always, never bypassable): a phase in
 *    docs/ledger/phases.json may be `done` only when every phase it `requires`
 *    is `done` too.
 * 2. Declared phases: `Phase: <id>` in the PR title/body. Every prerequisite
 *    must be `done` with real passing evidence.
 * 3. Path-derived phases (no self-declaration needed): changed files
 *    (`git diff --name-only <base>...HEAD`) are mapped to phases by
 *    tools/validation/phase-path-rules.json. Every rule requirement must be
 *    `done` with real passing evidence. The `fix-main` label or a
 *    `Phase-override: <reason>` line in the PR body bypasses (3) only; the
 *    bypass is printed.
 *
 * Usage:
 *   node tools/validation/phase-order.mjs [--base <sha|ref>] [--title ..] [--body ..]
 *        [--labels a,b] [--changed-files a,b]
 *   (PR_TITLE / PR_BODY / PR_LABELS env vars are used when flags are absent.)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PHASES_REL = 'docs/ledger/phases.json';
const PATH_RULES_REL = 'tools/validation/phase-path-rules.json';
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

/** Returns the trimmed reason of the first non-empty `Phase-override: <reason>` line, else null. */
export function extractPhaseOverride(text) {
  const re = /(?:^|\n)[ \t]*Phase-override:[ \t]*([^\r\n]*)/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const reason = m[1].trim();
    if (reason) return reason;
  }
  return null;
}

export function globToRegExp(pattern) {
  let re = '';
  const p = String(pattern);
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        // `**/` matches zero or more directories; trailing `**` matches anything.
        if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

export function loadPathRules(repoRoot = DEFAULT_ROOT) {
  const abs = path.join(repoRoot, PATH_RULES_REL);
  const data = JSON.parse(fs.readFileSync(abs, 'utf8'));
  return Array.isArray(data.rules) ? data.rules : [];
}

/** Maps changed files to the path rules they trigger: [{ rule, files }]. */
export function matchPathRules(changedFiles = [], rules = []) {
  const out = [];
  for (const rule of rules) {
    const regs = (rule.paths || []).map(globToRegExp);
    const files = changedFiles
      .map((f) => String(f).replaceAll('\\', '/').replace(/^\.\//, ''))
      .filter((f) => regs.some((r) => r.test(f)));
    if (files.length) out.push({ rule, files });
  }
  return out;
}

/** A phase may be `done` only if every phase it requires is `done`. */
export function checkPhaseStatusConsistency(data) {
  const errors = [];
  const byId = new Map((data?.phases || []).map((p) => [p.id, p]));
  for (const phase of data?.phases || []) {
    // REG-WO1-C-G15 (#10308): two ordinary green CI runs can satisfy the
    // generic ledger, but do not establish WO1 §7.2–7.4. Until a trusted
    // per-kind corpus/re-execution and retirement-proof verifier is wired,
    // no ledger value may attest C completion. In-progress work is allowed;
    // neither a phase override nor a self-authored receipt can waive G15.
    // The reviewed G15 verifier integration must replace this blocker, not
    // merely delete it. See tests/validation/wo2-gates.test.mjs.
    if (phase.id === 'WO1-C' && phase.status === 'done') {
      errors.push('Phase WO1-C cannot be "done": G15 exact-SHA corpus and retirement evidence verifier is not integrated (WO1 §7.2–7.4)');
    }
    for (const reqId of phase.requires || []) {
      const req = byId.get(reqId);
      if (!req) {
        errors.push(`Phase ${phase.id} requires unknown phase "${reqId}"`);
      } else if (phase.status === 'done' && req.status !== 'done') {
        errors.push(`Phase ${phase.id} is "done" but its prerequisite ${reqId} is "${req.status}"`);
      }
    }
  }
  return errors;
}

function requirementErrors(context, reqId, byId) {
  const req = byId.get(reqId);
  if (!req) return [`${context} requires unknown phase "${reqId}"`];
  if (req.status !== 'done') return [`${context} requires ${reqId} to be "done", but status is "${req.status}"`];
  const ev = Array.isArray(req.evidence) ? req.evidence : [];
  if (ev.length === 0) return [`${context} requires ${reqId} to have verified CI evidence, but evidence is empty`];
  const errors = [];
  for (const row of ev) {
    if (!SHA40_RE.test(String(row.sha || '')) || !Number.isSafeInteger(Number(row.run_id)) || Number(row.run_id) <= 0 || row.conclusion !== 'success') {
      errors.push(`${context} prerequisite ${reqId} has invalid/non-passing evidence: ${JSON.stringify(row)}`);
    }
  }
  return errors;
}

export function checkPhaseOrder({
  repoRoot = DEFAULT_ROOT,
  title = '',
  body = '',
  labels = [],
  changedFiles = null,
  phasesData = null,
  pathRules = null,
} = {}) {
  const declared = extractDeclaredPhases(`${title}\n${body}`);
  const data = phasesData || JSON.parse(fs.readFileSync(path.join(repoRoot, PHASES_REL), 'utf8'));
  const byId = new Map((data.phases || []).map((p) => [p.id, p]));
  const errors = checkPhaseStatusConsistency(data);

  for (const id of declared) {
    const phase = byId.get(id);
    if (!phase) {
      errors.push(`Unknown phase "${id}" not found in ${PHASES_REL}`);
      continue;
    }
    for (const reqId of phase.requires || []) errors.push(...requirementErrors(`Phase ${id}`, reqId, byId));
  }

  const rules = pathRules || (changedFiles && changedFiles.length ? loadPathRules(repoRoot) : []);
  const implied = changedFiles ? matchPathRules(changedFiles, rules) : [];
  const pathErrors = [];
  for (const { rule, files } of implied) {
    const reqs = new Set(rule.requires || []);
    const phase = byId.get(rule.phase);
    if (rule.phase && !phase) pathErrors.push(`Path rule ${rule.id} names unknown phase "${rule.phase}"`);
    for (const r of phase?.requires || []) reqs.add(r);
    const shown = files.slice(0, 5).join(', ') + (files.length > 5 ? ` (+${files.length - 5} more)` : '');
    for (const reqId of reqs) {
      pathErrors.push(...requirementErrors(`Path rule ${rule.id} (phase ${rule.phase}${rule.gate ? `, ${rule.gate}` : ''}; changed: ${shown})`, reqId, byId));
    }
  }

  const labelSet = new Set((labels || []).map((l) => String(l).trim()).filter(Boolean));
  const overrideReason = extractPhaseOverride(body);
  let bypass = null;
  if (pathErrors.length && labelSet.has('fix-main')) bypass = { by: 'label fix-main', reason: 'fix-main label', bypassed: pathErrors };
  else if (pathErrors.length && overrideReason) bypass = { by: 'Phase-override', reason: overrideReason, bypassed: pathErrors };
  if (!bypass) errors.push(...pathErrors);

  return {
    ok: errors.length === 0,
    declared,
    implied: implied.map(({ rule, files }) => ({ rule: rule.id, phase: rule.phase, files })),
    bypass,
    errors,
  };
}

export function changedFilesFromBase(baseRef, repoRoot = DEFAULT_ROOT) {
  const ref = baseRef.startsWith('origin/') || /^[0-9a-f]{40}$/.test(baseRef) ? baseRef : `origin/${baseRef}`;
  const diff = spawnSync('git', ['diff', '--name-only', `${ref}...HEAD`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (diff.status !== 0) {
    throw new Error(`git diff --name-only ${ref}...HEAD failed: ${(diff.stderr || '').trim()}`);
  }
  return diff.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
  const title = getArg('--title') || process.env.PR_TITLE || '';
  const body = getArg('--body') || process.env.PR_BODY || '';
  const labelsRaw = getArg('--labels') || process.env.PR_LABELS || '';
  const labels = labelsRaw ? labelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const baseRef = getArg('--base');
  const changedArg = getArg('--changed-files');
  let changedFiles = null;
  try {
    if (changedArg) changedFiles = changedArg.split(',').map((s) => s.trim()).filter(Boolean);
    else if (baseRef) changedFiles = changedFilesFromBase(baseRef);
  } catch (err) {
    console.error(`[G-ORDER] FAIL: cannot compute changed files: ${err.message}`);
    process.exit(1);
  }
  const res = checkPhaseOrder({ title, body, labels, changedFiles });
  if (changedFiles === null) console.log('[G-ORDER] note: no --base given; path rules not evaluated (ledger consistency and Phase: lines still checked)');
  for (const imp of res.implied) console.log(`[G-ORDER] path rule ${imp.rule} -> phase ${imp.phase} (${imp.files.length} file(s))`);
  if (res.bypass) {
    console.log(`::warning title=G-ORDER bypassed::${res.bypass.by}: ${res.bypass.reason}`);
    console.log(`[G-ORDER] BYPASS via ${res.bypass.by} (reason: ${res.bypass.reason}). Bypassed findings:`);
    for (const e of res.bypass.bypassed) console.log(`  - ${e}`);
  }
  if (res.ok) {
    const what = [res.declared.length ? `declared ${res.declared.join(', ')}` : 'no Phase: tag', `${res.implied.length} path rule(s) matched`].join('; ');
    console.log(`[G-ORDER] PASS: ${what}`);
  } else {
    console.error('[G-ORDER] FAIL:');
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
}
