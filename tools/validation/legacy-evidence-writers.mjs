import { tokenize } from "./no-clock-decisions.mjs";
import fs from "node:fs";
import path from "node:path";

function stripComments(lines) {
  const code = [];
  let inBlockComment = false;
  for (const raw of lines) {
    let out = "";
    let quote = null;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const next = raw[i + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }
      if (quote) {
        out += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "/") break;
      out += ch;
    }
    code.push(out);
  }
  return code;
}

function evidenceStoreBindings(full, rootDir, codeLines) {
  const bindings = new Set(["EvidenceStore"]);
  const evidenceModule = path.resolve(rootDir, "ai/evidence.js");
  const fullCode = codeLines.join('\n');
  const resolvesToEvidenceModule = (specifier) => {
    if (!specifier.startsWith(".")) return false;
    let target = path.resolve(path.dirname(full), specifier);
    if (!path.extname(target)) target += ".js";
    return path.normalize(target) === path.normalize(evidenceModule);
  };

  const importRegex = /\bimport\s*\{([^}]*)\}\s*from\s*(["'])([^"']+)\2/gs;
  let match;
  while ((match = importRegex.exec(fullCode)) !== null) {
    if (!resolvesToEvidenceModule(match[3])) continue;
    for (const specifier of match[1].split(",")) {
      const binding = /^\s*EvidenceStore(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(specifier);
      if (binding) bindings.add(binding[1] || "EvidenceStore");
    }
  }

  const namespaceImportRegex = /\bimport\s*\*\s*as\s*([A-Za-z_$][\w$]*)\s*from\s*(["'])([^"']+)\2/gs;
  while ((match = namespaceImportRegex.exec(fullCode)) !== null) {
    if (!resolvesToEvidenceModule(match[3])) continue;
    bindings.add(`${match[1]}.EvidenceStore`);
  }
  return bindings;
}

export function scanEvidenceWriters(rootDir = "js") {
  const findings = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        const text = fs.readFileSync(full, "utf8");
        if (!text.includes("EvidenceStore")) continue;
        const lines = text.split("\n");
        const codeLines = stripComments(lines);
        const bindings = evidenceStoreBindings(full, rootDir, codeLines);
        // TEST-R6-002: distinguish template text from its executable
        // interpolations. Count every constructor, including same-line ones.
        const { tokens } = tokenize(text);
        for (let i = 0; i < tokens.length; i++) {
          const token = tokens[i];
          if (token.type !== "name" || token.value !== "new") continue;
          let j = i + 1;
          if (tokens[j]?.type !== "name") continue;
          let name = tokens[j++].value;
          while (tokens[j]?.value === "." && tokens[j + 1]?.type === "name") {
            name += "." + tokens[j + 1].value;
            j += 2;
          }
          if (!bindings.has(name)) continue;
          findings.push({
            file: full.replace(/\\/g, "/"),
            line: token.line,
            constructor: "EvidenceStore",
            snippet: lines[token.line - 1].trim(),
          });
        }
      }
    }
  }
  walk(rootDir);
  return findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line);
}

export function validateEvidenceWriters(options = {}) {
  const root = options.root || "js";
  const baselinePath = options.baselinePath || "tools/validation/legacy-evidence-writers-baseline.json";
  const findings = scanEvidenceWriters(root);

  if (options.noBaseline) {
    return { ok: findings.length === 0, findings, violations: findings, stale: [] };
  }

  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const allowed = baseline.allowed || [];

  const violations = [];
  const stale = [...allowed];
  for (const f of findings) {
    const index = stale.findIndex((a) => a.file === f.file && a.snippet === f.snippet);
    if (index < 0) violations.push(f);
    else stale.splice(index, 1);
  }

  return {
    ok: violations.length === 0 && stale.length === 0,
    findings,
    violations,
    stale,
  };
}

if (process.argv[1] && process.argv[1].endsWith("legacy-evidence-writers.mjs")) {
  const result = validateEvidenceWriters();
  if (result.violations.length) {
    console.error("FAIL: legacy-evidence-writer-added:", result.violations);
    process.exit(1);
  }
  if (result.stale.length) {
    console.error("FAIL: legacy-evidence-writer-baseline-stale:", result.stale);
    process.exit(1);
  }
  console.log("Legacy evidence writers check: PASS");
}
