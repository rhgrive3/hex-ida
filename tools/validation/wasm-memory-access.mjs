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

// REG-WASM-FLOW (tests/validation/issue-10194-audit-gates.test.mjs):
// if (flag) m=garden; else m.grow(1) must inspect both arms from the
// same input. A missing control-flow edge is null, an empty map is reachable.
const MEMORY = 1, ORDINARY = 2, UNKNOWN = 4;
function join(...states) {
  let merged = null;
  for (const state of states) {
    if (!state) continue;
    if (!merged) merged = new Map(state);
    else for (const [id, mask] of state) merged.set(id, (merged.get(id) ?? 0) | mask);
  }
  return merged;
}

function literalKey(key) {
  if (key?.kind !== K.ComputedPropertyName) return key;
  const expr = unwrap(key.expression);
  if (expr.kind === K.StringLiteral || expr.kind === K.NoSubstitutionTemplateLiteral) return expr;
}

// REG-WASM-GROW (tests/validation/issue-10194-audit-gates.test.mjs):
// ex.memory["gr\\u006fw"] must still enter flow analysis. Filter on
// decoded syntax tokens so comments alone need no call-graph traversal.
function containsGrow(node) {
  if ((node.kind === K.Identifier || node.kind === K.StringLiteral ||
       node.kind === K.NoSubstitutionTemplateLiteral) && node.text === 'grow') return true;
  return node.forEachChild(containsGrow);
}

function findGrowth(source, report) {
  let scope, state = new Map([...memoryNames].map(name => [name, MEMORY]));
  let exits = new Map(), handlers = 0, invokingCallback = false;
  let hits = new Map();
  const active = new Set();
  const mark = key => hits.set(key.getStart(), key);

  // Isolate a path's writes and abrupt completions. The enclosing construct
  // decides which edges to consume (e.g. a loop consumes break and continue).
  function run(entry, action) {
    const saved = { state, exits };
    state = join(entry);
    exits = new Map();
    if (state) action();
    const result = { state, exits };
    ({ state, exits } = saved);
    return result;
  }
  function edge(kind, at = state) {
    if (at) exits.set(kind, join(exits.get(kind), at));
  }
  function forward(result, ...consumed) {
    for (const [kind, at] of result.exits) if (!consumed.includes(kind)) edge(kind, at);
    return result.state;
  }
  function branch(first, second = () => {}) {
    const left = run(state, first), right = run(state, second);
    state = join(forward(left), forward(right));
  }

  function binding(name, declare = false, hoisted = false) {
    let owner = scope;
    if (declare) {
      while (hoisted && !owner.fn) owner = owner.parent;
      if (!owner.names.has(name.text)) owner.names.set(name.text, { name });
    }
    for (; owner; owner = owner.parent) {
      if (owner.names.has(name.text)) return owner.names.get(name.text);
    }
    return name.text;
  }
  function scoped(action, fn = false) {
    const parent = scope;
    scope = { names: new Map(), pending: new Map(), escaped: new Set(), parent, fn };
    const entry = state;
    action();
    // REG-WASM-CAPTURE (tests/validation/issue-10194-audit-gates.test.mjs):
    // register(inc); m=ex.memory may invoke inc after the assignment.
    // Check escaped and uncalled code with final captures, without making an
    // uncalled writer's effects definite in its enclosing scope.
    for (const closure of scope.pending.values()) {
      if (!closure.called || closure.escaped) {
        const captures = join(state, ...exits.values()) ?? entry;
        run(captures, () => invoke(closure, []));
      }
    }
    for (const id of scope.names.values()) {
      state?.delete(id);
      for (const at of exits.values()) at.delete(id);
    }
    scope = parent;
  }

  function closureFor(node) {
    node = unwrap(node);
    if (node?.kind === K.Identifier) return binding(node).closure;
    if (!node || !isFunctionLike(node)) return;
    if (!scope.pending.has(node)) scope.pending.set(node, { node, scope });
    return scope.pending.get(node);
  }

  // REG-WASM-CAPTURE: function inc(){m.grow(1)} const m=ex.memory; inc()
  // must use the call-time state and the definition's lexical environment.
  // A local set(){m=ex.memory} also changes the caller's captured binding.
  function invoke(closure, args) {
    const { node } = closure;
    if (active.has(node)) return;
    active.add(node);
    closure.called = true;
    const caller = scope;
    const values = args.map(valueOf);
    scope = closure.scope;
    const result = run(state, () => scoped(() => {
      for (const [i, param] of node.parameters.entries()) {
        if (!args[i]) visit(param.initializer);
        assign(param.name, args[i] ?? param.initializer, true, false, values[i]);
      }
      visit(node.body);
    }, true));
    scope = caller;
    active.delete(node);
    state = join(forward(result, 'return'), result.exits.get('return'));
  }

  function call(node) {
    visit(node.expression);
    const args = node.arguments ?? [];
    for (const arg of args) visit(arg);
    if (!state) return;
    if (handlers) edge('throw');
    const closure = closureFor(node.expression);
    if (closure) {
      invoke(closure, args);
    } else {
      for (const arg of args) {
        const callback = closureFor(arg);
        if (!callback) continue;
        callback.escaped = true;
        callback.scope.escaped.add(callback);
      }
      // REG-WASM-CAPTURE: register(set); m=garden; trigger(); m.grow(1)
      // can run set at trigger, even if register already ran it. An unknown
      // call can also skip the callback. Avoid re-entering this dispatch
      // while scanning the callback's own calls.
      if (!invokingCallback) {
        invokingCallback = true;
        for (let owner = scope; owner; owner = owner.parent) {
          for (const callback of owner.escaped) branch(() => invoke(callback, []));
        }
        invokingCallback = false;
      }
    }
  }

  function valueOf(value) {
    const node = unwrap(value);
    if (!state || !node) return UNKNOWN;
    if (node.kind === K.Identifier) return state.get(binding(node)) ?? UNKNOWN;
    if (node.kind === K.ObjectLiteralExpression || node.kind === K.NullKeyword) return ORDINARY;
    if (node.kind === K.ConditionalExpression) return valueOf(node.whenTrue) | valueOf(node.whenFalse);
    if (node.kind === K.BinaryExpression) {
      const op = node.operatorToken.kind;
      if (logical.has(op) || logicalAssign.has(op)) return valueOf(node.left) | valueOf(node.right);
      if (op === K.EqualsToken || op === K.CommaToken) return valueOf(node.right);
    }
    const key = memberKey(node);
    if (key?.kind === K.PrivateIdentifier) {
      const facts = binding(key).facts ?? UNKNOWN;
      return key.text === '#memory' && (facts & UNKNOWN) ? facts | MEMORY : facts;
    }
    if (memoryNames.has(key?.text)) return MEMORY;
    const ctor = node.kind === K.NewExpression ? node.expression : key?.text === 'prototype' ? node.expression : null;
    return memberKey(ctor)?.text === 'Memory' && ctor.expression.text === 'WebAssembly' ? MEMORY : UNKNOWN;
  }

  // REG-WASM-PATTERN / REG-WASM-FIELD (tests/validation/issue-10194-audit-gates.test.mjs):
  // this.#heap=pages after const pages=ex.memory must reach even methods
  // declared earlier. #memory=garden with a known object literal is ordinary.
  function privateWrite(key, mask) {
    const field = binding(key);
    if (typeof field !== 'string') field.facts |= mask;
  }
  function visitClass(node) {
    const fields = [];
    for (const member of node.members) {
      if (member.name?.kind === K.PrivateIdentifier) fields.push(binding(member.name, true));
    }
    const methods = [];
    for (const member of node.members) {
      if (isFunctionLike(member)) methods.push(closureFor(member));
      else {
        visit(member);
        if (member.name?.kind === K.PrivateIdentifier && member.initializer) {
          privateWrite(member.name, valueOf(member.initializer));
        }
      }
    }
    if (!fields.length) return;
    // REG-WASM-SWITCH: tend(){this.#memory.grow()} before a constructor
    // assigning a known ordinary garden must pass. Retain only the findings
    // from the stable pass, after all methods have contributed field facts.
    const outerHits = hits;
    let prior;
    do {
      hits = new Map();
      prior = fields.map(field => field.facts);
      for (const method of methods) run(state, () => invoke(method, []));
    } while (fields.some((field, i) => field.facts !== prior[i]));
    for (const [pos, key] of hits) outerHits.set(pos, key);
    hits = outerHits;
  }

  function literal(value) {
    const node = unwrap(value);
    return node?.kind === K.Identifier ? binding(node).literal : node;
  }

  // REG-WASM-PATTERN: [m]=[ex.memory], ({m=ex.memory}={}) and
  // {['grow']:inc}=ex.memory must propagate or report the selected value.
  function assign(name, value, declaration = false, hoisted = false, mask = valueOf(value)) {
    if (!state || !name) return;
    name = unwrap(name);
    if (name.kind === K.Identifier) {
      const fn = closureFor(value);
      const data = literal(value);
      const id = binding(name, declaration, hoisted);
      if (declaration && hoisted && !value && state.has(id)) return;
      if (typeof id !== 'string') {
        id.closure = fn;
        id.literal = data;
      }
      // REG-WASM-FLOW: m=unknown() may preserve an alias, m=garden
      // overwrites it. A parameter named memory may receive WASM memory.
      if ((mask & UNKNOWN) && unwrap(value)?.kind !== K.Identifier) {
        mask |= state.get(id) ?? 0;
        if (memoryNames.has(name.text)) mask |= MEMORY;
      }
      if (mask === UNKNOWN) state.delete(id);
      else state.set(id, mask);
      return;
    }
    const field = memberKey(name);
    if (field?.kind === K.PrivateIdentifier) privateWrite(field, mask);
    const array = name.kind === K.ArrayBindingPattern || name.kind === K.ArrayLiteralExpression;
    if (!array && name.kind !== K.ObjectBindingPattern && name.kind !== K.ObjectLiteralExpression) return;
    const data = literal(value);
    for (const [i, item] of (name.elements ?? name.properties).entries()) {
      if (item.kind === K.OmittedExpression) continue;
      const key = literalKey(item.propertyName ?? item.name);
      let target = array ? item : item.name, fallback = item.objectAssignmentInitializer;
      if (item.kind === K.BindingElement) {
        target = item.name;
        fallback = item.initializer;
      } else if (item.kind === K.PropertyAssignment) target = item.initializer;
      if (target?.kind === K.BinaryExpression && target.operatorToken.kind === K.EqualsToken) {
        fallback = target.right;
        target = target.left;
      }
      let selected;
      if (array && data?.kind === K.ArrayLiteralExpression) selected = data.elements[i];
      if (!array && data?.kind === K.ObjectLiteralExpression) {
        const prop = data.properties.find(p => literalKey(p.name)?.text === key?.text);
        selected = prop?.initializer ?? prop?.name;
      }
      if (selected?.kind === K.OmittedExpression || selected?.text === 'undefined') selected = undefined;
      if (!selected && fallback) {
        visit(fallback);
        selected = fallback;
      }
      if (!array && key?.text === 'grow' && (mask & MEMORY)) mark(key);
      assign(target, selected, declaration, hoisted,
        !array && memoryNames.has(key?.text) ? MEMORY : valueOf(selected));
    }
  }

  // REG-WASM-EXCEPT (tests/validation/issue-10194-audit-gates.test.mjs):
  // try { mightThrow(); m=garden; } catch { m.grow(1) } must use the
  // pre-overwrite throwing state. Finally runs on every completion, even return.
  function visitTry(node) {
    handlers++;
    const paths = run(state, () => visit(node.tryBlock));
    handlers--;
    if (node.catchClause && paths.exits.has('throw')) {
      const caught = run(paths.exits.get('throw'), () => visit(node.catchClause));
      paths.exits.delete('throw');
      paths.state = join(paths.state, caught.state);
      for (const [kind, at] of caught.exits) paths.exits.set(kind, join(paths.exits.get(kind), at));
    }
    if (node.finallyBlock) {
      const finish = at => forward(run(at, () => visit(node.finallyBlock)));
      paths.state = finish(paths.state);
      for (const [kind, at] of paths.exits) paths.exits.set(kind, finish(at));
    }
    state = forward(paths);
  }

  // REG-WASM-LOOP (tests/validation/issue-10194-audit-gates.test.mjs):
  // for(;;m=garden){m.grow(1);break} runs the body before the update.
  // while(flag){m.grow(1);m=n;n=ex.memory} needs more than one back edge.
  // The header grows monotonically over finite binding masks. Report each
  // source site once, regardless of how many iterations reach it.
  function loop(node) {
    const post = node.kind === K.DoStatement;
    const each = node.kind === K.ForInStatement || node.kind === K.ForOfStatement;
    const condition = node.kind === K.ForStatement ? node.condition : node.expression;
    if (each) visit(node.expression);
    else visit(node.initializer);
    let header = state, done = null;
    while (header) {
      const body = run(header, () => {
        if (!post) {
          if (!each) visit(condition);
          if (each || (condition && condition.kind !== K.TrueKeyword)) done = join(done, state);
        }
        if (each) {
          const target = node.initializer.declarations?.[0]?.name ?? node.initializer;
          const items = literal(node.expression);
          const mask = node.kind === K.ForOfStatement && items?.kind === K.ArrayLiteralExpression
            ? items.elements.reduce((bits, x) => bits | valueOf(x), 0) : UNKNOWN;
          assign(target, null, target !== node.initializer, false, mask);
        }
        visit(node.statement);
      });
      done = join(done, body.exits.get('break'));
      state = join(forward(body, 'break', 'continue'), body.exits.get('continue'));
      if (!state) break;
      visit(node.incrementor);
      if (post) {
        visit(condition);
        if (condition.kind !== K.TrueKeyword) done = join(done, state);
        if (condition.kind === K.FalseKeyword) break;
      }
      const next = join(header, state);
      if ([...next].every(([id, mask]) => header.get(id) === mask)) break;
      header = next;
    }
    state = done;
  }

  // REG-WASM-SWITCH (tests/validation/issue-10194-audit-gates.test.mjs):
  // case 1:m=garden;break;default:m=garden exhausts the incoming state.
  // Only switches without a default have an unmatched exit.
  function visitSwitch(node) {
    visit(node.expression);
    const entries = new Map();
    let fallback;
    for (const clause of node.caseBlock.clauses) {
      if (clause.kind === K.DefaultClause) fallback = clause;
      else {
        visit(clause.expression);
        entries.set(clause, join(state));
      }
    }
    if (fallback) entries.set(fallback, state);
    let done = fallback ? null : state, fallthrough = null;
    for (const clause of node.caseBlock.clauses) {
      const paths = run(join(entries.get(clause), fallthrough), () => statements(clause.statements));
      done = join(done, paths.exits.get('break'));
      fallthrough = forward(paths, 'break');
    }
    state = join(done, fallthrough);
  }

  function statements(list) {
    for (const stmt of list) {
      if (stmt.kind === K.FunctionDeclaration && stmt.name) binding(stmt.name, true).closure = closureFor(stmt);
    }
    for (const stmt of list) visit(stmt);
  }

  function visit(node) {
    if (!node || !state) return;
    switch (node.kind) {
      case K.SourceFile: return scoped(() => statements(node.statements), true);
      case K.Block: return scoped(() => statements(node.statements));
      case K.CatchClause: return scoped(() => { visit(node.variableDeclaration); visit(node.block); });
      case K.TryStatement: return visitTry(node);
      case K.SwitchStatement: return scoped(() => visitSwitch(node));
      case K.ForStatement: case K.ForOfStatement: case K.ForInStatement:
      case K.WhileStatement: case K.DoStatement: return scoped(() => loop(node));
      case K.BreakStatement: edge('break'); state = null; return;
      case K.ContinueStatement: edge('continue'); state = null; return;
      case K.ReturnStatement: case K.ThrowStatement:
        visit(node.expression);
        edge(node.kind === K.ThrowStatement ? 'throw' : 'return');
        state = null;
        return;
      case K.IfStatement: case K.ConditionalExpression:
        visit(node.expression ?? node.condition);
        return branch(() => visit(node.thenStatement ?? node.whenTrue), () => visit(node.elseStatement ?? node.whenFalse));
      case K.CallExpression: case K.NewExpression: return call(node);
      case K.ClassDeclaration: case K.ClassExpression: return scoped(() => visitClass(node));
      case K.VariableDeclaration: {
        const hoisted = node.parent.kind === K.VariableDeclarationList && !(node.parent.flags & NodeFlags.BlockScoped);
        visit(node.initializer);
        assign(node.name, node.initializer, true, hoisted);
        return;
      }
      case K.BinaryExpression: {
        const op = node.operatorToken.kind;
        if (logical.has(op)) {
          visit(node.left);
          return branch(() => visit(node.right));
        }
        if (op === K.EqualsToken || logicalAssign.has(op)) {
          const target = unwrap(node.left);
          if (memberKey(target)) visit(target);
          const write = () => {
            // REG-WASM-PRIVATE: m=m.grow.bind(m) extracts before overwriting m.
            visit(node.right);
            assign(target, node.right);
          };
          if (logicalAssign.has(op)) branch(write);
          else write();
          return;
        }
        break;
      }
    }
    if (isFunctionLike(node)) {
      closureFor(node);
      return;
    }
    node.forEachChild(visit);
    const key = memberKey(node);
    if (handlers && (key || node.kind === K.AwaitExpression || node.kind === K.ElementAccessExpression)) edge('throw');
    if (key?.text === 'grow' && (valueOf(node.expression) & MEMORY)) {
      let parent = node.parent;
      while (parent.kind === K.ParenthesizedExpression) parent = parent.parent;
      if (parent.kind !== K.TypeOfExpression) mark(key);
    }
  }
  visit(source);
  for (const [, key] of [...hits].sort(([a], [b]) => a - b)) report(key);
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
        if (!containsGrow(source)) continue;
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
