#!/usr/bin/env node
/**
 * Decompiler Freeze Ratchet for `js/decompiler/` (Roadmap D-5).
 *
 * Counts lines per file under `js/decompiler/` (`.js` / `.mjs` / `.cjs`,
 * excluding generated files such as `*.generated.js` / `*.min.js`) and fails
 * with exit code 1 if the total grows, ANY existing file grows, or a new file
 * appears — unless the file (or `total`) is covered by an explicit exception
 * entry in the baseline that records a `reason` and an `owner` (the WO-1 lead
 * writes the reason in the ledger).
 *
 * Decreases are permitted and print a notice to update the baseline.
 * Use `--update` to regenerate `tools/validation/decompiler-freeze-baseline.json`.
 * `--update` only lowers or removes numbers. Raising a number requires
 * `--allow-growth --reason "<text>" --owner "<name>"`, which records the
 * raise in the baseline's `exceptions` list.
 *
 * With `--base <ref>` (CI), the committed baseline is also compared with the
 * baseline at `<ref>`: any raised or new number must be covered by an
 * exception entry, so hand-editing the baseline cannot bypass the ratchet.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_TARGET_DIR = "js/decompiler";
const DEFAULT_BASELINE_REL = "tools/validation/decompiler-freeze-baseline.json";
const JS_EXT_RE = /\.(js|mjs|cjs)$/;
const TOTAL_TARGET = "total";
const TAG = "[decompiler-freeze]";

const DEFAULT_EXCLUDED_PREFIXES = ["js/vendor/"];
const DEFAULT_EXCLUDED_FILES = new Set([
  "js/core/hex-engine-wasm.js",
  "js/userscript/deployment-identity.generated.js",
]);
const DEFAULT_EXCLUDED_SUFFIXES = [".generated.js", ".min.js"];

function cmpCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeRepoPath(rawPath, repoRoot) {
  const rel = path.relative(repoRoot, path.resolve(rawPath)).replace(/\\/g, "/");
  return rel.replace(/^\.\//, "");
}

function isExcludedRelPath(relPath) {
  for (const prefix of DEFAULT_EXCLUDED_PREFIXES) {
    if (relPath.startsWith(prefix)) return true;
  }
  if (DEFAULT_EXCLUDED_FILES.has(relPath)) return true;
  for (const suffix of DEFAULT_EXCLUDED_SUFFIXES) {
    if (relPath.endsWith(suffix)) return true;
  }
  return false;
}

function collectJsFiles(repoRoot, targetDir = DEFAULT_TARGET_DIR) {
  const absTarget = path.resolve(repoRoot, targetDir);
  const files = [];

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const relDir = `${normalizeRepoPath(full, repoRoot)}/`;
        if (DEFAULT_EXCLUDED_PREFIXES.some((p) => relDir.startsWith(p))) continue;
        walk(full);
      } else if (entry.isFile() && JS_EXT_RE.test(entry.name)) {
        const rel = normalizeRepoPath(full, repoRoot);
        if (!isExcludedRelPath(rel)) {
          files.push(full);
        }
      }
    }
  }

  walk(absTarget);
  return files.sort((a, b) =>
    cmpCodePoint(normalizeRepoPath(a, repoRoot), normalizeRepoPath(b, repoRoot)),
  );
}

/** Line count; same rule as G-JSDECOMP (a trailing newline does not add a line). */
export function countLines(source) {
  if (source.length === 0) return 0;
  return source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}

export function scanDecompilerLines(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const targetDir = options.targetDir || DEFAULT_TARGET_DIR;
  const perFile = {};
  let totalLines = 0;
  for (const absPath of collectJsFiles(repoRoot, targetDir)) {
    const lines = countLines(fs.readFileSync(absPath, "utf8"));
    perFile[normalizeRepoPath(absPath, repoRoot)] = lines;
    totalLines += lines;
  }
  return { targetDir, totalFiles: Object.keys(perFile).length, totalLines, files: perFile };
}

function sortExceptions(exceptions) {
  return [...exceptions].sort((a, b) => cmpCodePoint(a.target, b.target));
}

function normalizeException(entry) {
  return {
    target: entry.target,
    maxLines: entry.maxLines,
    previousLines: entry.previousLines ?? null,
    reason: entry.reason,
    owner: entry.owner,
  };
}

export function buildBaselineObject(scanResult, exceptions = []) {
  const sortedFiles = {};
  for (const relPath of Object.keys(scanResult.files).sort(cmpCodePoint)) {
    sortedFiles[relPath] = scanResult.files[relPath];
  }
  return {
    version: 1,
    targetDir: scanResult.targetDir,
    totalLines: scanResult.totalLines,
    totalFiles: scanResult.totalFiles,
    files: sortedFiles,
    exceptions: sortExceptions(exceptions.map(normalizeException)),
  };
}

/** Returns a list of problems with the exception entries (empty when valid). */
export function validateExceptionEntries(exceptions) {
  const problems = [];
  if (!Array.isArray(exceptions)) return ["`exceptions` must be an array"];
  const seen = new Set();
  exceptions.forEach((entry, idx) => {
    const where = `exceptions[${idx}]`;
    if (!entry || typeof entry !== "object") {
      problems.push(`${where} must be an object`);
      return;
    }
    if (typeof entry.target !== "string" || entry.target.trim() === "") {
      problems.push(`${where}.target must be a file path or "${TOTAL_TARGET}"`);
    } else if (seen.has(entry.target)) {
      problems.push(`${where}.target duplicates "${entry.target}"`);
    } else {
      seen.add(entry.target);
    }
    if (!Number.isSafeInteger(entry.maxLines) || entry.maxLines < 0) {
      problems.push(`${where}.maxLines must be a non-negative integer`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      problems.push(`${where}.reason must be a non-empty string`);
    }
    if (typeof entry.owner !== "string" || entry.owner.trim() === "") {
      problems.push(`${where}.owner must be a non-empty string`);
    }
  });
  return problems;
}

function validateBaseline(baseline) {
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) return ["expected a baseline object"];
  const problems = validateExceptionEntries(baseline.exceptions ?? []);
  const validCount = (count) => Number.isSafeInteger(count) && count >= 0;
  if (!validCount(baseline.totalLines)) problems.push("totalLines must be a non-negative safe integer");
  if (!baseline.files || typeof baseline.files !== "object" || Array.isArray(baseline.files)) {
    problems.push("files must be an object");
  } else {
    const counts = Object.entries(baseline.files);
    for (const [file, count] of counts) {
      if (!validCount(count)) problems.push(`files[${JSON.stringify(file)}] must be a non-negative safe integer`);
    }
    if (counts.every(([, count]) => validCount(count)) && validCount(baseline.totalLines)) {
      const sum = counts.reduce((total, [, count]) => total + count, 0);
      if (!Number.isSafeInteger(sum) || sum !== baseline.totalLines) {
        problems.push("totalLines must equal the sum of per-file line counts");
      }
    }
  }
  return problems;
}

function exceptionMap(baseline) {
  const map = new Map();
  for (const entry of baseline.exceptions || []) map.set(entry.target, entry);
  return map;
}

function readBaseline(baselinePath) {
  return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
}

/**
 * Compare a scan against a baseline. Each target's ceiling is the larger of
 * its baseline number and its exception `maxLines`; a file absent from the
 * baseline has no ceiling unless an exception covers it.
 */
export function compareScanToBaseline(scan, baseline) {
  const baseFiles = baseline.files || {};
  const exceptions = exceptionMap(baseline);
  const violations = [];
  const improvements = [];
  const exceptionsUsed = [];

  const allPaths = new Set([...Object.keys(baseFiles), ...Object.keys(scan.files)]);
  for (const relPath of [...allPaths].sort(cmpCodePoint)) {
    const hasBase = Object.prototype.hasOwnProperty.call(baseFiles, relPath);
    const baseCount = hasBase ? baseFiles[relPath] : null;
    const hasCur = Object.prototype.hasOwnProperty.call(scan.files, relPath);
    const curCount = hasCur ? scan.files[relPath] : 0;
    const exc = exceptions.get(relPath);

    if (!hasCur) {
      improvements.push({ file: relPath, baselineLines: baseCount, currentLines: 0, delta: -baseCount, removed: true });
      continue;
    }
    if (!hasBase) {
      if (exc && curCount <= exc.maxLines) {
        exceptionsUsed.push({ target: relPath, currentLines: curCount, maxLines: exc.maxLines, owner: exc.owner });
      } else {
        violations.push({ file: relPath, kind: "new-file", baselineLines: null, currentLines: curCount, delta: curCount });
      }
      continue;
    }
    if (curCount > baseCount) {
      if (exc && curCount <= exc.maxLines) {
        exceptionsUsed.push({ target: relPath, currentLines: curCount, maxLines: exc.maxLines, owner: exc.owner });
      } else {
        violations.push({ file: relPath, kind: "grew", baselineLines: baseCount, currentLines: curCount, delta: curCount - baseCount });
      }
    } else if (curCount < baseCount) {
      improvements.push({ file: relPath, baselineLines: baseCount, currentLines: curCount, delta: curCount - baseCount, removed: false });
    }
  }

  const baseTotal = baseline.totalLines ?? 0;
  const totalDelta = scan.totalLines - baseTotal;
  let totalViolation = null;
  if (totalDelta > 0) {
    const exc = exceptions.get(TOTAL_TARGET);
    if (exc && scan.totalLines <= exc.maxLines) {
      exceptionsUsed.push({ target: TOTAL_TARGET, currentLines: scan.totalLines, maxLines: exc.maxLines, owner: exc.owner });
    } else {
      totalViolation = { baselineLines: baseTotal, currentLines: scan.totalLines, delta: totalDelta };
    }
  }

  return { violations, totalViolation, improvements, exceptionsUsed, totalDelta };
}

export function validateDecompilerFreeze(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const targetDir = options.targetDir || DEFAULT_TARGET_DIR;
  const baselinePath = path.resolve(repoRoot, options.baselinePath || DEFAULT_BASELINE_REL);

  const scan = scanDecompilerLines({ repoRoot, targetDir });
  const empty = { violations: [], totalViolation: null, improvements: [], exceptionsUsed: [], totalDelta: 0 };

  if (!fs.existsSync(baselinePath)) {
    return { ok: false, error: `Baseline file not found: ${baselinePath}`, scan, baseline: null, ...empty };
  }

  const baseline = readBaseline(baselinePath);
  const problems = validateBaseline(baseline);
  if (problems.length > 0) {
    return { ok: false, error: `Invalid baseline: ${problems.join("; ")}`, scan, baseline, ...empty };
  }

  const cmp = compareScanToBaseline(scan, baseline);
  const ok = cmp.violations.length === 0 && cmp.totalViolation === null;
  return { ok, error: null, scan, baseline, ...cmp };
}

/**
 * Compare the committed baseline with the baseline at a base revision: every
 * number that was raised (or added) must be covered by an exception entry
 * whose `maxLines` is at least the new number.
 */
export function checkBaselineNotRaised(currentBaseline, baseBaseline) {
  const exceptions = exceptionMap(currentBaseline);
  const raised = [];
  const covered = (target, value) => {
    const exc = exceptions.get(target);
    return Boolean(exc && value <= exc.maxLines);
  };

  const baseFiles = baseBaseline.files || {};
  const curFiles = currentBaseline.files || {};
  for (const relPath of Object.keys(curFiles).sort(cmpCodePoint)) {
    const hasBase = Object.prototype.hasOwnProperty.call(baseFiles, relPath);
    const value = curFiles[relPath];
    if ((!hasBase || value > baseFiles[relPath]) && !covered(relPath, value)) {
      raised.push({ target: relPath, baseLines: hasBase ? baseFiles[relPath] : null, baselineLines: value });
    }
  }
  const baseTotal = baseBaseline.totalLines ?? 0;
  const curTotal = currentBaseline.totalLines ?? 0;
  if (curTotal > baseTotal && !covered(TOTAL_TARGET, curTotal)) {
    raised.push({ target: TOTAL_TARGET, baseLines: baseTotal, baselineLines: curTotal });
  }
  return { ok: raised.length === 0, raised };
}

function resolveGitRef(baseRef) {
  return baseRef.startsWith("origin/") || /^[0-9a-f]{40}$/.test(baseRef) ? baseRef : `origin/${baseRef}`;
}

/**
 * Read the baseline at `<ref>`. Fails closed when the ref cannot be resolved;
 * returns `{ ok: true, baseline: null }` when the baseline did not exist at `<ref>`.
 */
export function readBaselineFromGitRef(repoRoot, baseRef, baselineRel = DEFAULT_BASELINE_REL) {
  const ref = resolveGitRef(baseRef);
  const verify = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (verify.error || verify.status !== 0) {
    return { ok: false, error: `Cannot resolve base revision "${ref}"` };
  }
  const revision = verify.stdout.trim();
  const read = spawnSync("git", ["ls-tree", "--full-tree", revision, "--", baselineRel], {
    cwd: repoRoot, encoding: "utf8",
  });
  if (read.error || read.status !== 0) {
    return { ok: false, error: `Cannot inspect ${ref}:${baselineRel}` };
  }
  if (!read.stdout.trim()) return { ok: true, ref, baseline: null };
  const show = spawnSync("git", ["cat-file", "blob", `${revision}:${baselineRel}`], {
    cwd: repoRoot, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  if (show.error || show.status !== 0) {
    return { ok: false, error: `Cannot read ${ref}:${baselineRel}` };
  }
  try {
    const baseline = JSON.parse(show.stdout);
    const problems = validateBaseline(baseline);
    if (problems.length) return { ok: false, error: `Invalid baseline in ${ref}:${baselineRel}: ${problems.join("; ")}` };
    return { ok: true, ref, baseline };
  } catch (err) {
    return { ok: false, error: `Malformed JSON in ${ref}:${baselineRel}: ${err.message}` };
  }
}

/**
 * Build the next baseline for `--update`. Without `allowGrowth`, refuses any
 * raise that no exception covers. With `allowGrowth`, records each raise as
 * an exception with `reason` and `owner`. Existing exceptions are capped at
 * the current number and removed when their file is gone.
 */
export function planBaselineUpdate(scan, previousBaseline, options = {}) {
  const { allowGrowth = false, reason = "", owner = "" } = options;
  if (!previousBaseline) {
    return { ok: true, baseline: buildBaselineObject(scan, []), raised: [], added: [] };
  }
  const cmp = compareScanToBaseline(scan, previousBaseline);
  const raised = [
    ...cmp.violations.map((v) => ({ target: v.file, previousLines: v.baselineLines, currentLines: v.currentLines })),
    ...(cmp.totalViolation
      ? [{ target: TOTAL_TARGET, previousLines: cmp.totalViolation.baselineLines, currentLines: cmp.totalViolation.currentLines }]
      : []),
  ];

  if (raised.length > 0 && !allowGrowth) {
    return { ok: false, error: "refusing to raise baseline numbers without --allow-growth", raised, added: [] };
  }
  if (raised.length > 0 && (reason.trim() === "" || owner.trim() === "")) {
    return { ok: false, error: "--allow-growth requires a non-empty --reason and --owner", raised, added: [] };
  }

  const kept = [];
  for (const entry of previousBaseline.exceptions || []) {
    const current = entry.target === TOTAL_TARGET ? scan.totalLines : scan.files[entry.target];
    if (current === undefined) continue;
    kept.push({ ...entry, maxLines: Math.min(entry.maxLines, current) });
  }
  const byTarget = new Map(kept.map((e) => [e.target, e]));
  const added = [];
  for (const r of raised) {
    const entry = {
      target: r.target,
      maxLines: r.currentLines,
      previousLines: r.previousLines,
      reason: reason.trim(),
      owner: owner.trim(),
    };
    byTarget.set(r.target, entry);
    added.push(entry);
  }
  return { ok: true, baseline: buildBaselineObject(scan, [...byTarget.values()]), raised, added };
}

function parseCliArgs(argv) {
  const args = {
    updateBaseline: false,
    allowGrowth: false,
    reason: "",
    owner: "",
    jsonOut: false,
    repoRoot: DEFAULT_REPO_ROOT,
    targetDir: DEFAULT_TARGET_DIR,
    baselinePath: DEFAULT_BASELINE_REL,
    baseRef: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = () => (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : "");
    if (arg === "--update" || arg === "--update-baseline") {
      args.updateBaseline = true;
    } else if (arg === "--allow-growth") {
      args.allowGrowth = true;
    } else if (arg === "--reason") {
      args.reason = nextValue();
    } else if (arg === "--owner") {
      args.owner = nextValue();
    } else if (arg === "--json") {
      args.jsonOut = true;
    } else if (arg === "--root" && argv[i + 1]) {
      args.repoRoot = path.resolve(argv[++i]);
    } else if (arg === "--target" && argv[i + 1]) {
      args.targetDir = argv[++i];
    } else if (arg === "--baseline" && argv[i + 1]) {
      args.baselinePath = argv[++i];
    } else if (arg === "--base") {
      args.baseRef = nextValue();
    }
  }
  if (args.baseRef === null) args.baseRef = process.env.GITHUB_BASE_REF || "";
  args.baseRef = args.baseRef.trim();
  // A PR gate must never silently fall back to a scan-only comparison.
  if (!args.baseRef && ["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME)) {
    throw new Error("PR decompiler-freeze requires a non-empty base revision");
  }
  return args;
}

function runUpdate(args) {
  const scan = scanDecompilerLines({ repoRoot: args.repoRoot, targetDir: args.targetDir });
  const absBaseline = path.resolve(args.repoRoot, args.baselinePath);
  const previous = fs.existsSync(absBaseline) ? readBaseline(absBaseline) : null;
  if (previous) {
    const problems = validateBaseline(previous);
    if (problems.length > 0) {
      console.error(`${TAG} FAIL: Invalid baseline: ${problems.join("; ")}`);
      process.exit(1);
    }
  }

  const plan = planBaselineUpdate(scan, previous, {
    allowGrowth: args.allowGrowth,
    reason: args.reason,
    owner: args.owner,
  });
  if (!plan.ok) {
    console.error(`${TAG} FAIL: ${plan.error}:`);
    for (const r of plan.raised) {
      console.error(`  + ${r.target}: ${r.previousLines ?? "(new)"} -> ${r.currentLines}`);
    }
    console.error(
      `${TAG} Move the code to C++ instead (D-5). A WO-1 lead exception needs: ` +
        `node tools/validation/decompiler-freeze.mjs --update --allow-growth --reason "<text>" --owner "<name>"`,
    );
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(absBaseline), { recursive: true });
  fs.writeFileSync(absBaseline, `${JSON.stringify(plan.baseline, null, 2)}\n`, "utf8");
  console.log(
    `${TAG} Updated baseline (${args.baselinePath}): ${plan.baseline.totalLines} lines across ` +
      `${plan.baseline.totalFiles} files, ${plan.baseline.exceptions.length} exception(s).`,
  );
  for (const entry of plan.added) {
    console.log(`  ! exception ${entry.target}: ${entry.previousLines ?? "(new)"} -> ${entry.maxLines} (owner: ${entry.owner})`);
  }
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.updateBaseline) {
    runUpdate(args);
    return;
  }

  const res = validateDecompilerFreeze({
    repoRoot: args.repoRoot,
    targetDir: args.targetDir,
    baselinePath: args.baselinePath,
  });

  let baseCheck = null;
  if (!res.error && args.baseRef) {
    const base = readBaselineFromGitRef(args.repoRoot, args.baseRef, args.baselinePath);
    if (!base.ok) {
      res.ok = false;
      res.error = base.error;
    } else if (base.baseline === null) {
      baseCheck = { ok: true, skipped: true, ref: base.ref, raised: [] };
    } else {
      baseCheck = { ...checkBaselineNotRaised(res.baseline, base.baseline), skipped: false, ref: base.ref };
      if (!baseCheck.ok) res.ok = false;
    }
  }

  if (args.jsonOut) {
    console.log(JSON.stringify({ ...res, baseCheck }, null, 2));
  }

  if (res.error) {
    console.error(`${TAG} FAIL: ${res.error}`);
    process.exit(1);
  }

  if (!res.ok) {
    if (res.violations.length > 0 || res.totalViolation) {
      console.error(
        `${TAG} FAIL: js/decompiler/ is frozen (D-5); line count increased ` +
          `(current=${res.scan.totalLines}, baseline=${res.baseline.totalLines}, ` +
          `delta=${res.totalDelta > 0 ? "+" : ""}${res.totalDelta}):`,
      );
      if (res.totalViolation) {
        console.error(`  + total: ${res.totalViolation.baselineLines} -> ${res.totalViolation.currentLines} (+${res.totalViolation.delta})`);
      }
      for (const v of res.violations) {
        const from = v.kind === "new-file" ? "(new file)" : v.baselineLines;
        console.error(`  + ${v.file}: ${from} -> ${v.currentLines} (+${v.delta})`);
      }
      console.error(
        `${TAG} Put new type inference / text rewriting in C++. Exceptions need a WO-1 lead reason: ` +
          `node tools/validation/decompiler-freeze.mjs --update --allow-growth --reason "<text>" --owner "<name>"`,
      );
    }
    if (baseCheck && !baseCheck.ok) {
      console.error(`${TAG} FAIL: baseline raised relative to ${baseCheck.ref} without an exception entry:`);
      for (const r of baseCheck.raised) {
        console.error(`  + ${r.target}: ${r.baseLines ?? "(absent)"} -> ${r.baselineLines}`);
      }
    }
    process.exit(1);
  }

  if (!args.jsonOut) {
    console.log(
      `${TAG} PASS: ${res.scan.totalLines} lines across ${res.scan.totalFiles} files ` +
        `(baseline: ${res.baseline.totalLines}, delta: ${res.totalDelta}).`,
    );
    for (const used of res.exceptionsUsed) {
      console.log(`  ! exception ${used.target}: ${used.currentLines} <= ${used.maxLines} (owner: ${used.owner})`);
    }
    if (baseCheck?.skipped) {
      console.log(`${TAG} Base check skipped: no baseline at ${baseCheck.ref}.`);
    }
    for (const imp of res.improvements) {
      const label = imp.removed ? "removed" : "shrank";
      console.log(`  - ${label} ${imp.file}: ${imp.baselineLines} -> ${imp.currentLines} (${imp.delta})`);
    }
    if (res.improvements.length > 0 || res.totalDelta < 0) {
      console.log(
        `${TAG} Line count decreased. ベースラインを更新してください: ` +
          `node tools/validation/decompiler-freeze.mjs --update`,
      );
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
