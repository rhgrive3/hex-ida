#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_TSCONFIG_REL = "tsconfig.check.json";
const DEFAULT_BASELINE_REL = "tools/validation/typecheck-baseline.json";
const DEFAULT_TARGET_DIR = "js";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const TSC_DIAG_STANDARD_RE = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s*(.*)$/;
const TSC_DIAG_PRETTY_RE = /^(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s*(.*)$/;
const TSC_GLOBAL_ERROR_RE = /^error\s+(TS\d+):\s*(.*)$/;

function cmpCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeRepoPath(rawPath, repoRoot) {
  const cleaned = String(rawPath || "").trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  if (path.isAbsolute(rawPath)) {
    const rel = path.relative(repoRoot, path.resolve(rawPath)).replace(/\\/g, "/");
    return rel.replace(/^\.\//, "");
  }
  return cleaned.replace(/^\.\//, "");
}

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0DOUBLE_STAR\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\0DOUBLE_STAR\0/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function compileExcludeMatchers(excludePatterns = []) {
  const matchers = [];
  for (const raw of excludePatterns) {
    if (typeof raw !== "string") continue;
    const norm = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!norm) continue;
    if (norm.includes("*") || norm.includes("?")) {
      const re = globToRegExp(norm);
      matchers.push((p) => re.test(p));
    } else {
      const prefix = `${norm}/`;
      matchers.push((p) => p === norm || p.startsWith(prefix));
    }
  }
  return matchers;
}

export function loadTsconfigExcludes(tsconfigPath) {
  if (!fs.existsSync(tsconfigPath)) return [];
  const raw = fs.readFileSync(tsconfigPath, "utf8");
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed.exclude) ? parsed.exclude : [];
}

export function isExcludedPath(normPath, excludeMatchers) {
  return excludeMatchers.some((fn) => fn(normPath));
}

export function collectTargetFiles(repoRoot, excludeMatchers, targetDir = DEFAULT_TARGET_DIR) {
  const absTarget = path.resolve(repoRoot, targetDir);
  const results = [];

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const norm = normalizeRepoPath(full, repoRoot);
      if (isExcludedPath(norm, excludeMatchers)) continue;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        results.push(norm);
      }
    }
  }

  walk(absTarget);
  return results.sort(cmpCodePoint);
}

/**
 * Inspect the leading comment header of a JS file for `// @ts-check` (and reject `// @ts-nocheck`).
 * Follows TypeScript's directive placement semantics: directives appear before executable code,
 * allowing BOM, shebang, blank lines, line comments, and block comments.
 */
export function inspectTsCheckDirective(sourceText) {
  let text = String(sourceText || "");
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.startsWith("#!")) {
    const nl = text.indexOf("\n");
    text = nl === -1 ? "" : text.slice(nl + 1);
  }

  let hasTsCheck = false;
  let hasTsNoCheck = false;
  let i = 0;
  const len = text.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && /\s/.test(text[i])) i += 1;
    if (i >= len) break;

    // Single-line comment
    if (text[i] === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      const end = nl === -1 ? len : nl;
      const commentBody = text.slice(i + 2, end).trim();
      if (/^@ts-check(?:\s|$)/.test(commentBody)) {
        hasTsCheck = true;
      } else if (/^@ts-nocheck(?:\s|$)/.test(commentBody)) {
        hasTsNoCheck = true;
      }
      i = end + 1;
      continue;
    }

    // Block comment
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) break;
      i = close + 2;
      continue;
    }

    // Reached first non-comment token
    break;
  }

  return { hasTsCheck, hasTsNoCheck };
}

// I-05: this source-policy ratchet has zero allowance for directive-shaped
// comment text, independent of whether tsc emits a diagnostic on that line.
// A literal that needs to show the comment syntax can concatenate the marker.
// Match the compiler's accepted //, /// and final block-comment line forms.
const TS_SUPPRESSION_DIRECTIVE_RE = /(?:\/{2,3}|\/\*+|^[^\S\r\n\u2028\u2029]*[/*]*)[^\S\r\n\u2028\u2029]*@ts-(ignore|expect-error)/gm;
export function collectTsSuppressionDirectives(sourceText) {
  return [...sourceText.matchAll(TS_SUPPRESSION_DIRECTIVE_RE)].map((match) => `@ts-${match[1]}`);
}

export function parseTscOutput(rawText, repoRoot, excludeMatchers = []) {
  const counts = new Map();
  const globalErrors = [];
  const excludedCounts = new Map();

  const lines = String(rawText || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(ANSI_RE, "");
    const trimmed = line.trim();
    if (!trimmed) continue;

    let match = TSC_DIAG_STANDARD_RE.exec(line);
    if (!match) match = TSC_DIAG_PRETTY_RE.exec(line);
    if (match) {
      const normPath = normalizeRepoPath(match[1], repoRoot);
      if (isExcludedPath(normPath, excludeMatchers)) {
        excludedCounts.set(normPath, (excludedCounts.get(normPath) || 0) + 1);
      } else {
        counts.set(normPath, (counts.get(normPath) || 0) + 1);
      }
      continue;
    }

    const globalMatch = TSC_GLOBAL_ERROR_RE.exec(trimmed);
    if (globalMatch) {
      globalErrors.push(trimmed);
    }
  }

  return { counts, globalErrors, excludedCounts };
}

export function detectTypeScriptVersion(repoRoot) {
  const pkgPath = path.resolve(repoRoot, "node_modules/typescript/package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

export function buildBaseline({
  repoRoot,
  tsconfigRel,
  targetFiles,
  errorCounts,
  typescriptVersion,
}) {
  const files = {};
  let totalErrors = 0;
  let filesWithErrors = 0;

  const sortedFiles = [...targetFiles].sort(cmpCodePoint);
  for (const file of sortedFiles) {
    const count = errorCounts.get(file) || 0;
    files[file] = count;
    totalErrors += count;
    if (count > 0) filesWithErrors += 1;
  }

  const baseline = {
    version: 1,
    tsconfig: tsconfigRel,
    ...(typescriptVersion ? { typescriptVersion } : {}),
    totalFiles: sortedFiles.length,
    filesWithErrors,
    totalErrors,
    files,
  };
  return baseline;
}

export function serializeBaseline(baseline) {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

export function evaluateTypecheckRatchet({
  repoRoot,
  targetFiles,
  baseline,
  errorCounts,
  globalErrors: diagnostics = [],
}) {
  const globalErrors = [...diagnostics];
  // REG-TSC-COUNTS (tests/validation/issue-10194-audit-gates.test.mjs):
  // a lost js/ tree must not turn every outstanding diagnostic into an improvement.
  if (!targetFiles.length) globalErrors.push("No JavaScript files to typecheck");
  const baselineFiles = baseline && typeof baseline.files === "object" && baseline.files !== null
    ? baseline.files
    : {};
  const targetSet = new Set(targetFiles);

  const regressions = [];
  const improvements = [];
  const newFileViolations = [];
  const compliantNewFiles = [];
  const unexpectedErrors = [];
  const removedBaselineFiles = [];

  let currentTotalErrors = 0;
  let baselineTotalErrors = 0;
  let totalImprovedErrors = 0;

  for (const file of Object.keys(baselineFiles).sort(cmpCodePoint)) {
    const expected = baselineFiles[file];
    // REG-TSC-COUNTS: 1 > "oops" is false. Reject non-counts before comparing.
    if (!Number.isSafeInteger(expected) || expected < 0) {
      globalErrors.push(`Invalid typecheck allowance for ${file}`);
      continue;
    }
    baselineTotalErrors += expected;
    if (!targetSet.has(file)) {
      removedBaselineFiles.push({ file, baseline: expected });
      if (expected > 0) totalImprovedErrors += expected;
    }
  }

  for (const file of [...targetFiles].sort(cmpCodePoint)) {
    const actual = errorCounts.get(file) || 0;
    currentTotalErrors += actual;
    const absPath = path.resolve(repoRoot, file);
    const sourceText = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8") : "";
    const { hasTsCheck, hasTsNoCheck } = inspectTsCheckDirective(sourceText);
    const suppressions = collectTsSuppressionDirectives(sourceText);
    if (suppressions.length) {
      globalErrors.push(`${file}: ${suppressions.length} non-admitted TypeScript suppression(s): ${suppressions.join(', ')}`);
    }

    if (Object.prototype.hasOwnProperty.call(baselineFiles, file)) {
      if (hasTsNoCheck) globalErrors.push(`${file}: contains '// @ts-nocheck'`);
      const expected = baselineFiles[file];
      if (actual > expected) {
        regressions.push({
          file,
          baseline: expected,
          actual,
          delta: actual - expected,
        });
      } else if (actual < expected) {
        const delta = expected - actual;
        improvements.push({
          file,
          baseline: expected,
          actual,
          delta,
        });
        totalImprovedErrors += delta;
      }
    } else {
      const reasons = [];
      if (!hasTsCheck) reasons.push("missing '// @ts-check'");
      if (hasTsNoCheck) reasons.push("contains '// @ts-nocheck'");
      if (actual > 0) reasons.push(`${actual} TS error(s)`);

      if (reasons.length > 0) {
        newFileViolations.push({
          file,
          hasTsCheck,
          hasTsNoCheck,
          actual,
          reasons,
        });
      } else {
        compliantNewFiles.push(file);
      }
    }
  }

  for (const [file, count] of [...errorCounts.entries()].sort((a, b) => cmpCodePoint(a[0], b[0]))) {
    if (!targetSet.has(file) && count > 0) {
      unexpectedErrors.push({ file, actual: count });
      currentTotalErrors += count;
    }
  }

  const ok =
    globalErrors.length === 0 &&
    regressions.length === 0 &&
    newFileViolations.length === 0 &&
    unexpectedErrors.length === 0;

  return {
    ok,
    targetFileCount: targetFiles.length,
    baselineTotalErrors,
    currentTotalErrors,
    netErrorDelta: currentTotalErrors - baselineTotalErrors,
    totalImprovedErrors,
    regressions,
    improvements,
    newFileViolations,
    compliantNewFiles,
    removedBaselineFiles,
    unexpectedErrors,
    globalErrors,
  };
}

export function runTsc(repoRoot, tsconfigPath) {
  // REG-TSC-PIN (tests/validation/issue-10194-audit-gates.test.mjs): a stale
  // 7.0.2 install can exit 0 under a 7.1.2 pin. Run that exact local package,
  // independent of PATH, npx caches and the historical baseline's producer.
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const expected = pkg.devDependencies?.typescript;
  const installed = detectTypeScriptVersion(repoRoot);
  if (!installed || installed !== expected) {
    throw new Error(`Expected TypeScript ${expected}, found ${installed ?? "no local install"}. Run npm ci.`);
  }
  const localBin = path.resolve(repoRoot, "node_modules/typescript/bin/tsc");
  const args = ["-p", tsconfigPath, "--noEmit", "--pretty", "false"];
  const spawnOpts = {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  };

  // REG-TSC-NATIVE (tests/validation/issue-10194-audit-gates.test.mjs):
  // a 7.1.2 wrapper can resolve a 7.0.2 platform binary. Require the same
  // launcher to confirm the exact compiler version before accepting diagnostics.
  const invoke = argv => spawnSync(process.execPath, [localBin, ...argv], spawnOpts);
  const probe = invoke(["--version"]);
  if (probe.error || probe.status !== 0 || probe.stdout.trim() !== `Version ${expected}`) {
    const detail = probe.error?.message || probe.stderr?.trim() || probe.stdout?.trim() || probe.signal;
    throw new Error(`Expected compiler version ${expected}, got ${detail} (exit ${probe.status}). Run npm ci.`);
  }
  const res = invoke(args);

  if (res.error) {
    throw new Error(`Failed to execute tsc: ${res.error.message}`);
  }

  return {
    status: res.status,
    signal: res.signal || null,
    output: `${res.stdout || ""}${res.stderr ? `\n${res.stderr}` : ""}`,
  };
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(chunks.join("")));
    process.stdin.on("error", reject);
  });
}

function parseCliArgs(argv) {
  const opts = {
    run: false,
    updateBaseline: false,
    json: false,
    help: false,
    repoRoot: DEFAULT_REPO_ROOT,
    tsconfig: null,
    baseline: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--run") {
      opts.run = true;
    } else if (arg === "--update-baseline") {
      opts.updateBaseline = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--root" && i + 1 < argv.length) {
      opts.repoRoot = path.resolve(argv[++i]);
    } else if (arg === "--config" && i + 1 < argv.length) {
      opts.tsconfig = argv[++i];
    } else if (arg === "--baseline" && i + 1 < argv.length) {
      opts.baseline = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  opts.tsconfigPath = opts.tsconfig
    ? path.resolve(opts.repoRoot, opts.tsconfig)
    : path.resolve(opts.repoRoot, DEFAULT_TSCONFIG_REL);
  opts.tsconfigRel = normalizeRepoPath(opts.tsconfigPath, opts.repoRoot);
  opts.baselinePath = opts.baseline
    ? path.resolve(opts.repoRoot, opts.baseline)
    : path.resolve(opts.repoRoot, DEFAULT_BASELINE_REL);

  return opts;
}

function printUsage() {
  console.log(`Usage:
  npx tsc -p tsconfig.check.json --noEmit | node tools/validation/typecheck-ratchet.mjs [options]
  node tools/validation/typecheck-ratchet.mjs --run [options]

Options:
  --run                Invoke tsc directly instead of reading from stdin
  --update-baseline    Generate/update typecheck-baseline.json deterministically
  --baseline <path>    Path to baseline JSON (default: ${DEFAULT_BASELINE_REL})
  --config <path>      Path to tsconfig JSON (default: ${DEFAULT_TSCONFIG_REL})
  --root <path>        Repository root directory
  --json               Print machine-readable JSON summary
  -h, --help           Show this help message`);
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[typecheck-ratchet] ${err.message}`);
    printUsage();
    process.exit(1);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  let tscOutput;
  let tscStatus = null;
  let tscSignal = null;
  if (opts.run) {
    try {
      const res = runTsc(opts.repoRoot, opts.tsconfigPath);
      tscOutput = res.output;
      tscStatus = res.status;
      tscSignal = res.signal;
    } catch (err) {
      console.error(`[typecheck-ratchet] FAIL: ${err.message}`);
      process.exit(1);
    }
  } else {
    if (process.stdin.isTTY) {
      console.error(
        "[typecheck-ratchet] FAIL: No stdin detected. Pipe `npx tsc -p tsconfig.check.json --noEmit` into this script or pass `--run`."
      );
      process.exit(1);
    }
    tscOutput = await readStdin();
  }

  const excludePatterns = loadTsconfigExcludes(opts.tsconfigPath);
  const excludeMatchers = compileExcludeMatchers(excludePatterns);
  const targetFiles = collectTargetFiles(opts.repoRoot, excludeMatchers, DEFAULT_TARGET_DIR);
  const { counts, globalErrors, excludedCounts } = parseTscOutput(tscOutput, opts.repoRoot, excludeMatchers);
  // TEST-R9-001: stdin has no exit status to distinguish a clean tsc from a broken pipe.
  if (!opts.run && !counts.size && !excludedCounts.size && !globalErrors.length) {
    console.error("[typecheck-ratchet] FAIL: no TypeScript diagnostics on stdin. Use --run to verify a clean build.");
    process.exit(1);
  }
  if (opts.run && (tscSignal || (tscStatus !== 0 && counts.size === 0 && globalErrors.length === 0))) {
    console.error(
      `[typecheck-ratchet] FAIL: tsc exited abnormally (status=${tscStatus}, signal=${tscSignal || "none"}) without TypeScript diagnostics.`
    );
    if (tscOutput.trim()) console.error(tscOutput.trim().slice(0, 1000));
    process.exit(1);
  }

  if (opts.updateBaseline) {
    if (globalErrors.length > 0) {
      console.error("[typecheck-ratchet] FAIL: Cannot update baseline with global TS errors:");
      for (const e of globalErrors) console.error(`  ${e}`);
      process.exit(1);
    }
    const baseline = buildBaseline({
      repoRoot: opts.repoRoot,
      tsconfigRel: opts.tsconfigRel,
      targetFiles,
      errorCounts: counts,
      typescriptVersion: detectTypeScriptVersion(opts.repoRoot),
    });
    // TEST-R9-002: a fresh baseline must still reject suppressed and out-of-scope errors.
    const checked = evaluateTypecheckRatchet({repoRoot:opts.repoRoot, targetFiles, baseline, errorCounts:counts});
    if (!checked.ok) {
      console.error("[typecheck-ratchet] FAIL: refusing invalid baseline", checked.globalErrors, checked.unexpectedErrors);
      process.exit(1);
    }
    fs.mkdirSync(path.dirname(opts.baselinePath), { recursive: true });
    fs.writeFileSync(opts.baselinePath, serializeBaseline(baseline), "utf8");
    console.log(
      `[typecheck-ratchet] Updated baseline: ${normalizeRepoPath(opts.baselinePath, opts.repoRoot)} (${baseline.totalFiles} files, ${baseline.filesWithErrors} with errors, ${baseline.totalErrors} total errors${baseline.typescriptVersion ? `, TypeScript ${baseline.typescriptVersion}` : ""})`
    );
    process.exit(0);
  }

  if (!fs.existsSync(opts.baselinePath)) {
    console.error(
      `[typecheck-ratchet] FAIL: Baseline file not found at ${opts.baselinePath}. Run with --update-baseline to create it.`
    );
    process.exit(1);
  }

  const baseline = JSON.parse(fs.readFileSync(opts.baselinePath, "utf8"));
  const result = evaluateTypecheckRatchet({
    repoRoot: opts.repoRoot,
    targetFiles,
    baseline,
    errorCounts: counts,
    globalErrors,
  });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }

  if (!result.ok) {
    console.error("[typecheck-ratchet] FAIL");
    if (result.globalErrors.length > 0) {
      console.error(`  Global TypeScript errors (${result.globalErrors.length}):`);
      for (const err of result.globalErrors) {
        console.error(`    - ${err}`);
      }
    }
    if (result.regressions.length > 0) {
      console.error(`  Error count regressions (${result.regressions.length} file(s)):`);
      for (const r of result.regressions) {
        console.error(`    - ${r.file}: ${r.baseline} -> ${r.actual} (+${r.delta})`);
      }
    }
    if (result.newFileViolations.length > 0) {
      console.error(`  New file violations (${result.newFileViolations.length} file(s)):`);
      for (const v of result.newFileViolations) {
        console.error(`    - ${v.file}: ${v.reasons.join(", ")}`);
      }
    }
    if (result.unexpectedErrors.length > 0) {
      console.error(`  Unexpected errors outside tracked js/ files (${result.unexpectedErrors.length} file(s)):`);
      for (const u of result.unexpectedErrors) {
        console.error(`    - ${u.file}: ${u.actual} error(s)`);
      }
    }
    process.exit(1);
  }

  const parts = [
    `${result.targetFileCount} files`,
    `${result.currentTotalErrors}/${result.baselineTotalErrors} errors`,
  ];
  if (result.totalImprovedErrors > 0) {
    parts.push(
      `improved by -${result.totalImprovedErrors} error(s) across ${result.improvements.length + result.removedBaselineFiles.filter((f) => f.baseline > 0).length} file(s)`
    );
  }
  if (result.compliantNewFiles.length > 0) {
    parts.push(`${result.compliantNewFiles.length} compliant new @ts-check file(s)`);
  }
  console.log(`[typecheck-ratchet] PASS (${parts.join(", ")})`);
  if (result.totalImprovedErrors > 0) {
    console.log(
      `[typecheck-ratchet] Tip: Run with --run --update-baseline to tighten tools/validation/typecheck-baseline.json (-${result.totalImprovedErrors} errors).`
    );
  }
  process.exit(0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`[typecheck-ratchet] FAIL: ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
}
