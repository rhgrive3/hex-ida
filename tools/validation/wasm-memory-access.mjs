#!/usr/bin/env node
/**
 * Lint gate (Phase 8a / EP-008):
 * Reserve WASM memory growth for js/core/wasm-page-broker.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API } from 'typescript/sync';
import { isFunctionLike, NodeFlags, SyntaxKind as K } from 'typescript/ast';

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
const memoryNames = new Set(['memory', '_memory', 'wasmMemory']);
const logical = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
const logicalAssign = new Set([K.AmpersandAmpersandEqualsToken, K.BarBarEqualsToken, K.QuestionQuestionEqualsToken]);
const isClass = node => node.kind === K.ClassDeclaration || node.kind === K.ClassExpression;

function findGrowth(source, report) {
  // REG-WASM-FLOW (tests/validation/issue-10194-audit-gates.test.mjs):
  // { const m = garden; } shadows an outer memory alias, but { m = garden; }
  // updates it. Key state by the declaring identifier, not just its spelling.
  let scope = { names: new Map(), parent: null, functionScope: true };
  let aliases = new Set(memoryNames);
  let privateMemory = new Set();
  function binding(name, declare = false, hoisted = false) {
    let owner = scope;
    if (declare) {
      while (hoisted && !owner.functionScope) owner = owner.parent;
      if (!owner.names.has(name.text)) owner.names.set(name.text, name);
    }
    for (; owner; owner = owner.parent) {
      if (owner.names.has(name.text)) return owner.names.get(name.text);
    }
    return name.text;
  }

  function isMemory(value) {
    const node = unwrap(value);
    if (!node) return false;
    if (node.kind === K.Identifier) return aliases.has(binding(node));
    if (node.kind === K.ConditionalExpression) return isMemory(node.whenTrue) || isMemory(node.whenFalse);
    if (node.kind === K.BinaryExpression) {
      const op = node.operatorToken.kind;
      if (logical.has(op) || logicalAssign.has(op)) return isMemory(node.left) || isMemory(node.right);
      if (op === K.EqualsToken || op === K.CommaToken) return isMemory(node.right);
    }
    const key = memberKey(node);
    if (key?.kind === K.PrivateIdentifier) return privateMemory.has(key.text);
    if (key?.text === 'memory' || key?.text === '_memory') return true;
    const ctor = node.kind === K.NewExpression ? node.expression : key?.text === 'prototype' ? node.expression : null;
    return memberKey(ctor)?.text === 'Memory' && ctor.expression.text === 'WebAssembly';
  }

  // REG-WASM-FIELD / REG-WASM-PRIVATE (tests/validation/issue-10194-audit-gates.test.mjs):
  // #memory = { grow() {} } is ordinary unless a write such as this.#memory =
  // ex.memory can replace it. A setter can run before an earlier declared method.
  function classMemory(node) {
    const fields = new Set(privateMemory);
    for (const member of node.members) {
      if (member.name?.kind === K.PrivateIdentifier) fields.delete(member.name.text);
    }
    function inspect(child) {
      if (isClass(child)) return;
      const property = child.kind === K.PropertyDeclaration;
      const write = child.kind === K.BinaryExpression &&
        (child.operatorToken.kind === K.EqualsToken || logicalAssign.has(child.operatorToken.kind));
      const key = property ? child.name : write ? memberKey(child.left) : null;
      if (key?.kind === K.PrivateIdentifier) {
        const value = unwrap(property ? child.initializer : child.right);
        if (isMemory(value) || (key.text === '#memory' && value?.kind !== K.ObjectLiteralExpression)) {
          fields.add(key.text);
        }
      }
      child.forEachChild(inspect);
    }
    node.forEachChild(inspect);
    return fields;
  }

  // REG-WASM-FLOW: if (useGarden) m = garden; else m.grow(1) must inspect
  // both arms from the same entry state and retain either possible alias.
  function fork(first, second) {
    const entry = aliases;
    aliases = new Set(entry);
    first();
    const left = aliases;
    aliases = new Set(entry);
    second?.();
    for (const id of left) aliases.add(id);
  }

  function assign(name, value, declaration = false, hoisted = false, fromMemory = false) {
    if (name.kind === K.Identifier) {
      const overwrite = [K.Identifier, K.ObjectLiteralExpression, K.NullKeyword].includes(unwrap(value)?.kind);
      const memory = fromMemory || isMemory(value) || (!overwrite && memoryNames.has(name.text));
      const id = binding(name, declaration, hoisted);
      if (memory) aliases.add(id);
      // REG-WASM-FLOW: m = unknown() may return the same memory, and a
      // repeated var m without an initializer does not write to m at all.
      else if (overwrite) aliases.delete(id);
    } else if (name.kind === K.ObjectBindingPattern || name.kind === K.ObjectLiteralExpression) {
      for (const item of name.elements ?? name.properties) {
        const key = item.propertyName ?? item.name;
        const target = item.kind === K.PropertyAssignment ? item.initializer : item.name;
        if (key?.text === 'grow' && isMemory(value)) report(key);
        if (target) assign(target, item.kind === K.BindingElement ? item.initializer : undefined,
          declaration, hoisted, key?.text === 'memory' || key?.text === '_memory');
      }
    }
  }

  function visit(node) {
    if (!node) return;
    if (node.kind === K.IfStatement || node.kind === K.ConditionalExpression) {
      visit(node.expression ?? node.condition);
      fork(() => visit(node.thenStatement ?? node.whenTrue), () => visit(node.elseStatement ?? node.whenFalse));
      return;
    }
    if (node.kind === K.BinaryExpression) {
      const op = node.operatorToken.kind;
      if (logical.has(op)) {
        visit(node.left);
        fork(() => visit(node.right));
        return;
      }
      if (op === K.EqualsToken || logicalAssign.has(op)) {
        const target = unwrap(node.left);
        if (target.kind !== K.Identifier && target.kind !== K.ObjectLiteralExpression) visit(target);
        const write = () => {
          // REG-WASM-PRIVATE: inspect m = m.grow.bind(m) before updating m.
          visit(node.right);
          assign(target, node.right);
        };
        if (logicalAssign.has(op)) fork(write);
        else write();
        return;
      }
    }
    if (node.kind === K.VariableDeclaration || node.kind === K.Parameter) {
      const hoisted = node.parent.kind === K.VariableDeclarationList && !(node.parent.flags & NodeFlags.BlockScoped);
      visit(node.initializer);
      assign(node.name, node.initializer, true, hoisted);
      visit(node.name);
      return;
    }
    const key = memberKey(node);
    if (key?.text === 'grow' && isMemory(node.expression)) {
      let parent = node.parent;
      while (parent.kind === K.ParenthesizedExpression) parent = parent.parent;
      if (parent.kind !== K.TypeOfExpression) report(key);
    }
    const fn = isFunctionLike(node);
    const loop = node.kind === K.ForStatement || node.kind === K.ForOfStatement ||
      node.kind === K.ForInStatement || node.kind === K.WhileStatement;
    const block = fn || loop || node.kind === K.Block || node.kind === K.CatchClause || node.kind === K.CaseBlock;
    const outer = aliases;
    const fields = privateMemory;
    if (isClass(node)) privateMemory = classMemory(node);
    if (block) scope = { names: new Map(), parent: scope, functionScope: fn };
    if (fn) aliases = new Set(outer);
    // REG-WASM-FLOW: while (flag) m = garden may run zero times. Each
    // switch clause can likewise be entered without earlier assignments.
    if (loop) fork(() => node.forEachChild(visit));
    else if (node.kind === K.CaseBlock) {
      for (const clause of node.clauses) fork(() => visit(clause));
    } else node.forEachChild(visit);
    if (fn) aliases = outer;
    if (block) {
      for (const id of scope.names.values()) aliases.delete(id);
      scope = scope.parent;
    }
    privateMemory = fields;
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
