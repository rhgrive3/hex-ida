#!/usr/bin/env node
/**
 * Lint gate (Phase 8a / EP-008):
 * Reserve WASM memory growth for js/core/wasm-page-broker.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API } from 'typescript/sync';
import { isFunctionLike, SyntaxKind as K } from 'typescript/ast';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const ALLOWED_FILES = new Set([
  'js/core/wasm-page-broker.js',
  'js/core/hex-engine-wasm.js',
]);

function unwrap(node) {
  while (node?.kind === K.ParenthesizedExpression) node = node.expression;
  return node;
}

function memberKey(node) {
  if (node?.kind === K.PropertyAccessExpression) return node.name;
  if (node?.kind === K.ElementAccessExpression) {
    const key = unwrap(node.argumentExpression);
    if (key.kind === K.StringLiteral || key.kind === K.NoSubstitutionTemplateLiteral) return key;
  }
}

// REG-WASM-GROW (tests/validation/issue-10194-audit-gates.test.mjs):
// const m = ex.memory; Reflect.apply(m['grow'], m, [1]) bypassed the
// line regexp. Catch extraction at the member itself, even across comments
// or newlines. A typeof capability probe does not obtain a callable.
function findGrowth(source, report) {
  let aliases = new Set();
  function isMemory(value) {
    const node = unwrap(value);
    if (!node) return false;
    if (node.kind === K.Identifier) return aliases.has(node.text) || /^(?:_?memory|wasmMemory)$/.test(node.text);
    const key = memberKey(node)?.text;
    // REG-WASM-PRIVATE (tests/validation/issue-10194-audit-gates.test.mjs):
    // this.#memory.grow(1) must be rejected just like this.memory.grow(1).
    if (key === 'memory' || key === '_memory' || key === '#memory') return true;
    const ctor = node.kind === K.NewExpression ? node.expression : key === 'prototype' ? node.expression : null;
    return memberKey(ctor)?.text === 'Memory' && ctor.expression.text === 'WebAssembly';
  }
  function visit(node) {
    const outer = aliases;
    if (isFunctionLike(node) || node.kind === K.Block) aliases = new Set(outer);
    if (node.kind === K.VariableDeclaration || node.kind === K.Parameter) {
      const { name, initializer } = node;
      if (name.kind === K.Identifier) {
        if (isMemory(initializer)) aliases.add(name.text);
        else aliases.delete(name.text);
      } else if (name.kind === K.ObjectBindingPattern) {
        for (const item of name.elements) {
          const key = item.propertyName ?? item.name;
          if (key.text === 'memory') aliases.add(item.name.text);
          if (key.text === 'grow' && isMemory(initializer)) report(key);
        }
      }
    } else if (node.kind === K.BinaryExpression && node.operatorToken.kind === K.EqualsToken &&
               node.left.kind === K.Identifier) {
      // REG-WASM-PRIVATE: m = garden; m.grow() is ordinary. Inspect the
      // RHS first so m = m.grow.bind(m) still catches the extraction.
      visit(node.right);
      if (isMemory(node.right)) aliases.add(node.left.text);
      else aliases.delete(node.left.text);
      return;
    }
    const key = memberKey(node);
    if (key?.text === 'grow' && isMemory(node.expression)) {
      let parent = node.parent;
      while (parent.kind === K.ParenthesizedExpression) parent = parent.parent;
      if (parent.kind !== K.TypeOfExpression) report(key);
    }
    node.forEachChild(visit);
    aliases = outer;
  }
  visit(source);
}

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(full, out);
    } else if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function scanWasmMemoryGrow(rootDir = REPO_ROOT) {
  const jsDir = path.join(rootDir, 'js');
  const violations = [];
  // REG-WASM-INPUT (tests/validation/issue-10194-audit-gates.test.mjs):
  // missing/empty js/ or "const broken = ;" cannot prove zero violations.
  const relative = abs => path.relative(rootDir, abs).replace(/\\/g, '/');
  const files = walkJsFiles(path.resolve(jsDir)).filter(abs => !ALLOWED_FILES.has(relative(abs))).sort();
  if (!files.length) throw new Error('No JavaScript files to check under js/');
  const api = new API();
  try {
    // Parse the inventory in one compiler request. Only transfer candidate
    // syntax trees across the compiler process boundary.
    const program = api.createProgram(files, { allowJs: true, noLib: true, noResolve: true, types: [] });
    try {
      const [error] = program.getSyntacticDiagnostics();
      if (error) throw new Error(`Cannot parse ${error.fileName}: ${error.text}`);
      const parsed = new Set(program.getSourceFileNames().map(relative));
      for (const abs of files) {
        const file = relative(abs);
        if (!parsed.has(file)) throw new Error(`Missing compiler input: ${file}`);
        const text = fs.readFileSync(abs, 'utf8');
        if (!/grow|\\[ux\r\n]/.test(text)) continue;
        const source = program.getSourceFile(abs);
        const lines = source.text.split(/\r\n?|[\n\u2028\u2029]/);
        findGrowth(source, key => {
          const { line } = source.getLineAndCharacterOfPosition(key.getStart());
          violations.push({ file, line: line + 1, text: lines[line].trim() });
        });
      }
    } finally {
      program.dispose();
    }
  } finally {
    api.close();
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
