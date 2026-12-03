#!/usr/bin/env node
/**
 * WO-4 Stage 0 (L2): G-CLOCK — No Clock-Based Analysis Decisions Ratchet.
 *
 * Scans js/** for Date.now(), performance.now(), new Date(), and constant-delay
 * setTimeout(..., n), classifying each occurrence as:
 *   - exempt: marked with `// clock-ok: <reason>` on the same or preceding line
 *   - report-only: purely telemetry/logging/timestamp formatting (does not affect control flow or result)
 *   - decision: flows into if/while/for/ternary/comparison/return/result or is ambiguous (fail-closed)
 *
 * Enforces per-owner and per-file ratchet against tools/validation/clock-decisions-baseline.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownerForJsPath } from './silent-catch-owners.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_REL = 'tools/validation/clock-decisions-baseline.json';
const OWNERS = ['wo1', 'wo2', 'wo3', 'wo4', 'wo5'];

const CLOCK_OK_RE = /\/\/\s*clock-ok\s*:\s*\S+/i;
const CLOCK_CALL_RE = /\b(?:Date\.now\s*\(\s*\)|performance\.now\s*\(\s*\)|new\s+Date\s*\([^)]*\)|setTimeout\s*\([^,]+,\s*\d+(?:\.\d+)?\s*(?:,|\)))/g;

const REPORT_ONLY_LINE_RE = /(?:\bconsole\.(?:log|info|warn|error|debug|time|timeEnd)\b|\blogger\.|\brecord(?:Slow|Timing|Metric|Telemetry|Fallback)\b|\bmark\s*\(|\bmeasure\s*\(|\b(?:elapsedMs|durationMs|wallMs|startedAt|createdAt|updatedAt|timestamp|generatedAt|recordedAt|savedAt|loadedAt|fetchedAt|lastSeenAt|toISOString)\b)/;
const DECISION_SYNTAX_RE = /\b(?:if|while|for|return|switch)\b|[<>]=?|===|!==|\?[^?]*:/;

function walkJsFiles(dir, rootDir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      walkJsFiles(full, rootDir, out);
    } else if (ent.isFile() && /\.(?:m?js|cjs)$/.test(ent.name)) {
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      out.push({ rel, full });
    }
  }
  return out;
}

function stripLineComment(line) {
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue; }
    if (!inSingle && !inDouble && !inTemplate && ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Simple intra-function flow check: if a clock read is assigned to a variable `v`,
 * check subsequent lines (up to 40 lines or closing function brace) to see whether `v`
 * is used in a decision (if/while/for/comparison/return) or only in report/telemetry.
 */
function classifyClockMatch(lines, lineIdx, matchText) {
  const rawLine = lines[lineIdx] || '';
  const prevLine = lineIdx > 0 ? (lines[lineIdx - 1] || '') : '';

  if (CLOCK_OK_RE.test(rawLine) || CLOCK_OK_RE.test(prevLine)) {
    return 'exempt';
  }

  const code = stripLineComment(rawLine).trim();
  if (!code) return 'report-only';

  // setTimeout(..., N) is always a timing/scheduling decision unless marked clock-ok
  if (/^setTimeout\b/.test(matchText)) {
    return 'decision';
  }

  // Direct decision syntax on the same line (e.g. `if (Date.now() > deadline)`)
  if (DECISION_SYNTAX_RE.test(code)) {
    // Allow pure report-only return of timestamp/ISO string or telemetry object literal
    if (/^\s*return\s+new\s+Date\s*\(\s*\)\.toISOString\s*\(\s*\)\s*;?\s*$/.test(code)) {
      return 'report-only';
    }
    return 'decision';
  }

  // Assigned to a local variable: track usage in the next ~40 lines of the same function
  const assignMatch = code.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
  if (assignMatch) {
    const varName = assignMatch[1];
    const varRe = new RegExp(`\\b${varName.replace(/\$/g, '\\$')}\\b`);
    let usedInDecision = false;
    let usedInReport = false;
    let usedAnywhere = false;
    let braceDepth = 0;

    for (let j = lineIdx + 1; j < Math.min(lines.length, lineIdx + 45); j++) {
      const nextCode = stripLineComment(lines[j] || '');
      for (const ch of nextCode) {
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
      }
      if (braceDepth < -1) break;
      if (!varRe.test(nextCode)) continue;
      usedAnywhere = true;

      if (REPORT_ONLY_LINE_RE.test(nextCode) && !/\b(?:if|while|for)\s*\(/.test(nextCode)) {
        usedInReport = true;
      } else if (DECISION_SYNTAX_RE.test(nextCode)) {
        usedInDecision = true;
        break;
      } else {
        // Ambiguous usage: fail-closed as decision
        usedInDecision = true;
        break;
      }
    }

    if (usedInDecision) return 'decision';
    if (usedInReport && !usedInDecision) return 'report-only';
    if (!usedAnywhere && REPORT_ONLY_LINE_RE.test(code)) return 'report-only';
    return 'decision'; // Fail-closed when unclear
  }

  // Direct telemetry / timestamp property assignment on same line
  if (REPORT_ONLY_LINE_RE.test(code)) {
    return 'report-only';
  }

  // Ambiguous: fail-closed as decision
  return 'decision';
}

export function scanClockDecisionsSource(source, relPath = '<memory>') {
  const lines = String(source || '').split(/\r?\n/);
  const findings = [];
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let scanLine = line;
    if (inBlockComment) {
      const endIdx = scanLine.indexOf('*/');
      if (endIdx < 0) continue;
      scanLine = scanLine.slice(endIdx + 2);
      inBlockComment = false;
    }
    // Strip inline block comments /* ... */
    scanLine = scanLine.replace(/\/\*[\s\S]*?\*\//g, '');
    const openBlock = scanLine.indexOf('/*');
    if (openBlock >= 0) {
      scanLine = scanLine.slice(0, openBlock);
      inBlockComment = true;
    }

    const codeOnly = stripLineComment(scanLine);
    CLOCK_CALL_RE.lastIndex = 0;
    let m;
    while ((m = CLOCK_CALL_RE.exec(codeOnly)) !== null) {
      const classification = classifyClockMatch(lines, i, m[0]);
      findings.push({
        file: relPath,
        line: i + 1,
        match: m[0],
        classification,
      });
    }
  }

  return findings;
}

export function scanClockDecisions({ repoRoot = DEFAULT_ROOT, subdir = 'js' } = {}) {
  const targetDir = path.join(repoRoot, subdir);
  const files = walkJsFiles(targetDir, repoRoot);

  const byOwner = Object.fromEntries(
    OWNERS.map((o) => [o, { decisions: 0, reportOnly: 0, exempt: 0, files: {} }]),
  );
  const totals = { decisions: 0, reportOnly: 0, exempt: 0, totalReads: 0 };
  const allFindings = [];

  for (const { rel, full } of files) {
    const src = fs.readFileSync(full, 'utf8');
    const findings = scanClockDecisionsSource(src, rel);
    if (findings.length === 0) continue;
    const owner = ownerForJsPath(rel);
    let fileDecisions = 0;

    for (const f of findings) {
      allFindings.push({ ...f, owner });
      totals.totalReads++;
      if (f.classification === 'decision') {
        totals.decisions++;
        byOwner[owner].decisions++;
        fileDecisions++;
      } else if (f.classification === 'exempt') {
        totals.exempt++;
        byOwner[owner].exempt++;
      } else {
        totals.reportOnly++;
        byOwner[owner].reportOnly++;
      }
    }
    if (fileDecisions > 0) {
      byOwner[owner].files[rel] = fileDecisions;
    }
  }

  return { totals, byOwner, findings: allFindings };
}

export function buildClockBaseline(scan) {
  const owners = {};
  for (const o of OWNERS) {
    const sortedFiles = {};
    for (const k of Object.keys(scan.byOwner[o].files).sort()) {
      sortedFiles[k] = scan.byOwner[o].files[k];
    }
    owners[o] = {
      decisions: scan.byOwner[o].decisions,
      reportOnly: scan.byOwner[o].reportOnly,
      exempt: scan.byOwner[o].exempt,
      files: sortedFiles,
    };
  }
  return {
    schemaVersion: 1,
    description: 'WO-4 G-CLOCK baseline: clock reads that affect analysis decisions per owner (must only decrease).',
    totals: scan.totals,
    owners,
  };
}

export function checkClockDecisionBaseline({ repoRoot = DEFAULT_ROOT, update = false } = {}) {
  const scan = scanClockDecisions({ repoRoot });
  const baselinePath = path.join(repoRoot, BASELINE_REL);

  if (update) {
    const payload = buildClockBaseline(scan);
    fs.writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return { ok: true, updated: true, scan, baseline: payload, violations: [] };
  }

  if (!fs.existsSync(baselinePath)) {
    return {
      ok: false,
      updated: false,
      scan,
      baseline: null,
      violations: [`Missing baseline file: ${BASELINE_REL}`],
    };
  }

  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const violations = [];

  for (const owner of OWNERS) {
    const cur = scan.byOwner[owner];
    const base = baseline.owners?.[owner] || { decisions: 0, files: {} };
    if (cur.decisions > base.decisions) {
      violations.push(
        `owner ${owner}: clock decisions increased (${cur.decisions} > baseline ${base.decisions})`,
      );
    }
    for (const [file, count] of Object.entries(cur.files)) {
      const baseCount = base.files?.[file] || 0;
      if (count > baseCount) {
        violations.push(
          `owner ${owner} ${file}: clock decisions increased (${count} > baseline ${baseCount})`,
        );
      }
    }
  }

  return { ok: violations.length === 0, updated: false, scan, baseline, violations };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const update = args.has('--update');
  const asJson = args.has('--json');
  const res = checkClockDecisionBaseline({ update });

  if (asJson) {
    console.log(JSON.stringify({
      ok: res.ok,
      totals: res.scan.totals,
      owners: Object.fromEntries(OWNERS.map((o) => [o, {
        decisions: res.scan.byOwner[o].decisions,
        reportOnly: res.scan.byOwner[o].reportOnly,
        exempt: res.scan.byOwner[o].exempt,
      }])),
      violations: res.violations,
    }, null, 2));
  } else {
    const summary = OWNERS.map((o) => {
      const base = res.baseline?.owners?.[o]?.decisions ?? '?';
      return `${o}=${res.scan.byOwner[o].decisions}/${base}`;
    }).join(', ');
    if (res.ok) {
      console.log(
        `[G-CLOCK] ${update ? 'UPDATED' : 'PASS'} (decisions=${res.scan.totals.decisions}, reportOnly=${res.scan.totals.reportOnly}, exempt=${res.scan.totals.exempt}): ${summary}`,
      );
    } else {
      console.error(`[G-CLOCK] FAIL (${res.violations.length} violation(s)):`);
      for (const v of res.violations) console.error(`  - ${v}`);
      process.exit(1);
    }
  }
}
