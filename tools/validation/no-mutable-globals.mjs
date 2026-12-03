#!/usr/bin/env node
/**
 * Mutable Globals Ratchet for `cpp/src` (Phase 8b §4).
 *
 * Counts mutable `g_*` global/static variable definitions per file under `cpp/src`
 * and fails with exit code 1 if ANY file or the total exceeds the committed baseline.
 * Decreases are always permitted. Use `--update-baseline` to regenerate the baseline.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_TARGET_DIR = "cpp/src";
const DEFAULT_BASELINE_REL = "tools/validation/mutable-globals-baseline.json";
const CPP_EXT_RE = /\.(cpp|cc|cxx|c|hpp|hh|hxx|h)$/;

function cmpCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeRepoPath(rawPath, repoRoot) {
  const rel = path.relative(repoRoot, path.resolve(rawPath)).replace(/\\/g, "/");
  return rel.replace(/^\.\//, "");
}

function collectCppFiles(repoRoot, targetDir = DEFAULT_TARGET_DIR) {
  const absTarget = path.resolve(repoRoot, targetDir);
  const files = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        walk(full);
      } else if (entry.isFile() && CPP_EXT_RE.test(entry.name)) {
        files.push(full);
      }
    }
  }
  walk(absTarget);
  return files.sort((a, b) => cmpCodePoint(normalizeRepoPath(a, repoRoot), normalizeRepoPath(b, repoRoot)));
}

/**
 * Tokenize C/C++ source while stripping comments, string/char literals, raw strings,
 * and preprocessor directives, preserving 1-based line numbers.
 */
function tokenizeCpp(source) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let atLineStart = true;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      atLineStart = true;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      if (i < n) i += 2;
      continue;
    }

    if (atLineStart && ch === "#") {
      while (i < n) {
        if (source[i] === "\\" && source[i + 1] === "\n") {
          line += 1;
          i += 2;
          continue;
        }
        if (source[i] === "\\" && source[i + 1] === "\r" && source[i + 2] === "\n") {
          line += 1;
          i += 3;
          continue;
        }
        if (source[i] === "\n") break;
        i += 1;
      }
      continue;
    }

    atLineStart = false;

    if (ch === "R" && next === '"') {
      i += 2;
      let delim = "";
      while (i < n && source[i] !== "(" && source[i] !== "\n") {
        delim += source[i];
        i += 1;
      }
      if (source[i] === "(") {
        i += 1;
        const endMarker = `)${delim}"`;
        while (i < n) {
          if (source.startsWith(endMarker, i)) {
            i += endMarker.length;
            break;
          }
          if (source[i] === "\n") line += 1;
          i += 1;
        }
      }
      tokens.push({ kind: "lit", text: '""', line });
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i += 1;
      while (i < n) {
        if (source[i] === "\\") {
          if (source[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (source[i] === "\n") {
          line += 1;
          i += 1;
          break;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "lit", text: quote === '"' ? '""' : "''", line: startLine });
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < n && /[A-Za-z0-9_]/.test(source[i])) i += 1;
      tokens.push({ kind: "ident", text: source.slice(start, i), line: startLine });
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < n && /[A-Za-z0-9_'.]/.test(source[i])) i += 1;
      tokens.push({ kind: "num", text: source.slice(start, i), line: startLine });
      continue;
    }

    if (ch === ":" && next === ":") {
      tokens.push({ kind: "punct", text: "::", line });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", text: ch, line });
    i += 1;
  }

  return tokens;
}

/**
 * Inspect a single declaration statement's tokens (excluding trailing `;`)
 * and extract any mutable `g_*` variable definitions.
 */
function extractMutableGlobalsFromStatement(stmtTokens, inNamespaceScope) {
  if (stmtTokens.length < 2) return [];

  const first = stmtTokens[0].text;
  if (
    first === "typedef" ||
    first === "using" ||
    first === "static_assert" ||
    first === "return" ||
    first === "namespace" ||
    first === "template" ||
    first === "friend" ||
    first === "case" ||
    first === "goto" ||
    first === "delete"
  ) {
    return [];
  }

  const topTokens = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < stmtTokens.length; i++) {
    const t = stmtTokens[i];
    if (t.kind === "punct") {
      if (t.text === "(") {
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          topTokens.push({ ...t, isOpenParen: true, idx: i });
        }
        parenDepth += 1;
        continue;
      }
      if (t.text === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        continue;
      }
      if (t.text === "[") {
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          topTokens.push({ ...t, isOpenBracket: true, idx: i });
        }
        bracketDepth += 1;
        continue;
      }
      if (t.text === "]") {
        bracketDepth = Math.max(0, bracketDepth - 1);
        continue;
      }
      if (t.text === "{") {
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          topTokens.push({ ...t, isOpenBrace: true, idx: i });
        }
        braceDepth += 1;
        continue;
      }
      if (t.text === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        continue;
      }
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (t.text === "<") {
          angleDepth += 1;
          continue;
        }
        if (t.text === ">" && angleDepth > 0) {
          angleDepth -= 1;
          continue;
        }
      }
    }
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0) {
      topTokens.push({ ...t, idx: i });
    }
  }

  // Must be at namespace/global scope, OR have `static` / `thread_local` storage duration.
  const hasStaticStorage = topTokens.some(
    (t) => t.kind === "ident" && (t.text === "static" || t.text === "thread_local"),
  );
  if (!inNamespaceScope && !hasStaticStorage) return [];

  const segments = [];
  let cur = [];
  for (const t of topTokens) {
    if (t.kind === "punct" && t.text === ",") {
      segments.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (cur.length > 0) segments.push(cur);

  const firstSeg = segments[0] || [];
  let hasConstexpr = false;
  let hasExtern = false;
  let baseHasConst = false;

  for (const t of firstSeg) {
    if (t.kind === "punct" && (t.text === "=" || t.text === "{" || t.text === "[")) break;
    if (t.kind === "ident") {
      if (t.text === "constexpr") hasConstexpr = true;
      if (t.text === "extern") hasExtern = true;
      if (t.text === "const") baseHasConst = true;
    }
  }
  if (hasConstexpr) return [];

  const found = [];

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];
    const head = [];
    let hasInitializer = false;
    for (const t of seg) {
      if (t.kind === "punct" && (t.text === "=" || t.text === "{")) {
        hasInitializer = true;
        break;
      }
      if (t.kind === "punct" && t.text === "[") {
        break;
      }
      head.push(t);
    }

    if (hasExtern && !hasInitializer) continue;

    let nameIdx = -1;
    for (let k = head.length - 1; k >= 0; k--) {
      if (head[k].kind === "ident") {
        nameIdx = k;
        break;
      }
    }
    if (nameIdx < 0) continue;

    const nameTok = head[nameIdx];
    if (!/^g_[A-Za-z0-9_]+$/.test(nameTok.text)) continue;
    if (sIdx === 0 && nameIdx === 0) continue;

    const posInSeg = seg.indexOf(nameTok);
    if (posInSeg >= 0 && posInSeg + 1 < seg.length && seg[posInSeg + 1].isOpenParen) {
      continue;
    }

    if (nameIdx > 0 && head[nameIdx - 1].kind === "punct") {
      const prevP = head[nameIdx - 1].text;
      if (prevP === "." || prevP === ">" || prevP === "::") continue;
    }

    let lastStarIdx = -1;
    for (let k = 0; k < nameIdx; k++) {
      if (head[k].kind === "punct" && head[k].text === "*") {
        lastStarIdx = k;
      }
    }

    let isImmutable = false;
    if (lastStarIdx >= 0) {
      for (let k = lastStarIdx + 1; k < nameIdx; k++) {
        if (head[k].kind === "ident" && head[k].text === "const") {
          isImmutable = true;
          break;
        }
      }
    } else {
      if (baseHasConst) {
        isImmutable = true;
      } else {
        for (let k = 0; k < nameIdx; k++) {
          if (head[k].kind === "ident" && head[k].text === "const") {
            isImmutable = true;
            break;
          }
        }
      }
    }

    if (!isImmutable) {
      found.push({ name: nameTok.text, line: nameTok.line });
    }
  }

  return found;
}

/**
 * Scan a single C++ source string for mutable `g_*` global/static definitions.
 */
export function scanSourceForMutableGlobals(source) {
  const tokens = tokenizeCpp(source);
  const findings = [];

  const scopeStack = [];
  let stmt = [];
  let parenDepth = 0;
  let bracketDepth = 0;

  const isInNamespaceScope = () => scopeStack.every((s) => s === "namespace");
  const isDirectTypeScope = () => scopeStack.length > 0 && scopeStack[scopeStack.length - 1] === "type";

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    if (t.kind === "punct" && t.text === "(") {
      parenDepth += 1;
      stmt.push(t);
      continue;
    }
    if (t.kind === "punct" && t.text === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      stmt.push(t);
      continue;
    }
    if (t.kind === "punct" && t.text === "[") {
      bracketDepth += 1;
      stmt.push(t);
      continue;
    }
    if (t.kind === "punct" && t.text === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      stmt.push(t);
      continue;
    }

    if (parenDepth > 0 || bracketDepth > 0) {
      stmt.push(t);
      continue;
    }

    if (t.kind === "punct" && t.text === ";") {
      if (!isDirectTypeScope() && stmt.length > 0) {
        const items = extractMutableGlobalsFromStatement(stmt, isInNamespaceScope());
        for (const item of items) findings.push(item);
      }
      stmt = [];
      continue;
    }

    if (t.kind === "punct" && t.text === "{") {
      const hasNamespace = stmt.some((x) => x.kind === "ident" && x.text === "namespace");
      const hasExternC =
        stmt.length >= 2 &&
        stmt[0].kind === "ident" &&
        stmt[0].text === "extern" &&
        stmt[1].kind === "lit";

      // Check for struct/class/union/enum outside `<...>` template parameter lists.
      let angleD = 0;
      let hasTopLevelTypeKw = false;
      for (const x of stmt) {
        if (x.kind === "punct" && x.text === "<") {
          angleD += 1;
          continue;
        }
        if (x.kind === "punct" && x.text === ">" && angleD > 0) {
          angleD -= 1;
          continue;
        }
        if (
          angleD === 0 &&
          x.kind === "ident" &&
          (x.text === "struct" || x.text === "class" || x.text === "union" || x.text === "enum")
        ) {
          hasTopLevelTypeKw = true;
          break;
        }
      }

      const hasEq = stmt.some((x) => x.kind === "punct" && x.text === "=");
      const hasTypeDef =
        !hasEq && hasTopLevelTypeKw && !stmt.some((x) => x.kind === "punct" && x.text === "(");

      const lastTok = stmt.length > 0 ? stmt[stmt.length - 1] : null;
      const isControlBlock =
        stmt.length === 0 ||
        (stmt[0].kind === "ident" &&
          (stmt[0].text === "if" ||
            stmt[0].text === "else" ||
            stmt[0].text === "for" ||
            stmt[0].text === "while" ||
            stmt[0].text === "do" ||
            stmt[0].text === "switch" ||
            stmt[0].text === "try" ||
            stmt[0].text === "catch"));
      const isFuncDef =
        lastTok &&
        ((lastTok.kind === "punct" && lastTok.text === ")") ||
          (lastTok.kind === "ident" &&
            (lastTok.text === "const" ||
              lastTok.text === "noexcept" ||
              lastTok.text === "override" ||
              lastTok.text === "final")));

      if (hasNamespace || hasExternC) {
        scopeStack.push("namespace");
        stmt = [];
      } else if (hasTypeDef) {
        scopeStack.push("type");
        stmt = [];
      } else if (
        hasEq ||
        (!isControlBlock &&
          !isFuncDef &&
          lastTok &&
          lastTok.kind === "ident" &&
          /^g_[A-Za-z0-9_]+$/.test(lastTok.text))
      ) {
        stmt.push(t);
        let depth = 1;
        while (i + 1 < tokens.length && depth > 0) {
          i += 1;
          const inner = tokens[i];
          if (inner.kind === "punct" && inner.text === "{") depth += 1;
          else if (inner.kind === "punct" && inner.text === "}") depth -= 1;
          stmt.push(inner);
        }
      } else {
        scopeStack.push("block");
        stmt = [];
      }
      continue;
    }

    if (t.kind === "punct" && t.text === "}") {
      if (scopeStack.length > 0) scopeStack.pop();
      stmt = [];
      continue;
    }

    stmt.push(t);
  }

  return findings;
}

export function scanMutableGlobals(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const targetDir = options.targetDir || DEFAULT_TARGET_DIR;
  const files = collectCppFiles(repoRoot, targetDir);

  const perFile = {};
  let totalMutableGlobals = 0;
  let totalFilesWithGlobals = 0;

  for (const absPath of files) {
    const relPath = normalizeRepoPath(absPath, repoRoot);
    const src = fs.readFileSync(absPath, "utf8");
    const findings = scanSourceForMutableGlobals(src);
    if (findings.length > 0) {
      perFile[relPath] = {
        count: findings.length,
        names: findings.map((f) => f.name),
        details: findings,
      };
      totalMutableGlobals += findings.length;
      totalFilesWithGlobals += 1;
    }
  }

  return {
    targetDir,
    totalScannedFiles: files.length,
    totalFilesWithGlobals,
    totalMutableGlobals,
    files: perFile,
  };
}

export function buildBaselineObject(scanResult) {
  const sortedFiles = {};
  for (const relPath of Object.keys(scanResult.files).sort(cmpCodePoint)) {
    const entry = scanResult.files[relPath];
    sortedFiles[relPath] = {
      count: entry.count,
      names: [...entry.names],
    };
  }
  return {
    version: 1,
    targetDir: scanResult.targetDir,
    totalMutableGlobals: scanResult.totalMutableGlobals,
    totalFilesWithGlobals: scanResult.totalFilesWithGlobals,
    files: sortedFiles,
  };
}

export function validateMutableGlobals(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const targetDir = options.targetDir || DEFAULT_TARGET_DIR;
  const baselinePath = path.resolve(repoRoot, options.baselinePath || DEFAULT_BASELINE_REL);

  const scan = scanMutableGlobals({ repoRoot, targetDir });

  if (!fs.existsSync(baselinePath)) {
    return {
      ok: false,
      error: `Baseline file not found: ${baselinePath}`,
      scan,
      baseline: null,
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
      const baseNames = new Set(Array.isArray(baseEntry?.names) ? baseEntry.names : []);
      const addedDetails = (curEntry?.details || []).filter((d) => !baseNames.has(d.name));
      violations.push({
        file: relPath,
        baselineCount: baseCount,
        currentCount: curCount,
        delta: curCount - baseCount,
        added: addedDetails,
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

  const totalDelta = scan.totalMutableGlobals - (baseline.totalMutableGlobals ?? 0);
  const ok = violations.length === 0 && totalDelta <= 0;

  return {
    ok,
    error: null,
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
    if (arg === "--update-baseline") {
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
    const scan = scanMutableGlobals({ repoRoot: args.repoRoot, targetDir: args.targetDir });
    const baselineObj = buildBaselineObject(scan);
    const absBaseline = path.resolve(args.repoRoot, args.baselinePath);
    fs.mkdirSync(path.dirname(absBaseline), { recursive: true });
    fs.writeFileSync(absBaseline, `${JSON.stringify(baselineObj, null, 2)}\n`, "utf8");
    console.log(
      `[no-mutable-globals] Updated baseline (${args.baselinePath}): ` +
        `${baselineObj.totalMutableGlobals} mutable g_* across ${baselineObj.totalFilesWithGlobals} files ` +
        `(scanned ${scan.totalScannedFiles} files).`,
    );
    return;
  }

  const res = validateMutableGlobals({
    repoRoot: args.repoRoot,
    targetDir: args.targetDir,
    baselinePath: args.baselinePath,
  });

  if (args.jsonOut) {
    console.log(JSON.stringify(res, null, 2));
  }

  if (res.error) {
    console.error(`[no-mutable-globals] FAIL: ${res.error}`);
    process.exit(1);
  }

  if (!res.ok) {
    console.error(
      `[no-mutable-globals] FAIL: Mutable g_* globals increased ` +
        `(current=${res.scan.totalMutableGlobals}, baseline=${res.baseline.totalMutableGlobals}, delta=+${Math.max(0, res.totalDelta)}):`,
    );
    for (const v of res.violations) {
      const addedStr =
        v.added.length > 0
          ? ` [new: ${v.added.map((a) => `${a.name}:${a.line}`).join(", ")}]`
          : "";
      console.error(
        `  + ${v.file}: ${v.baselineCount} -> ${v.currentCount} (+${v.delta})${addedStr}`,
      );
    }
    process.exit(1);
  }

  if (!args.jsonOut) {
    console.log(
      `[no-mutable-globals] PASS: ${res.scan.totalMutableGlobals} mutable g_* across ` +
        `${res.scan.totalFilesWithGlobals} files (baseline: ${res.baseline.totalMutableGlobals}, ` +
        `delta: ${res.totalDelta}).`,
    );
    for (const imp of res.improvements) {
      console.log(`  - improved ${imp.file}: ${imp.baselineCount} -> ${imp.currentCount} (${imp.delta})`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
