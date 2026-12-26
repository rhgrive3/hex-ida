#!/usr/bin/env node
/**
 * Silent Catch Ratchet for `js/` (AUD-C).
 *
 * Counts empty or comment-only `catch` blocks (`catch {}` and `catch (e) {}`)
 * per file under `js/` (excluding `js/vendor/` and generated files such as
 * `js/core/hex-engine-wasm.js`) and fails with exit code 1 if ANY file or
 * the total exceeds the committed baseline.
 *
 * Decreases are permitted and print a notice to update the baseline.
 * Use `--update` to regenerate `tools/validation/silent-catch-baseline.json`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_TARGET_DIR = "js";
const DEFAULT_BASELINE_REL = "tools/validation/silent-catch-baseline.json";
const JS_EXT_RE = /\.(js|mjs|cjs)$/;

const DEFAULT_EXCLUDED_PREFIXES = ["js/vendor/"];
const DEFAULT_EXCLUDED_FILES = new Set([
  "js/core/hex-engine-wasm.js",
  "js/userscript/deployment-identity.generated.js",
]);
const DEFAULT_EXCLUDED_SUFFIXES = [".generated.js", ".min.js"];

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "of",
  "else",
  "do",
]);

const STMT_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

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

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (
    prevToken.kind === "num" ||
    prevToken.kind === "str" ||
    prevToken.kind === "regex" ||
    prevToken.kind === "template_tail"
  ) {
    return false;
  }
  if (prevToken.kind === "ident") {
    return REGEX_PRECEDING_KEYWORDS.has(prevToken.text);
  }
  if (prevToken.kind === "punct") {
    if (prevToken.text === ")") {
      return prevToken.isStmtParenClose === true;
    }
    if (prevToken.text === "]" || prevToken.text === "++" || prevToken.text === "--") {
      return false;
    }
    return true;
  }
  return true;
}

/**
 * Tokenize JavaScript source while skipping whitespace and comments, and accurately
 * lexing string literals, template literals (including nested `${...}` expressions),
 * and regular expression literals. Preserves 1-based line numbers.
 */
export function tokenizeJs(source, lineLabels = null) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  let line = 1;

  // Each interpolation tracks its own brace depth and optional label parts.
  const templateBraceStack = [];
  // Stack of paren contexts (`"stmt"` for `if/while/for/with (...)`, `"expr"` otherwise).
  const parenStack = [];

  function pushToken(tok) {
    tokens.push(tok);
    return tok;
  }

  function lastToken() {
    return tokens.length > 0 ? tokens[tokens.length - 1] : null;
  }

  // REG-SILENT-LABEL (tests/validation/no-silent-catch.test.mjs): moving a
  // catch must not make its telemetry point at an unrelated line. Inspect
  // actual call arguments only, excluding comments, regexes and quoted code.
  function isFallbackArgument() {
    if (!lineLabels || lastToken()?.text !== "(") return false;
    const callee = tokens.at(-2)?.text === "?." ? tokens.at(-3) : tokens.at(-2);
    return callee?.text === "recordFallback";
  }

  function noteFallbackLabel(label) {
    if (/catch_L[0-9]+/.test(label)) lineLabels.push(label);
  }

  function scanTemplateQuasi(startLine, labelParts) {
    const start = i;
    while (i < n) {
      const ch = source[i];
      if (ch === "\\") {
        if (source[i + 1] === "\r" && source[i + 2] === "\n") {
          line += 1;
          i += 3;
        } else if (source[i + 1] === "\n") {
          line += 1;
          i += 2;
        } else {
          i += 2;
        }
        continue;
      }
      if (ch === "\n") {
        line += 1;
        i += 1;
        continue;
      }
      if (ch === "`") {
        if (labelParts) {
          labelParts.push(source.slice(start, i));
          // Keep interpolation boundaries so a dynamic label cannot reuse
          // a literal's allowance or join "catch_L" to unrelated digits.
          noteFallbackLabel(labelParts.join("${…}"));
        }
        i += 1;
        pushToken({ kind: "template_tail", text: "`", line: startLine });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        const exprLine = line;
        if (labelParts) labelParts.push(source.slice(start, i));
        i += 2;
        templateBraceStack.push({ depth: 1, labelParts });
        pushToken({ kind: "punct", text: "${", line: exprLine });
        return;
      }
      i += 1;
    }
    // Unterminated template literal at EOF.
    pushToken({ kind: "template_tail", text: "`", line: startLine });
  }

  // Optional shebang at start of file.
  if (source[0] === "#" && source[1] === "!") {
    i = 2;
    while (i < n && source[i] !== "\n") i += 1;
  }

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\u00a0") {
      i += 1;
      continue;
    }

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }

    // Multi-line comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      if (i < n) i += 2;
      continue;
    }

    // String literals
    if (ch === '"' || ch === "'") {
      const start = i + 1;
      const quote = ch;
      const startLine = line;
      i += 1;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          if (source[i + 1] === "\r" && source[i + 2] === "\n") {
            line += 1;
            i += 3;
          } else if (source[i + 1] === "\n") {
            line += 1;
            i += 2;
          } else {
            i += 2;
          }
          continue;
        }
        if (c === "\n") {
          line += 1;
          i += 1;
          break;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      if (isFallbackArgument()) noteFallbackLabel(source.slice(start, i - 1));
      pushToken({ kind: "str", text: quote === '"' ? '""' : "''", line: startLine });
      continue;
    }

    // Template literal start
    if (ch === "`") {
      const startLine = line;
      i += 1;
      scanTemplateQuasi(startLine, isFallbackArgument() ? [] : null);
      continue;
    }

    // Regular expression literal vs division
    if (ch === "/" && canStartRegex(lastToken())) {
      const startLine = line;
      i += 1;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === "\n" || c === "\r") {
          break;
        }
        if (c === "\\") {
          if (i + 1 < n && source[i + 1] !== "\n" && source[i + 1] !== "\r") {
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (c === "[") {
          inClass = true;
          i += 1;
          continue;
        }
        if (c === "]") {
          inClass = false;
          i += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          i += 1;
          while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
          break;
        }
        i += 1;
      }
      pushToken({ kind: "regex", text: "//", line: startLine });
      continue;
    }

    // Identifiers and keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      pushToken({ kind: "ident", text: source.slice(start, i), line: startLine });
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < n && /[A-Za-z0-9_.]/.test(source[i])) {
        if ((source[i] === "e" || source[i] === "E") && (source[i + 1] === "+" || source[i + 1] === "-")) {
          i += 2;
          continue;
        }
        i += 1;
      }
      pushToken({ kind: "num", text: source.slice(start, i), line: startLine });
      continue;
    }

    // Multi-char punctuation relevant to regex/catch disambiguation
    if (ch === "?" && next === "." && !/[0-9]/.test(source[i + 2] || "")) {
      pushToken({ kind: "punct", text: "?.", line });
      i += 2;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-") || (ch === "=" && next === ">")) {
      pushToken({ kind: "punct", text: ch + next, line });
      i += 2;
      continue;
    }

    if (ch === "(") {
      const prev = lastToken();
      const isStmt = prev && prev.kind === "ident" && STMT_PAREN_KEYWORDS.has(prev.text);
      parenStack.push(isStmt ? "stmt" : "expr");
      pushToken({ kind: "punct", text: "(", line });
      i += 1;
      continue;
    }

    if (ch === ")") {
      const ctx = parenStack.length > 0 ? parenStack.pop() : "expr";
      pushToken({ kind: "punct", text: ")", line, isStmtParenClose: ctx === "stmt" });
      i += 1;
      continue;
    }

    if (ch === "{") {
      if (templateBraceStack.length > 0) {
        templateBraceStack.at(-1).depth += 1;
      }
      pushToken({ kind: "punct", text: "{", line });
      i += 1;
      continue;
    }

    if (ch === "}") {
      pushToken({ kind: "punct", text: "}", line });
      i += 1;
      const frame = templateBraceStack.at(-1);
      if (frame && --frame.depth === 0) {
        templateBraceStack.pop();
        scanTemplateQuasi(line, frame.labelParts);
      }
      continue;
    }

    pushToken({ kind: "punct", text: ch, line });
    i += 1;
  }

  return tokens;
}

/**
 * Scan a JavaScript source string and return all silent `catch` clauses
 * (empty body or comment-only body).
 */
export function scanSourceForSilentCatches(source, lineLabels = null) {
  // Fast prefilter: both `catch` clauses and `catch_L<n>` fallback labels
  // require the literal substring `"catch"` in the source text.
  if (!source.includes("catch")) return [];
  const tokens = tokenizeJs(source, lineLabels);
  const findings = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "ident" || tok.text !== "catch") continue;

    const prev = i > 0 ? tokens[i - 1] : null;
    // A `catch` clause in JS always immediately follows the `}` of a `try` block
    // (never `.catch`, `?.catch`, or `{ catch: ... }`).
    if (!prev || prev.kind !== "punct" || prev.text !== "}") continue;

    let cursor = i + 1;
    if (cursor >= tokens.length) break;

    let binding = "optional";
    if (tokens[cursor].kind === "punct" && tokens[cursor].text === "(") {
      binding = "bound";
      let depth = 1;
      const paramStart = cursor + 1;
      cursor += 1;
      while (cursor < tokens.length && depth > 0) {
        if (tokens[cursor].kind === "punct") {
          if (tokens[cursor].text === "(") depth += 1;
          else if (tokens[cursor].text === ")") depth -= 1;
        }
        cursor += 1;
      }
      // `catch () {}` has empty parens -> method definition, not a catch clause.
      if (depth !== 0 || cursor - 1 === paramStart) continue;
    }

    if (cursor >= tokens.length) continue;
    const openBrace = tokens[cursor];
    if (openBrace.kind !== "punct" || openBrace.text !== "{") continue;

    // If the very next non-comment token is `}`, the catch body is empty or comment-only.
    const nextTok = cursor + 1 < tokens.length ? tokens[cursor + 1] : null;
    if (nextTok && nextTok.kind === "punct" && nextTok.text === "}") {
      findings.push({
        line: tok.line,
        binding,
      });
    }
  }

  return findings;
}

export function scanSilentCatches(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const targetDir = options.targetDir || DEFAULT_TARGET_DIR;
  const files = collectJsFiles(repoRoot, targetDir);

  const perFile = {};
  const legacyFallbacks = {};
  let totalSilentCatches = 0;
  let totalFilesWithSilentCatches = 0;

  for (const absPath of files) {
    const relPath = normalizeRepoPath(absPath, repoRoot);
    const src = fs.readFileSync(absPath, "utf8");
    const labels = [];
    const findings = scanSourceForSilentCatches(src, labels);
    if (labels.length) legacyFallbacks[relPath] = labels.sort(cmpCodePoint);
    if (findings.length > 0) {
      perFile[relPath] = {
        count: findings.length,
        lines: findings.map((f) => f.line),
        details: findings,
      };
      totalSilentCatches += findings.length;
      totalFilesWithSilentCatches += 1;
    }
  }

  return {
    targetDir,
    totalScannedFiles: files.length,
    totalFilesWithSilentCatches,
    totalSilentCatches,
    files: perFile,
    legacyFallbacks,
  };
}

export function buildBaselineObject(scanResult) {
  const sortedFiles = {};
  for (const relPath of Object.keys(scanResult.files).sort(cmpCodePoint)) {
    sortedFiles[relPath] = scanResult.files[relPath].count;
  }
  return {
    version: 1,
    targetDir: scanResult.targetDir,
    totalSilentCatches: scanResult.totalSilentCatches,
    totalFilesWithSilentCatches: scanResult.totalFilesWithSilentCatches,
    files: sortedFiles,
    legacyFallbacks: scanResult.legacyFallbacks,
  };
}

// No transfer of quota between files or labels. Counts also prevent copying
// an old line-based label to another catch in the same file.
export function newLineFallbacks(scan, baseline) {
  const errors = [];
  for (const [file, labels] of Object.entries(scan.legacyFallbacks || {})) {
    const allowed = [...(baseline.legacyFallbacks?.[file] || [])];
    for (const label of labels) {
      const index = allowed.indexOf(label);
      if (index < 0) errors.push(file + " uses a new line-based fallback " + label);
      else allowed.splice(index, 1);
    }
  }
  return errors;
}

export function validateSilentCatches(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const targetDir = options.targetDir || DEFAULT_TARGET_DIR;
  const baselinePath = path.resolve(repoRoot, options.baselinePath || DEFAULT_BASELINE_REL);

  const scan = scanSilentCatches({ repoRoot, targetDir });

  if (!fs.existsSync(baselinePath)) {
    return {
      ok: false,
      error: `Baseline file not found: ${baselinePath}`,
      scan,
      baseline: null,
      totalDelta: 0,
      violations: [],
      improvements: [],
    };
  }

  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const baseFiles = baseline.files || {};
  const violations = [];
  const improvements = [];

  const allPaths = new Set([...Object.keys(baseFiles), ...Object.keys(scan.files)]);
  for (const relPath of [...allPaths].sort(cmpCodePoint)) {
    const baseEntry = baseFiles[relPath];
    const baseCount = typeof baseEntry === "number" ? baseEntry : (baseEntry?.count ?? 0);
    const curEntry = scan.files[relPath];
    const curCount = curEntry ? curEntry.count : 0;

    if (curCount > baseCount) {
      violations.push({
        file: relPath,
        baselineCount: baseCount,
        currentCount: curCount,
        delta: curCount - baseCount,
        lines: curEntry ? [...curEntry.lines] : [],
      });
    } else if (curCount < baseCount) {
      improvements.push({
        file: relPath,
        baselineCount: baseCount,
        currentCount: curCount,
        delta: curCount - baseCount,
      });
    }
  }

  const totalDelta = scan.totalSilentCatches - (baseline.totalSilentCatches ?? 0);
  const labelErrors = newLineFallbacks(scan, baseline);
  const ok = violations.length === 0 && totalDelta <= 0 && !labelErrors.length;

  return {
    ok,
    error: labelErrors.join("\n") || null,
    scan,
    baseline,
    totalDelta,
    violations,
    improvements,
  };
}

function parseCliArgs(argv) {
  let updateBaseline = false;
  let jsonOut = false;
  let repoRoot = DEFAULT_REPO_ROOT;
  let targetDir = DEFAULT_TARGET_DIR;
  let baselinePath = DEFAULT_BASELINE_REL;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--update" || arg === "--update-baseline") {
      updateBaseline = true;
    } else if (arg === "--json") {
      jsonOut = true;
    } else if (arg === "--root" && argv[i + 1]) {
      repoRoot = path.resolve(argv[++i]);
    } else if (arg === "--target" && argv[i + 1]) {
      targetDir = argv[++i];
    } else if (arg === "--baseline" && argv[i + 1]) {
      baselinePath = argv[++i];
    }
  }

  return { updateBaseline, jsonOut, repoRoot, targetDir, baselinePath };
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.updateBaseline) {
    const scan = scanSilentCatches({ repoRoot: args.repoRoot, targetDir: args.targetDir });
    const baselineObj = buildBaselineObject(scan);
    const absBaseline = path.resolve(args.repoRoot, args.baselinePath);
    fs.mkdirSync(path.dirname(absBaseline), { recursive: true });
    fs.writeFileSync(absBaseline, `${JSON.stringify(baselineObj, null, 2)}\n`, "utf8");
    console.log(
      `[no-silent-catch] Updated baseline (${args.baselinePath}): ` +
        `${baselineObj.totalSilentCatches} silent catch(es) across ` +
        `${baselineObj.totalFilesWithSilentCatches} files (scanned ${scan.totalScannedFiles} files).`,
    );
    return;
  }

  const res = validateSilentCatches({
    repoRoot: args.repoRoot,
    targetDir: args.targetDir,
    baselinePath: args.baselinePath,
  });

  if (args.jsonOut) {
    console.log(JSON.stringify(res, null, 2));
  }

  if (res.error) {
    console.error(`[no-silent-catch] FAIL: ${res.error}`);
    process.exit(1);
  }

  if (!res.ok) {
    console.error(
      `[no-silent-catch] FAIL: Silent catch count increased ` +
        `(current=${res.scan.totalSilentCatches}, baseline=${res.baseline.totalSilentCatches}, ` +
        `delta=+${Math.max(0, res.totalDelta)}):`,
    );
    for (const v of res.violations) {
      const linesStr = v.lines.length > 0 ? ` [lines: ${v.lines.join(", ")}]` : "";
      console.error(`  + ${v.file}: ${v.baselineCount} -> ${v.currentCount} (+${v.delta})${linesStr}`);
    }
    process.exit(1);
  }

  if (!args.jsonOut) {
    console.log(
      `[no-silent-catch] PASS: ${res.scan.totalSilentCatches} silent catch(es) across ` +
        `${res.scan.totalFilesWithSilentCatches} files (baseline: ${res.baseline.totalSilentCatches}, ` +
        `delta: ${res.totalDelta}).`,
    );
    for (const imp of res.improvements) {
      console.log(`  - improved ${imp.file}: ${imp.baselineCount} -> ${imp.currentCount} (${imp.delta})`);
    }
    if (res.improvements.length > 0 || res.totalDelta < 0) {
      console.log(
        `[no-silent-catch] Silent catch count decreased. ベースラインを更新してください: ` +
          `node tools/validation/no-silent-catch.mjs --update`,
      );
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
