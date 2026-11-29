/**
 * Browser-safe exact Bool/BV backend.
 *
 * This is a real finite-domain decision procedure, not a mock: it enumerates
 * every assignment in the supported Bool/BV domain, evaluates Hex's own Expr
 * DAG, and returns a validated model for SAT. The finite scope is explicit;
 * queries outside it return RESOURCE_LIMIT/UNSUPPORTED and can never mint a
 * proof.
 */

import { stableDigest } from '../../core/identity/index.js';
import {
  EXPR_KIND,
  SORT_KIND,
  BV_UNARY_OP,
  BV_BINARY_OP,
  BV_COMPARE_OP,
  BOOL_CONNECTIVE_OP,
  CAST_OP,
  isBoolSort,
  isBvSort,
} from '../expr/kinds.js';
import { evaluateExpr, EVAL_STATUS } from '../expr/evaluate.js';
import { ownDataEntries } from '../expr/data-boundary.js';
import {
  QUERY_METADATA_MAX_DEPTH,
  QUERY_METADATA_MAX_NODES,
  validateVerificationQuery,
} from '../verify/query.js';
import { PROOF_AUTHORITY, SolverBackend } from './backend.js';
import { effectivePositiveSafeInteger, requirePositiveSafeInteger } from './limits.js';
import { validateExactModelBindings } from './model-boundary.js';
import { SOLVER_STATUS, createSolverResult } from './result.js';
import { SolverSession } from './session.js';

export const EXHAUSTIVE_BACKEND_ID = 'hex-exhaustive-bv';
export const EXHAUSTIVE_BACKEND_VERSION = '1.0.0';

function monotonicNow() {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

function scaledSnapshotBudget(value, multiplier, extra) {
  const ceiling = Number.MAX_SAFE_INTEGER;
  return value > Math.floor((ceiling - extra) / multiplier)
    ? ceiling
    : value * multiplier + extra;
}

function snapshotCanonicalQuery(query, maxExprNodes) {
  const maxNodes = scaledSnapshotBudget(maxExprNodes, 8, QUERY_METADATA_MAX_NODES + 64);
  const maxEdges = scaledSnapshotBudget(maxExprNodes, 16, QUERY_METADATA_MAX_NODES * 4 + 256);
  const maxDepth = scaledSnapshotBudget(maxExprNodes, 1, QUERY_METADATA_MAX_DEPTH + 16);
  const cloneContainer = value => Array.isArray(value)
    ? []
    : Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  const root = cloneContainer(query);
  const copies = new WeakMap([[query, root]]);
  const pending = [{ source: query, target: root, depth: 0 }];
  let nodeCount = 1;
  let edgeCount = 0;

  while (pending.length) {
    const frame = pending.pop();
    if (frame.depth > maxDepth) throw new RangeError('solver-query-snapshot-budget-exceeded');
    const entries = ownDataEntries(frame.source, Math.max(0, maxEdges - edgeCount));
    edgeCount += entries.length;
    if (edgeCount > maxEdges) throw new RangeError('solver-query-snapshot-budget-exceeded');

    for (const [key, value] of entries) {
      let snapshot = value;
      if (value && typeof value === 'object') {
        snapshot = copies.get(value);
        if (!snapshot) {
          if (nodeCount >= maxNodes) throw new RangeError('solver-query-snapshot-budget-exceeded');
          const depth = frame.depth + 1;
          if (depth > maxDepth) throw new RangeError('solver-query-snapshot-budget-exceeded');
          snapshot = cloneContainer(value);
          copies.set(value, snapshot);
          nodeCount++;
          pending.push({ source: value, target: snapshot, depth });
        }
      }
      Object.defineProperty(frame.target, key, {
        value: snapshot,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return root;
}

function childExpressions(expr) {
  if (!expr || typeof expr !== 'object') return [];
  switch (expr.kind) {
    case EXPR_KIND.UNARY: return [expr.arg];
    case EXPR_KIND.BINARY:
    case EXPR_KIND.COMPARE: return [expr.left, expr.right];
    case EXPR_KIND.CONNECTIVE: return Array.isArray(expr.args) ? expr.args : [];
    case EXPR_KIND.ITE: return [expr.cond, expr.thenExpr, expr.elseExpr];
    case EXPR_KIND.EXTRACT:
    case EXPR_KIND.CAST: return [expr.arg];
    case EXPR_KIND.CONCAT: return [expr.left, expr.right];
    default: return [];
  }
}

const EXPR_KIND_SET = new Set(Object.values(EXPR_KIND));
const BV_UNARY_OP_SET = new Set(Object.values(BV_UNARY_OP));
const BV_BINARY_OP_SET = new Set(Object.values(BV_BINARY_OP));
const BV_COMPARE_OP_SET = new Set(Object.values(BV_COMPARE_OP));
const BOOL_CONNECTIVE_OP_SET = new Set(Object.values(BOOL_CONNECTIVE_OP));
const BINARY_CONNECTIVE_OPS = new Set([BOOL_CONNECTIVE_OP.IMPLIES, BOOL_CONNECTIVE_OP.EQ, BOOL_CONNECTIVE_OP.NE]);
const CAST_OP_SET = new Set(Object.values(CAST_OP));
const EXT_CAST_OPS = new Set([CAST_OP.ZEXT, CAST_OP.SEXT]);

function sameSortExact(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === SORT_KIND.BV && a.width !== b.width) return false;
  const expectedKeys = a.kind === SORT_KIND.BV ? 2 : 1;
  if (Object.keys(a).length === expectedKeys && Object.keys(b).length === expectedKeys) return true;
  return stableDigest(a) === stableDigest(b);
}

function sameBvSort(left, right) {
  return isBvSort(left?.sort) && isBvSort(right?.sort) && left.sort.width === right.sort.width;
}

function validateExprNode(expr) {
  if (!expr || typeof expr !== 'object' || !EXPR_KIND_SET.has(expr.kind)) return 'unsupported-expression-kind';
  if (!isBoolSort(expr.sort) && !isBvSort(expr.sort)) return 'invalid-expression-sort';
  switch (expr.kind) {
    case EXPR_KIND.CONST:
      if (isBoolSort(expr.sort) && typeof expr.value !== 'boolean') return 'invalid-bool-constant';
      if (isBvSort(expr.sort)) {
        if (typeof expr.value !== 'bigint') return 'invalid-bv-constant';
        if (expr.value < 0n || expr.value >= 1n << BigInt(expr.sort.width)) return 'non-canonical-bv-constant';
      }
      return null;
    case EXPR_KIND.FRESH_SYMBOL:
      return typeof expr.name === 'string' && expr.name && typeof (expr.symbolId || expr.name) === 'string' ? null : 'malformed-symbol';
    case EXPR_KIND.UNKNOWN_SEMANTIC:
      return `unknown-semantic:${expr.reason || 'unspecified'}`;
    case EXPR_KIND.UNARY:
      return BV_UNARY_OP_SET.has(expr.op) && sameBvSort(expr, expr.arg) ? null : 'invalid-unary-expression';
    case EXPR_KIND.BINARY:
      return BV_BINARY_OP_SET.has(expr.op) && sameBvSort(expr.left, expr.right) && sameBvSort(expr, expr.left)
        ? null : 'invalid-binary-expression';
    case EXPR_KIND.COMPARE:
      return BV_COMPARE_OP_SET.has(expr.op) && isBoolSort(expr.sort) && sameBvSort(expr.left, expr.right)
        ? null : 'invalid-compare-expression';
    case EXPR_KIND.CONNECTIVE: {
      if (!BOOL_CONNECTIVE_OP_SET.has(expr.op) || !isBoolSort(expr.sort) || !Array.isArray(expr.args)) return 'invalid-connective-expression';
      if (expr.args.length === 0 || (expr.op === BOOL_CONNECTIVE_OP.NOT && expr.args.length !== 1) ||
          (BINARY_CONNECTIVE_OPS.has(expr.op) && expr.args.length !== 2)) return 'invalid-connective-arity';
      return null;
    }
    case EXPR_KIND.ITE:
      return isBoolSort(expr.cond?.sort) && expr.thenExpr?.sort?.kind === expr.elseExpr?.sort?.kind &&
        ((isBoolSort(expr.thenExpr?.sort) && isBoolSort(expr.sort)) ||
          (isBvSort(expr.thenExpr?.sort) && isBvSort(expr.sort) && expr.thenExpr.sort.width === expr.elseExpr.sort.width && expr.sort.width === expr.thenExpr.sort.width))
        ? null : 'invalid-ite-expression';
    case EXPR_KIND.EXTRACT:
      return isBvSort(expr.arg?.sort) && Number.isSafeInteger(expr.high) && Number.isSafeInteger(expr.low) &&
        expr.low >= 0 && expr.high >= expr.low && expr.high < expr.arg.sort.width && isBvSort(expr.sort) &&
        expr.sort.width === expr.high - expr.low + 1 ? null : 'invalid-extract-expression';
    case EXPR_KIND.CONCAT:
      return isBvSort(expr.left?.sort) && isBvSort(expr.right?.sort) && isBvSort(expr.sort) &&
        expr.sort.width === expr.left.sort.width + expr.right.sort.width ? null : 'invalid-concat-expression';
    case EXPR_KIND.CAST:
      return CAST_OP_SET.has(expr.op) && isBvSort(expr.arg?.sort) && isBvSort(expr.sort) &&
        Number.isSafeInteger(expr.targetWidth) && expr.sort.width === expr.targetWidth &&
        ((expr.op === CAST_OP.TRUNC && expr.targetWidth < expr.arg.sort.width) ||
          (EXT_CAST_OPS.has(expr.op) && expr.targetWidth > expr.arg.sort.width))
        ? null : 'invalid-cast-expression';
    default:
      return 'unsupported-expression-kind';
  }
}

export function collectSymbols(expressions, { maxExprNodes = 100000, maxExprDepth = 1024 } = {}) {
  requirePositiveSafeInteger(maxExprNodes, 'maxExprNodes');
  requirePositiveSafeInteger(maxExprDepth, 'maxExprDepth');
  const symbols = new Map();
  const colors = new WeakMap();
  const heights = new WeakMap();
  let nodeCount = 0;
  let maxBvWidth = 0;
  let unsupportedReason = null;
  let limitExceeded = false;
  let depthExceeded = false;
  let maxDepth = 0;
  let traversalCount = 0;
  for (const root of expressions) {
    traversalCount++;
    if (traversalCount > maxExprNodes) { limitExceeded = true; break; }
    if (limitExceeded || depthExceeded || unsupportedReason) break;
    if (!root || typeof root !== 'object') { unsupportedReason = 'malformed-expression-node'; break; }
    if (colors.get(root) === 2) continue;
    const stack = [{ expr: root, entered: false, children: null, index: 0, childHeight: 0 }];
    while (stack.length > 0 && !limitExceeded && !depthExceeded && !unsupportedReason) {
      const frame = stack[stack.length - 1];
      if (!frame.entered) {
        if (colors.get(frame.expr) === 1) { unsupportedReason = 'cyclic-expression-dag'; break; }
        if (colors.get(frame.expr) === 2) { stack.pop(); continue; }
        if (stack.length > maxExprDepth) { depthExceeded = true; break; }
        colors.set(frame.expr, 1);
        nodeCount++;
        if (nodeCount > maxExprNodes) { limitExceeded = true; break; }
        if (isBvSort(frame.expr.sort)) maxBvWidth = Math.max(maxBvWidth, frame.expr.sort.width);
        unsupportedReason = validateExprNode(frame.expr);
        if (unsupportedReason) break;
        if (frame.expr.kind === EXPR_KIND.FRESH_SYMBOL) {
          const key = String(frame.expr.symbolId || frame.expr.name || '');
          if (!key || !frame.expr.name) unsupportedReason = 'malformed-symbol';
          else {
            const existing = symbols.get(key);
            if (existing && !sameSortExact(existing.sort, frame.expr.sort)) unsupportedReason = 'symbol-sort-conflict';
            else if (existing && existing.name !== String(frame.expr.name)) unsupportedReason = 'symbol-identity-conflict';
            symbols.set(key, { key, name: String(frame.expr.name), symbolId: String(frame.expr.symbolId || key), sort: frame.expr.sort });
          }
        }
        frame.children = childExpressions(frame.expr);
        frame.entered = true;
      }
      if (frame.index < frame.children.length) {
        traversalCount++;
        if (traversalCount > maxExprNodes) { limitExceeded = true; break; }
        const child = frame.children[frame.index++];
        if (!child || typeof child !== 'object') { unsupportedReason = 'malformed-expression-node'; break; }
        if (frame.expr.kind === EXPR_KIND.CONNECTIVE && !isBoolSort(child.sort)) { unsupportedReason = 'invalid-connective-expression'; break; }
        if (colors.get(child) === 1) { unsupportedReason = 'cyclic-expression-dag'; break; }
        if (colors.get(child) === 2) {
          const childHeight = heights.get(child) || 1;
          const combinedDepth = stack.length + childHeight;
          maxDepth = Math.max(maxDepth, combinedDepth);
          if (combinedDepth > maxExprDepth) { depthExceeded = true; break; }
          frame.childHeight = Math.max(frame.childHeight, childHeight);
        } else stack.push({ expr: child, entered: false, children: null, index: 0, childHeight: 0 });
        continue;
      }
      const height = frame.childHeight + 1;
      heights.set(frame.expr, height);
      maxDepth = Math.max(maxDepth, stack.length - 1 + height);
      if (stack.length - 1 + height > maxExprDepth) { depthExceeded = true; break; }
      colors.set(frame.expr, 2);
      stack.pop();
      if (stack.length > 0) stack[stack.length - 1].childHeight = Math.max(stack[stack.length - 1].childHeight, height);
    }
  }
  return {
    symbols: [...symbols.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    nodeCount,
    maxBvWidth,
    unsupportedReason,
    limitExceeded,
    depthExceeded,
    maxDepth,
    traversalCount,
  };
}

function symbolConstantPair(left, right) {
  if (left?.kind === EXPR_KIND.FRESH_SYMBOL && right?.kind === EXPR_KIND.CONST) return [left, right];
  if (right?.kind === EXPR_KIND.FRESH_SYMBOL && left?.kind === EXPR_KIND.CONST) return [right, left];
  return null;
}

function deriveFixedBindings(constraints) {
  const fixed = new Map();
  for (const constraint of constraints) {
    if (constraint?.kind !== EXPR_KIND.COMPARE || constraint.op !== 'eq') continue;
    const pair = symbolConstantPair(constraint.left, constraint.right);
    if (!pair) continue;
    const [symbol, constant] = pair;
    const key = String(symbol.symbolId || symbol.name);
    const value = constant.value;
    if (fixed.has(key) && fixed.get(key) !== value) return { contradiction: true, fixed };
    fixed.set(key, value);
  }
  return { contradiction: false, fixed };
}

function assignmentModel(symbols, assignments) {
  // Solver binding identity is canonical symbolId. Keying the model by display
  // name lets one symbol's name collide with another symbol's symbolId, which
  // evaluateExpr() resolves id-first — an alias that let the exact backend
  // prove SAT formulas UNSAT. Symbols must stay independent bindings keyed by
  // symbolId only (name is presentation metadata, never a binding key).
  return Object.fromEntries(
    symbols.map((symbol) => [symbol.symbolId || symbol.name, assignments.get(symbol.key)]),
  );
}

function evaluateAll(query, model) {
  for (const constraint of query.constraints) {
    const result = evaluateExpr(constraint, model);
    if (result.status !== EVAL_STATUS.VALUE || result.sort?.kind !== SORT_KIND.BOOL || result.value !== true) return false;
  }
  if (query.assertion) {
    const result = evaluateExpr(query.assertion, model);
    if (result.status !== EVAL_STATUS.VALUE || result.sort?.kind !== SORT_KIND.BOOL || result.value !== true) return false;
  }
  return true;
}

function domainSize(symbol) {
  return symbol.sort.kind === SORT_KIND.BOOL ? 2n : 1n << BigInt(symbol.sort.width);
}

function domainValue(symbol, index) {
  if (symbol.sort.kind === SORT_KIND.BOOL) return index === 1n;
  return index;
}

class ExhaustiveSolverSession extends SolverSession {
  async _executeCheck(query, options = {}, token, signal) {
    const startedAt = Date.now();
    const timeoutBudget = Number.isFinite(options.timeoutMs) ? options.timeoutMs
      : Number.isFinite(this.options.timeoutMs) ? this.options.timeoutMs : 0;
    const deterministic = (options.deterministic !== undefined ? options.deterministic === true : this.options.deterministic === true) && timeoutBudget > 0;
    const deadline = !deterministic && timeoutBudget > 0 ? monotonicNow() + timeoutBudget : Infinity;
    const guard = () => signal?.aborted ? 'cancelled' : (!deterministic && monotonicNow() >= deadline) ? 'timeout' : null;
    let maxConstraints;
    let maxExprNodes;
    let maxExprDepth;
    let maxBvWidth;
    let maxAssignments;
    let yieldEvery;
    try {
      maxConstraints = effectivePositiveSafeInteger(options, 'maxConstraints', this.options.maxConstraints, this.backend.maxConstraints);
      maxExprNodes = effectivePositiveSafeInteger(options, 'maxExprNodes', this.options.maxExprNodes, this.backend.maxExprNodes);
      maxExprDepth = effectivePositiveSafeInteger(options, 'maxExprDepth', this.options.maxExprDepth, this.backend.maxExprDepth);
      maxBvWidth = effectivePositiveSafeInteger(options, 'maxBvWidth', this.options.maxBvWidth, this.backend.maxBvWidth);
      maxAssignments = effectivePositiveSafeInteger(options, 'maxAssignments', this.options.maxAssignments, this.backend.maxAssignments);
      yieldEvery = effectivePositiveSafeInteger(options, 'yieldEvery', this.options.yieldEvery, this.backend.yieldEvery);
    } catch (error) {
      return createSolverResult({ status: SOLVER_STATUS.INVALID_QUERY, reason: `invalid-budget:${error.message}`, backend: this.backend.id, backendVersion: this.backend.version, queryHash: null, lifecycle: { publishable: false } });
    }
    const queryValidation = validateVerificationQuery(query, { maxExprNodes, maxExprDepth });
    if (!queryValidation.valid) {
      return createSolverResult({
        status: queryValidation.limitExceeded ? SOLVER_STATUS.RESOURCE_LIMIT : SOLVER_STATUS.INVALID_QUERY,
        reason: queryValidation.reason,
        backend: this.backend.id,
        backendVersion: this.backend.version,
        queryHash: null,
        lifecycle: { budgetExceeded: queryValidation.limitExceeded === true, publishable: false },
      });
    }

    // Enumeration yields to the event loop, so keeping the caller's mutable
    // object would let its contents change after identity validation. Detach
    // only after the bounded validator has checked the source, then validate
    // the clone again before using it as the proof input.
    let querySnapshot;
    try {
      querySnapshot = snapshotCanonicalQuery(query, maxExprNodes);
    } catch (error) {
      const limitExceeded = error instanceof RangeError && error.message === 'solver-query-snapshot-budget-exceeded';
      return createSolverResult({
        status: limitExceeded ? SOLVER_STATUS.RESOURCE_LIMIT : SOLVER_STATUS.INVALID_QUERY,
        reason: limitExceeded ? 'solver-query-snapshot-budget-exceeded' : 'solver-query-snapshot-failed',
        backend: this.backend.id,
        backendVersion: this.backend.version,
        queryHash: null,
        lifecycle: { budgetExceeded: limitExceeded, publishable: false },
      });
    }
    const snapshotValidation = validateVerificationQuery(querySnapshot, { maxExprNodes, maxExprDepth });
    if (!snapshotValidation.valid || snapshotValidation.recomputedHash !== queryValidation.recomputedHash) {
      return createSolverResult({
        status: snapshotValidation.limitExceeded ? SOLVER_STATUS.RESOURCE_LIMIT : SOLVER_STATUS.INVALID_QUERY,
        reason: snapshotValidation.valid ? 'solver-query-snapshot-identity-mismatch' : snapshotValidation.reason,
        backend: this.backend.id,
        backendVersion: this.backend.version,
        queryHash: null,
        lifecycle: { budgetExceeded: snapshotValidation.limitExceeded === true, publishable: false },
      });
    }

    const constraints = Array.isArray(querySnapshot.constraints) ? querySnapshot.constraints : [];
    const expressions = [...constraints, ...(querySnapshot.assertion ? [querySnapshot.assertion] : [])];
    if (constraints.length > maxConstraints) {
      return createSolverResult({ status: SOLVER_STATUS.RESOURCE_LIMIT, reason: 'constraint-budget-exceeded', backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
    }

    const collected = collectSymbols(expressions, { maxExprNodes, maxExprDepth });
    if (collected.limitExceeded) {
      return createSolverResult({ status: SOLVER_STATUS.RESOURCE_LIMIT, reason: 'expression-node-budget-exceeded', backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
    }
    if (collected.depthExceeded) {
      return createSolverResult({ status: SOLVER_STATUS.RESOURCE_LIMIT, reason: 'expression-depth-budget-exceeded', backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash, lifecycle: { budgetExceeded: true, publishable: false } });
    }
    if (collected.unsupportedReason) {
      return createSolverResult({ status: SOLVER_STATUS.UNSUPPORTED, reason: collected.unsupportedReason, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
    }
    if (constraints.some((constraint) => constraint?.sort?.kind !== SORT_KIND.BOOL) ||
        (querySnapshot.assertion && querySnapshot.assertion.sort?.kind !== SORT_KIND.BOOL)) {
      return createSolverResult({ status: SOLVER_STATUS.UNSUPPORTED, reason: 'non-boolean-query-predicate', backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
    }

    if (collected.symbols.some((symbol) => symbol.sort.kind === SORT_KIND.BV && symbol.sort.width > maxBvWidth)) {
      return createSolverResult({ status: SOLVER_STATUS.UNSUPPORTED, reason: `bitvector-width-exceeds-${maxBvWidth}`, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
    }

    const preEnumerationStop = guard();
    if (preEnumerationStop === 'cancelled') return createSolverResult({ status: SOLVER_STATUS.CANCELLED, reason: 'provider-aborted', backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash, lifecycle: { cancelled: true, publishable: false } });
    if (preEnumerationStop === 'timeout') return createSolverResult({ status: SOLVER_STATUS.TIMEOUT, reason: 'enumeration-deadline-exceeded', backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash, lifecycle: { timedOut: true, publishable: false } });

    const derived = deriveFixedBindings(constraints);
    if (derived.contradiction) {
      return createSolverResult({ status: SOLVER_STATUS.UNSAT, stats: { solveTimeMs: Date.now() - startedAt, nodesEvaluated: 0 }, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
    }

    const assignments = new Map(derived.fixed);
    const freeSymbols = collected.symbols.filter((symbol) => !assignments.has(symbol.key));
    const maxAssignmentsBigInt = BigInt(maxAssignments);
    let totalAssignments = 1n;
    for (const symbol of freeSymbols) {
      totalAssignments *= domainSize(symbol);
      if (totalAssignments > maxAssignmentsBigInt) {
        return createSolverResult({ status: SOLVER_STATUS.RESOURCE_LIMIT, reason: 'assignment-budget-exceeded', stats: { solveTimeMs: Date.now() - startedAt, nodesEvaluated: 0 }, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
      }
    }

    let nodesEvaluated = 0;
    let found = null;
    const positions = freeSymbols.map(() => 0n);
    const sizes = freeSymbols.map(domainSize);
    for (const symbol of freeSymbols) assignments.set(symbol.key, domainValue(symbol, 0n));
    let outcome = 'continue';
    // Advance a mixed-radix counter in the same order as recursive enumeration.
    // Only the existing task-queue yield creates a Promise; one Promise per
    // valuation previously consumed much of the interactive proof deadline.
    while (true) {
      const stopped = guard();
      if (stopped) { outcome = stopped; break; }
      nodesEvaluated++;
      // Reuse the private environment. Only a SAT witness is materialized.
      if (evaluateAll(querySnapshot, assignments)) found = assignmentModel(collected.symbols, assignments);
      if (nodesEvaluated % yieldEvery === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      const afterEvaluation = guard();
      if (afterEvaluation) { outcome = afterEvaluation; break; }
      if (found) { outcome = 'found'; break; }
      let position = freeSymbols.length - 1;
      for (; position >= 0; position--) {
        const stopAdvance = guard();
        if (stopAdvance) { outcome = stopAdvance; break; }
        positions[position]++;
        if (positions[position] < sizes[position]) {
          assignments.set(freeSymbols[position].key, domainValue(freeSymbols[position], positions[position]));
          break;
        }
        positions[position] = 0n;
        assignments.set(freeSymbols[position].key, domainValue(freeSymbols[position], 0n));
      }
      if (outcome !== 'continue' || position < 0) break;
    }
    if (outcome === 'cancelled') {
      return createSolverResult({ status: SOLVER_STATUS.CANCELLED, reason: 'provider-aborted', backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash, lifecycle: { cancelled: true, publishable: false } });
    }
    if (outcome === 'timeout') {
      return createSolverResult({ status: SOLVER_STATUS.TIMEOUT, reason: 'internal-deadline-exceeded', stats: { solveTimeMs: Date.now() - startedAt, nodesEvaluated }, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash, lifecycle: { timedOut: true, publishable: false } });
    }
    const stats = { solveTimeMs: Date.now() - startedAt, nodesEvaluated };
    if (found) {
      const bindingValidation = validateExactModelBindings(collected.symbols, found);
      if (!bindingValidation.valid) return createSolverResult({ status: SOLVER_STATUS.PROVIDER_FAILURE, reason: bindingValidation.reason, stats, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash, lifecycle: { publishable: false } });
      return createSolverResult({ status: SOLVER_STATUS.SAT, model: found, stats, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
    }
    return createSolverResult({ status: SOLVER_STATUS.UNSAT, stats, backend: this.backend.id, backendVersion: this.backend.version, queryHash: querySnapshot.queryHash });
  }
}

export class ExhaustiveBvBackend extends SolverBackend {
  constructor(options = {}) {
    const id = options.id ?? EXHAUSTIVE_BACKEND_ID;
    const version = options.version ?? EXHAUSTIVE_BACKEND_VERSION;
    super({ id, version, proofAuthority: PROOF_AUTHORITY.EXACT, isRemote: false, isWasm: false, requiresCanonicalQueryIdentity: true });
    const value = (name, fallback) => Object.prototype.hasOwnProperty.call(options, name) ? options[name] : fallback;
    this.maxBvWidth = requirePositiveSafeInteger(value('maxBvWidth', 8), 'maxBvWidth');
    this.maxAssignments = requirePositiveSafeInteger(value('maxAssignments', 1 << 20), 'maxAssignments');
    this.maxConstraints = requirePositiveSafeInteger(value('maxConstraints', 4096), 'maxConstraints');
    this.maxExprNodes = requirePositiveSafeInteger(value('maxExprNodes', 100000), 'maxExprNodes');
    this.maxExprDepth = requirePositiveSafeInteger(value('maxExprDepth', 1024), 'maxExprDepth');
    this.yieldEvery = requirePositiveSafeInteger(value('yieldEvery', 4096), 'yieldEvery');
  }

  baseCapabilities() {
    return {
      ...super.baseCapabilities(),
      supportedSorts: ['bool', 'bv'],
      maxBvWidth: this.maxBvWidth,
      supportsIncremental: false,
      supportsCancellation: true,
      supportsModelExtraction: true,
      sessionReuseAfterTimeout: false,
      exactProofs: true,
      executionIsolation: 'caller-selected',
      memoryBudgetClass: 'measured-only',
      maxAssignments: this.maxAssignments,
      maxConstraints: this.maxConstraints,
      maxExprNodes: this.maxExprNodes,
      maxExprDepth: this.maxExprDepth,
      yieldEvery: this.yieldEvery,
    };
  }

  createSession(options = {}) {
    return new ExhaustiveSolverSession(this, {
      maxBvWidth: this.maxBvWidth,
      maxAssignments: this.maxAssignments,
      maxConstraints: this.maxConstraints,
      maxExprNodes: this.maxExprNodes,
      maxExprDepth: this.maxExprDepth,
      yieldEvery: this.yieldEvery,
      ...options,
    });
  }
}
