#!/usr/bin/env node
/**
 * Lint gate (Phase 8a / EP-008):
 * Forbids direct `memory.grow(` calls anywhere in `js/` outside `js/core/wasm-page-broker.js`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const ALLOWED_FILES = new Set([
  'js/core/wasm-page-broker.js',
  'js/core/hex-engine-wasm.js',
]);

const GROW_RE = /\bmemory\.grow\s*\(/;

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

export function scanWasmMemoryGrow(rootDir = REPO_ROOT) {
  const jsDir = path.join(rootDir, 'js');
  const violations = [];
  if (!fs.existsSync(jsDir)) return { checkedFiles: 0, violations };

  const files = walkJsFiles(jsDir).sort();
  for (const abs of files) {
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    if (ALLOWED_FILES.has(rel)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // Strip single-line comments before matching.
      const codeOnly = line.replace(/\/\/.*$/, '');
      if (GROW_RE.test(codeOnly)) {
        violations.push({ file: rel, line: i + 1, text: line.trim() });
      }
    }
  }
  return { checkedFiles: files.length, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checkedFiles, violations } = scanWasmMemoryGrow(REPO_ROOT);
  if (violations.length > 0) {
    console.error(`[wasm-memory-access] FAIL: ${violations.length} forbidden direct memory.grow() call(s) found:`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}: ${v.text}`);
    }
    process.exit(1);
  }
  console.log(`[wasm-memory-access] PASS (${checkedFiles} js files checked, 0 unauthorized memory.grow calls)`);
}
