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
    if (key.kind === K.StringLiteral || key.kind === K.NoSubstitutionTemplateLiteral || key.kind === K.NumericLiteral) return key;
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
// REG-WASM-VALUES / REG-WASM-REST (tests/validation/issue-10194-audit-gates.test.mjs):
// if (flag) f=noop; else f() cannot let the first arm overwrite the second
// arm's callee. Bindings, return/throw payloads and aggregate slots all hold
// immutable sets of possible values. Allocation sites give loops finite keys.
const MEMORY = 'memory', ORDINARY = 'ordinary', EXTERNAL = 'external', UNKNOWN = 'unknown', UNDEFINED = 'undefined';
const NULL = 'null', INVALID_BASE = 'non-constructor';
const RESULT = Symbol('completion value');
const ABSENT = Symbol('absent property');
const single = value => new Set([value]);
function union(...sets) {
  const result = new Set();
  for (const set of sets) if (set) for (const value of set) result.add(value);
  return result;
}
function same(a, b) {
  return a === b || (a && b && a.size === b.size && [...a].every(value => b.has(value)));
}
function join(...states) {
  let merged = null;
  for (const state of states) {
    if (!state) continue;
    if (!merged) merged = new Map(state);
    else for (const [id, values] of state) merged.set(id, union(merged.get(id), values));
  }
  return merged;
}

function literalKey(key) {
  if (key?.kind !== K.ComputedPropertyName) return key;
  const expr = unwrap(key.expression);
  if (expr.kind === K.StringLiteral || expr.kind === K.NoSubstitutionTemplateLiteral || expr.kind === K.NumericLiteral) return expr;
}

// REG-WASM-GROW (tests/validation/issue-10194-audit-gates.test.mjs):
// ex.memory["gr\\u006fw"] must still enter flow analysis. Filter on
// decoded syntax tokens so comments alone need no call-graph traversal.
function containsGrow(node) {
  if ((node.kind === K.Identifier || node.kind === K.StringLiteral ||
       node.kind === K.NoSubstitutionTemplateLiteral) && node.text === 'grow') return true;
  return node.forEachChild(containsGrow);
}

// REG-WASM-DEAD (tests/validation/issue-10194-audit-gates.test.mjs):
// false && ex.memory.grow(1) and while(false) have no edge to the call.
// Only prune conditions whose literal value is certain.
function truth(node) {
  node = unwrap(node);
  switch (node?.kind) {
    case K.TrueKeyword: return true;
    case K.FalseKeyword: case K.NullKeyword: case K.VoidExpression: return false;
    case K.NumericLiteral: return Boolean(Number(node.text));
    case K.StringLiteral: case K.NoSubstitutionTemplateLiteral: return Boolean(node.text);
    case K.PrefixUnaryExpression:
      if (node.operator === K.ExclamationToken) {
        const operand = truth(node.operand);
        if (operand !== undefined) return !operand;
      }
  }
}

function findGrowth(source, report) {
  let scope, state = new Map([...memoryNames].map(name => [name, single(MEMORY)]));
  let exits = new Map(), handlers = 0, invokingCallback = false;
  let hits = new Map();
  const active = new Map(), privateFields = new Map();
  const mark = key => hits.set(key.getStart(), key);

  function run(entry, action) {
    const saved = { state, exits };
    state = join(entry);
    exits = new Map();
    const value = state ? action() : undefined;
    const result = { state, exits, value };
    ({ state, exits } = saved);
    return result;
  }
  function edge(kind, at = state, payload) {
    if (!at) return;
    if (payload) at = new Map(at).set(RESULT, payload);
    exits.set(kind, join(exits.get(kind), at));
  }
  function forward(result, ...consumed) {
    for (const [kind, at] of result.exits) if (!consumed.includes(kind)) edge(kind, at);
    return result.state;
  }
  function alternatives(actions) {
    const paths = actions.map(action => run(state, action));
    state = join(...paths.map(path => forward(path)));
    return union(...paths.map(path => path.value));
  }
  const branch = (first, second = () => {}) => alternatives([first, second]);
  const mayThrow = () => { if (handlers) edge('throw', state, single(UNKNOWN)); };

  function binding(name, declare = false, hoisted = false) {
    let owner = scope;
    if (declare) {
      while (hoisted && !owner.fn) owner = owner.parent;
      if (!owner.frame.has(name)) owner.frame.set(name, Symbol(name.text));
      if (!owner.names.has(name.text)) owner.names.set(name.text, owner.frame.get(name));
    }
    for (; owner; owner = owner.parent) {
      if (owner.names.has(name.text)) return owner.names.get(name.text);
    }
    return name.text;
  }
  function scoped(action, fn = false, frame = scope?.frame ?? new Map()) {
    const parent = scope;
    scope = { names: new Map(), pending: new Set(), escaped: new Set(), parent, fn, frame };
    const entry = state;
    action();
    // REG-WASM-CAPTURE (tests/validation/issue-10194-audit-gates.test.mjs):
    // register(inc); m=ex.memory may invoke inc after the assignment.
    // Check deferred code without executing its writes in the enclosing scope.
    for (const closure of scope.pending) {
      if (!closure.called || closure.escaped) {
        const captures = join(state, ...exits.values()) ?? entry;
        run(captures, () => invoke(closure, closure.node.parameters.map(() => single(UNKNOWN))));
      }
    }
    scope = parent;
  }

  function allocation(site, create) {
    if (!scope.frame.has(site)) scope.frame.set(site, create());
    return scope.frame.get(site);
  }

  function closureFor(node) {
    const closure = allocation(node, () => ({ node, scope }));
    scope.pending.add(closure);
    return closure;
  }

  // REG-WASM-VALUES: inc(undefined) and inc(possiblyUndefined) can both run
  // the initializer in inc(p=ex.memory). Defined alternatives bypass it.
  function defaulted(values, initializer, argument = false) {
    if (!initializer) return values;
    // REG-WASM-PATTERN: {m=ex.memory}={m:garden} selects the supplied
    // property. An unresolved call argument may instead be undefined.
    if (!values.has(UNDEFINED) && !values.has(UNKNOWN) && !(argument && values.has(EXTERNAL))) return values;
    const defined = new Set(values);
    defined.delete(UNDEFINED);
    if (!defined.size) return visit(initializer);
    return branch(() => visit(initializer), () => defined);
  }

  function invoke(closure, args, site = closure.node) {
    const { node } = closure;
    // REG-WASM-RECURSE / REG-WASM-RECURSIVE (tests/validation/issue-10194-audit-gates.test.mjs):
    // f(garden,1) may recurse with f(ex.memory,0). Revisit the body for
    // newly reachable arguments, but stop when f() calls itself unchanged.
    const recursive = active.get(node);
    if (recursive) {
      // REG-WASM-REST-REENTRY (tests/validation/issue-10194-audit-gates.test.mjs):
      // f(0,garden,ex.memory) passes p[1] beyond the two formals of
      // f(n,...p). Keep all represented positions and widen later growth
      // into the tail so f(0,garden,...p) reaches a fixed point.
      const rest = node.parameters.at(-1)?.dotDotDotToken;
      recursive.width ??= rest ? Math.max(node.parameters.length, recursive.args.length, args.length) : node.parameters.length;
      for (let i = 0; i < recursive.width; i++) {
        const prior = recursive.args[i] ?? recursive.args.tail ?? single(UNDEFINED);
        const merged = union(prior, args[i] ?? args.tail ?? single(UNDEFINED));
        if (!same(prior, merged)) {
          recursive.args[i] = merged;
          recursive.changed = true;
        }
      }
      if (rest) {
        const tail = union(recursive.args.tail, args.tail, ...args.slice(recursive.width));
        if (tail.size && !same(tail, recursive.args.tail)) {
          recursive.args.tail = tail;
          recursive.changed = true;
        }
      }
      return single(UNKNOWN);
    }
    // REG-WASM-CLOSURE (tests/validation/issue-10194-audit-gates.test.mjs):
    // capture(ex.memory); capture(garden) must leave the first closure's
    // parameter and locals intact. Give each call site its own lexical cells.
    closure.frames ??= new Map();
    if (!closure.frames.has(site)) closure.frames.set(site, new Map());
    const frame = closure.frames.get(site);
    args = Object.assign([...args], { tail: args.tail });
    const summary = { args };
    active.set(node, summary);
    closure.called = true;
    const caller = scope;
    scope = closure.scope;
    const entry = state;
    let completed = null;
    const results = new Set();
    do {
      summary.changed = false;
      const result = run(entry, () => scoped(() => {
        scope.derived = closure.derived;
        for (const [i, param] of node.parameters.entries()) {
          const values = param.dotDotDotToken ? aggregate(param, sequenceEntries(args, i), true) :
            defaulted(args[i] ?? args.tail ?? single(UNDEFINED), param.initializer, true);
          assign(param.name, values, true);
        }
        if (node.body?.kind === K.Block) visit(node.body);
        else {
          const value = visit(node.body);
          edge('return', state, value);
          state = null;
        }
      }, true, frame));
      const returned = result.exits.get('return');
      for (const value of returned?.get(RESULT) ?? []) results.add(value);
      if (result.state) results.add(UNDEFINED);
      returned?.delete(RESULT);
      completed = join(completed, forward(result, 'return'), returned);
    } while (summary.changed);
    scope = caller;
    active.delete(node);
    // REG-WASM-CLOSURE: two wrap(x) invocations can share the same inner
    // capture(x) call site. Preserve previously escaped cells when reusing
    // that frame, so a later wrap(garden) cannot erase wrap(ex.memory).
    if ([...results].some(value => value.node || value.slots)) frame.escaped = true;
    if (completed && frame.escaped) {
      for (const cell of frame.values()) {
        if (entry.has(cell)) completed.set(cell, union(completed.get(cell), entry.get(cell)));
        for (const slot of cell.slots?.values() ?? []) {
          if (entry.has(slot)) completed.set(slot, union(completed.get(slot), entry.get(slot)));
        }
      }
    }
    state = completed;
    return results;
  }

  function unknownCall(args) {
    mayThrow();
    for (const arg of args) for (const callback of arg) {
      if (!callback.node) continue;
      callback.escaped = true;
      callback.scope.frame.escaped = true;
      callback.scope.escaped.add(callback);
    }
    // REG-WASM-CAPTURE: register(set); m=garden; trigger(); m.grow(1)
    // may invoke set at trigger. Avoid recursively dispatching callbacks.
    if (!invokingCallback) {
      invokingCallback = true;
      for (let owner = scope; owner; owner = owner.parent) {
        for (const callback of owner.escaped) branch(() => invoke(callback, []));
      }
      invokingCallback = false;
    }
    return single(UNKNOWN);
  }

  // REG-WASM-SPREAD (tests/validation/issue-10194-audit-gates.test.mjs):
  // inc(...[ex.memory]) and [null,...[ex.memory]] preserve the argument
  // order. After an unknown-length iterable each subsequent value can
  // occur at any remaining position, including a call's last formal.
  function sequence(nodes, site) {
    const output = [];
    const append = values => {
      if (output.tail) output.tail = union(output.tail, values);
      else output.push(values);
    };
    for (const item of nodes) {
      if (item.kind !== K.SpreadElement) {
        append(visit(item));
        continue;
      }
      const values = visit(item.expression);
      mayThrow();
      const fields = slots(values);
      if ([...values].some(value => !value.array || value === scope.frame.get(site))) {
        output.tail = union(output.tail, single(UNKNOWN), ...fields.values());
        continue;
      }
      let index = 0;
      while (fields.has(String(index))) {
        const slot = fields.get(String(index++));
        if (slot.has(ABSENT)) output.tail = union(output.tail, single(UNKNOWN));
        append(readSlot(slot));
      }
      if (fields.has('*')) output.tail = union(output.tail, fields.get('*'));
    }
    return output;
  }
  function* sequenceEntries(values, start = 0) {
    yield* values.slice(start).entries();
    if (values.tail) yield ['*', values.tail];
  }

  function call(node) {
    const targets = visit(node.expression);
    const args = sequence(node.arguments ?? [], node);
    if (!state) return single(UNKNOWN);
    if (node.expression.kind === K.SuperKeyword) {
      for (let owner = scope; owner; owner = owner.parent) {
        if (owner.derived) return initializeDerived(owner.derived, args, node);
      }
    }
    const actions = [];
    for (const target of targets) {
      if (target.node) actions.push(() => invoke(target, args, node));
      else if (target.instance && node.kind === K.NewExpression) actions.push(() => initialize(target, args, node));
    }
    if (actions.length !== targets.size || !actions.length) actions.push(() => unknownCall(args));
    const results = alternatives(actions);
    const ctor = unwrap(node.expression);
    if (node.kind === K.NewExpression && memberKey(ctor)?.text === 'Memory' && ctor.expression.text === 'WebAssembly') {
      return single(MEMORY);
    }
    return results;
  }

  // REG-WASM-REST: [,...rest]=[null,ex.memory] must bind rest[0] to the
  // evaluated second value. Store slots in the path state, never re-read
  // an initializer after a captured identifier has changed.
  function aggregate(site, entries, array = false) {
    const shape = allocation(site, () => ({ slots: new Map(), array }));
    for (const [name, values] of entries) {
      const key = String(name);
      if (!shape.slots.has(key)) shape.slots.set(key, Symbol(key));
      state?.set(shape.slots.get(key), values);
    }
    return single(shape);
  }
  function slots(values, objectSpread = false) {
    const entries = new Map();
    for (const value of values) {
      // #10273: {...instance.exports} may copy memory. Materialize only
      // the recognized names as optional slots, so rest exclusions and
      // explicit overwrites still win (issue-10194-audit-gates.test.mjs).
      if (objectSpread && (value === UNKNOWN || value === EXTERNAL)) {
        for (const key of memoryNames) entries.set(key, union(entries.get(key), single(MEMORY)));
      }
      for (const [key, slot] of value.slots ?? []) {
        if (state?.has(slot)) entries.set(key, union(entries.get(key), state.get(slot)));
      }
    }
    // REG-WASM-ABSENT (tests/validation/issue-10194-audit-gates.test.mjs):
    // {...rest} from flag ? {x:garden} : {} may omit x. Preserve that
    // alternative so the following {x=ex.memory} can run its initializer.
    for (const key of entries.keys()) {
      if ([...values].some(v => !state?.has(v.slots?.get(key)))) entries.get(key).add(ABSENT);
    }
    return entries;
  }
  function readSlot(values) {
    if (!values.has(ABSENT)) return values;
    const result = new Set(values);
    result.delete(ABSENT);
    return result.add(UNDEFINED);
  }
  function property(values, key) {
    const selected = new Set();
    for (const value of values) {
      // REG-WASM-SELECT (tests/validation/issue-10194-audit-gates.test.mjs):
      // {memory:m}={memory:garden} selects garden. Only unresolved exports
      // use the memory name as a hint.
      const slot = value.slots?.get(key) ?? (/^\d+$/.test(key) ? value.slots?.get('*') : undefined);
      if (slot && state?.has(slot)) {
        for (const v of readSlot(state.get(slot))) selected.add(v);
      } else if (value.slots) selected.add(UNDEFINED);
      else selected.add(memoryNames.has(key) ? MEMORY : UNKNOWN);
    }
    return selected;
  }

  function objectLiteral(node) {
    const entries = new Map();
    for (const item of node.properties) {
      if (item.kind === K.SpreadAssignment) {
        // REG-WASM-OBJECT-SPREAD (tests/validation/issue-10194-audit-gates.test.mjs):
        // {x:ex.memory,...(flag?{x:garden}:{})} retains memory on the
        // missing-key path. An explicitly present x:undefined replaces it.
        for (const [key, values] of slots(visit(item.expression), true)) {
          if (values.has(ABSENT) && entries.has(key)) {
            values.delete(ABSENT);
            entries.set(key, union(values, entries.get(key)));
          } else entries.set(key, values);
        }
        continue;
      }
      if (item.name?.kind === K.ComputedPropertyName) visit(item.name.expression);
      const key = literalKey(item.name)?.text;
      const value = isFunctionLike(item) ? single(closureFor(item)) : visit(item.initializer ?? item.name);
      if (key !== undefined) entries.set(key, value);
    }
    return aggregate(node, entries);
  }

  function privateWrite(key, values) {
    const field = binding(key);
    privateFields.set(field, union(privateFields.get(field), values));
  }
  function visitClass(node) {
    // REG-WASM-HERITAGE / REG-WASM-INVALID (tests/validation/issue-10194-audit-gates.test.mjs):
    // extends base(ex.memory.grow(1)) runs before keys. extends 1 throws
    // before any initializer or following statement, while extends null is valid.
    let bases;
    for (const clause of node.heritageClauses ?? []) for (const type of clause.types) {
      bases = visit(type.expression);
      if ([...bases].some(value => value !== NULL)) mayThrow();
      if ([...bases].every(value => value === INVALID_BASE || value === UNDEFINED || value.slots)) {
        state = null;
        return;
      }
    }
    for (const member of node.members) {
      if (member.name?.kind === K.ComputedPropertyName) visit(member.name.expression);
    }
    if (!state) return;
    const definition = allocation(node, () => ({ instance: [], initializing: false }));
    definition.bases = bases;
    if (node.name) assign(node.name, single(definition), true);
    scoped(() => {
      definition.scope = scope;
      definition.instance = [];
      classMembers(node, definition);
    });
    return single(definition);
  }
  function fieldInitializer(member) {
    const value = visit(member.initializer);
    if (member.name.kind === K.PrivateIdentifier && member.initializer) privateWrite(member.name, value);
  }
  // REG-WASM-DERIVED (tests/validation/issue-10194-audit-gates.test.mjs):
  // new Derived() must observe Base.field=(m=ex.memory) before derived
  // fields. A default constructor forwards arguments, an explicit one
  // takes this path only when its super(...) expression executes.
  function initializeDerived(definition, args, site) {
    const caller = scope;
    scope = definition.scope;
    alternatives([...definition.bases].map(base => () => {
      if (base.instance) return initialize(base, args, site);
      if (base.node) return invoke(base, args, site);
      if (base === NULL) {
        mayThrow();
        state = null;
        return;
      }
      return unknownCall(args);
    }));
    if (state) for (const member of definition.instance) fieldInitializer(member);
    scope = caller;
    return single(ORDINARY);
  }
  function initialize(definition, args, site) {
    if (definition.initializing) return single(UNKNOWN);
    definition.initializing = true;
    const caller = scope;
    scope = definition.scope;
    if (!definition.bases) {
      for (const member of definition.instance) fieldInitializer(member);
    } else if (!definition.ctor) initializeDerived(definition, args, site);
    if (state && definition.ctor) invoke(definition.ctor, args, site);
    scope = caller;
    definition.initializing = false;
    return single(ORDINARY);
  }
  function classMembers(node, definition) {
    const fields = [];
    for (const member of node.members) {
      if (member.name?.kind === K.PrivateIdentifier) fields.push(binding(member.name, true));
    }
    const methods = [];
    for (const member of node.members) {
      if (isFunctionLike(member)) {
        const method = closureFor(member);
        methods.push(method);
        if (member.kind === K.Constructor) {
          definition.ctor = method;
          if (definition.bases) method.derived = definition;
        }
      } else if (member.kind === K.PropertyDeclaration) {
        if (member.modifiers?.some(mod => mod.kind === K.StaticKeyword)) fieldInitializer(member);
        else definition.instance.push(member);
      } else visit(member);
    }
    // REG-WASM-INSTANCE (tests/validation/issue-10194-audit-gates.test.mjs):
    // class C { field=(m=garden) } cannot clear m at definition. Inspect
    // deferred field code in isolation and apply writes at new C() only.
    run(state, () => { for (const member of definition.instance) fieldInitializer(member); });
    if (!fields.length) return;
    // REG-WASM-SWITCH / REG-WASM-PATTERN: tend(){this.#memory.grow()}
    // before a constructor assigning a known garden must pass, whereas a
    // constructor assigning a pages alias must be caught. Stabilize first.
    const outerHits = hits;
    let prior;
    do {
      hits = new Map();
      prior = fields.map(field => privateFields.get(field));
      for (const method of methods) run(state, () => invoke(method, []));
    } while (fields.some((field, i) => !same(privateFields.get(field), prior[i])));
    for (const [pos, key] of hits) outerHits.set(pos, key);
    hits = outerHits;
  }

  // REG-WASM-PATTERN: [m]=[ex.memory], ({m=ex.memory}={}) and
  // {['grow']:inc}=ex.memory must propagate or report the selected value.
  function assign(name, values, declaration = false, hoisted = false) {
    if (!state || !name) return;
    name = unwrap(name);
    if (name.kind === K.Identifier) {
      const id = binding(name, declaration, hoisted);
      // REG-WASM-FLOW: m=unknown() may preserve an alias. A definite
      // overwrite such as m=garden replaces it. An opaque memory parameter
      // can receive a WASM memory when called from outside this file.
      if (values.has(UNKNOWN) && !declaration) values = union(values, state.get(id));
      if ((values.has(UNKNOWN) || values.has(UNDEFINED)) && memoryNames.has(name.text)) {
        values = union(values, single(MEMORY));
      }
      state.set(id, values);
      return;
    }
    const field = memberKey(name);
    if (field?.kind === K.PrivateIdentifier) privateWrite(field, values);
    const array = name.kind === K.ArrayBindingPattern || name.kind === K.ArrayLiteralExpression;
    if (!array && name.kind !== K.ObjectBindingPattern && name.kind !== K.ObjectLiteralExpression) return;
    // REG-WASM-INVALID: const {key}=null must reach catch, never the
    // following assignment. Getters and iterators can also throw.
    mayThrow();
    if ([...values].every(value => value === NULL || value === UNDEFINED)) {
      state = null;
      return;
    }
    const taken = new Set();
    for (const [i, item] of (name.elements ?? name.properties).entries()) {
      if (item.kind === K.OmittedExpression) continue;
      if (item.dotDotDotToken || item.kind === K.SpreadElement || item.kind === K.SpreadAssignment) {
        const rest = new Map();
        for (const [key, selected] of slots(values, !array)) {
          if (array && key === '*') rest.set('*', selected);
          if (array && Number(key) >= i) rest.set(Number(key) - i, selected);
          if (!array && !taken.has(key)) rest.set(key, selected);
        }
        assign(item.name ?? item.expression, aggregate(item, rest, array), declaration, hoisted);
        continue;
      }
      const raw = item.propertyName ?? item.name;
      if (raw?.kind === K.ComputedPropertyName) visit(raw.expression);
      const key = literalKey(raw);
      let target = array ? item : item.name, fallback = item.objectAssignmentInitializer;
      if (item.kind === K.BindingElement) {
        target = item.name;
        fallback = item.initializer;
      } else if (item.kind === K.PropertyAssignment) target = item.initializer;
      if (target?.kind === K.BinaryExpression && target.operatorToken.kind === K.EqualsToken) {
        fallback = target.right;
        target = target.left;
      }
      const selected = property(values, array ? String(i) : key?.text);
      taken.add(key?.text);
      if (!array && key?.text === 'grow' && values.has(MEMORY)) mark(key);
      assign(target, defaulted(selected, fallback), declaration, hoisted);
    }
  }

  // REG-WASM-EXCEPT / REG-WASM-THROWN (tests/validation/issue-10194-audit-gates.test.mjs):
  // throw ex.memory must bind catch(pages) to that value. Intermediate
  // throwing states reach the handler independently of the normal exit.
  function visitTry(node) {
    handlers++;
    const paths = run(state, () => visit(node.tryBlock));
    handlers--;
    if (node.catchClause && paths.exits.has('throw')) {
      const thrown = paths.exits.get('throw');
      const values = thrown.get(RESULT);
      thrown.delete(RESULT);
      const caught = run(thrown, () => scoped(() => {
        assign(node.catchClause.variableDeclaration?.name, values, true);
        visit(node.catchClause.block);
      }));
      paths.exits.delete('throw');
      paths.state = join(paths.state, caught.state);
      for (const [kind, at] of caught.exits) paths.exits.set(kind, join(paths.exits.get(kind), at));
    }
    if (node.finallyBlock) {
      const finish = at => {
        const value = at?.get(RESULT);
        at?.delete(RESULT);
        const result = forward(run(at, () => visit(node.finallyBlock)));
        if (value) result?.set(RESULT, value);
        return result;
      };
      paths.state = finish(paths.state);
      for (const [kind, at] of paths.exits) paths.exits.set(kind, finish(at));
    }
    state = forward(paths);
  }

  // REG-WASM-LOOP (tests/validation/issue-10194-audit-gates.test.mjs):
  // while(flag){m.grow(1);m=n;n=ex.memory} needs more than one back edge.
  // Join until no binding gains another value. Run updates after the body.
  function loop(node) {
    const post = node.kind === K.DoStatement;
    const each = node.kind === K.ForInStatement || node.kind === K.ForOfStatement;
    const condition = node.kind === K.ForStatement ? node.condition : node.expression;
    const items = each ? visit(node.expression) : visit(node.initializer);
    const test = each ? undefined : truth(condition);
    if (!post && test === false) {
      visit(condition);
      return;
    }
    // REG-WASM-LABEL (tests/validation/issue-10194-audit-gates.test.mjs):
    // continue outer inside an inner loop must run outer's m=ex.memory update.
    const continues = ['continue'];
    for (let parent = node.parent; parent.kind === K.LabeledStatement; parent = parent.parent) {
      continues.push('continue:' + parent.label.text);
    }
    let header = state, done = null;
    while (header) {
      const body = run(header, () => {
        if (!post) {
          if (!each) visit(condition);
          if (each || (condition && test !== true)) done = join(done, state);
        }
        if (each) {
          const target = node.initializer.declarations?.[0]?.name ?? node.initializer;
          const selected = node.kind === K.ForOfStatement ? readSlot(union(...slots(items).values())) : single(ORDINARY);
          assign(target, selected.size ? selected : single(UNKNOWN), target !== node.initializer);
        }
        visit(node.statement);
      });
      done = join(done, body.exits.get('break'));
      state = join(forward(body, 'break', ...continues), ...continues.map(kind => body.exits.get(kind)));
      if (!state) break;
      visit(node.incrementor);
      if (post) {
        visit(condition);
        if (test !== true) done = join(done, state);
        if (test === false) break;
      }
      const next = join(header, state);
      if ([...next].every(([id, values]) => same(header.get(id), values))) break;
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
      if (stmt.kind === K.FunctionDeclaration && stmt.name) assign(stmt.name, single(closureFor(stmt)), true);
    }
    for (const stmt of list) visit(stmt);
  }

  function member(node) {
    const receiver = visit(node.expression);
    visit(node.argumentExpression);
    mayThrow();
    const key = memberKey(node);
    if (key?.kind === K.PrivateIdentifier) {
      const facts = privateFields.get(binding(key)) ?? single(UNKNOWN);
      return key.text === '#memory' && facts.has(UNKNOWN) ? union(facts, single(MEMORY)) : facts;
    }
    if (key?.text === 'grow' && receiver.has(MEMORY)) {
      let parent = node.parent;
      while (parent.kind === K.ParenthesizedExpression) parent = parent.parent;
      if (parent.kind !== K.TypeOfExpression) mark(key);
    }
    if (key?.text === 'prototype' && memberKey(node.expression)?.text === 'Memory' &&
        node.expression.expression.text === 'WebAssembly') return single(MEMORY);
    return property(receiver, key?.text);
  }

  function binary(node) {
    const op = node.operatorToken.kind;
    if (op === K.EqualsToken || logicalAssign.has(op)) {
      const target = unwrap(node.left);
      const key = memberKey(target);
      const receiver = key ? visit(target.expression) : null;
      if (key) visit(target.argumentExpression);
      const write = () => {
        // REG-WASM-PRIVATE: m=m.grow.bind(m) extracts before overwriting m.
        const values = visit(node.right);
        if (receiver && key.kind !== K.PrivateIdentifier) {
          mayThrow();
          for (const shape of receiver) {
            if (!shape.slots) continue;
            if (!shape.slots.has(key.text)) shape.slots.set(key.text, Symbol(key.text));
            // #10273: (flag ? a : b).memory = garden leaves one slot intact.
            // A unique receiver still gets a definite overwrite.
            const slot = shape.slots.get(key.text);
            state?.set(slot, receiver.size === 1 ? values : union(state.get(slot) ?? single(ABSENT), values));
          }
        } else assign(target, values);
        return values;
      };
      if (logicalAssign.has(op)) return branch(write, () => visit(target));
      return write();
    }
    const left = visit(node.left);
    if (logical.has(op)) {
      const test = truth(node.left);
      if (test !== undefined) {
        const kind = unwrap(node.left).kind;
        const right = op === K.AmpersandAmpersandToken ? test : op === K.BarBarToken ? !test :
          kind === K.NullKeyword || kind === K.VoidExpression;
        return right ? visit(node.right) : left;
      }
      return branch(() => visit(node.right), () => left);
    }
    const right = visit(node.right);
    if (op === K.CommaToken) return right;
    // REG-WASM-THROWN: 'x' in null and instanceof can throw before a
    // following m=garden. Snapshot after both operand side effects.
    if (op !== K.EqualsEqualsEqualsToken && op !== K.ExclamationEqualsEqualsToken) mayThrow();
    return single(ORDINARY);
  }

  function visit(node) {
    if (!node || !state) return single(UNDEFINED);
    return evaluate(node) ?? single(UNKNOWN);
  }
  function evaluate(node) {
    switch (node.kind) {
      case K.SourceFile: return scoped(() => statements(node.statements), true);
      case K.Block: return scoped(() => statements(node.statements));
      case K.TryStatement: return visitTry(node);
      case K.SwitchStatement: return scoped(() => visitSwitch(node));
      case K.ForStatement: case K.ForOfStatement: case K.ForInStatement:
      case K.WhileStatement: case K.DoStatement: return scoped(() => loop(node));
      case K.LabeledStatement: {
        // REG-WASM-LABEL: done:{break done;} ex.memory.grow(1) reaches
        // the following statement. Only this label consumes break done.
        const kind = 'break:' + node.label.text;
        const paths = run(state, () => visit(node.statement));
        state = join(forward(paths, kind), paths.exits.get(kind));
        return;
      }
      case K.BreakStatement: case K.ContinueStatement: {
        const kind = node.kind === K.BreakStatement ? 'break' : 'continue';
        edge(node.label ? kind + ':' + node.label.text : kind);
        state = null;
        return;
      }
      case K.ReturnStatement: case K.ThrowStatement: {
        const values = visit(node.expression);
        edge(node.kind === K.ThrowStatement ? 'throw' : 'return', state, values);
        state = null;
        return;
      }
      case K.IfStatement: case K.ConditionalExpression: {
        const condition = node.expression ?? node.condition;
        visit(condition);
        const test = truth(condition);
        const yes = node.thenStatement ?? node.whenTrue, no = node.elseStatement ?? node.whenFalse;
        if (test !== undefined) return visit(test ? yes : no);
        return branch(() => visit(yes), () => visit(no));
      }
      case K.CallExpression: case K.NewExpression: return call(node);
      case K.ClassDeclaration: case K.ClassExpression: return visitClass(node);
      case K.VariableDeclaration: {
        const hoisted = node.parent.kind === K.VariableDeclarationList && !(node.parent.flags & NodeFlags.BlockScoped);
        // REG-WASM-FLOW: var m=ex.memory; var m; does not overwrite m.
        if (hoisted && !node.initializer && node.name.kind === K.Identifier) {
          binding(node.name, true, true);
          return;
        }
        assign(node.name, visit(node.initializer), true, hoisted);
        return;
      }
      case K.Identifier:
        return state.get(binding(node)) ?? single(node.text === 'undefined' ? UNDEFINED : EXTERNAL);
      case K.PropertyAccessExpression: case K.ElementAccessExpression: return member(node);
      case K.ParenthesizedExpression: return visit(node.expression);
      case K.ObjectLiteralExpression: return objectLiteral(node);
      case K.ArrayLiteralExpression: return aggregate(node, sequenceEntries(sequence(node.elements, node)), true);
      case K.BinaryExpression: return binary(node);
      case K.VoidExpression: visit(node.expression); return single(UNDEFINED);
      case K.OmittedExpression: return single(UNDEFINED);
      case K.StringLiteral: case K.NumericLiteral: case K.TrueKeyword: case K.FalseKeyword:
      case K.NoSubstitutionTemplateLiteral: return single(INVALID_BASE);
      case K.NullKeyword: return single(NULL);
    }
    if (isFunctionLike(node)) return single(closureFor(node));
    node.forEachChild(child => { visit(child); });
    if (node.kind === K.AwaitExpression || node.kind === K.PrefixUnaryExpression ||
        node.kind === K.PostfixUnaryExpression || node.kind === K.SpreadElement ||
        node.kind === K.TaggedTemplateExpression) mayThrow();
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
