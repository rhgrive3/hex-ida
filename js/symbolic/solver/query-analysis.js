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

export function childExpressions(expr) {
  if (!expr || typeof expr !== 'object') return [];
  switch (expr.kind) {
    case EXPR_KIND.UNARY:
    case EXPR_KIND.EXTRACT:
    case EXPR_KIND.CAST: return [expr.arg];
    case EXPR_KIND.BINARY:
    case EXPR_KIND.COMPARE:
    case EXPR_KIND.CONCAT: return [expr.left, expr.right];
    case EXPR_KIND.CONNECTIVE: return Array.isArray(expr.args) ? expr.args : [];
    case EXPR_KIND.ITE: return [expr.cond, expr.thenExpr, expr.elseExpr];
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

export function sameSortExact(a, b) {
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

// Both collectors validate the same node shapes. Exhaustive collection keeps
// its own constant and branch checks and reports empty connectives as arity errors.
export function validateExprNode(expr, exhaustive = false) {
  if (!expr || typeof expr !== 'object' || !EXPR_KIND_SET.has(expr.kind)) return 'unsupported-expression-kind';
  if (!isBoolSort(expr.sort) && !isBvSort(expr.sort)) return 'invalid-expression-sort';
  switch (expr.kind) {
    case EXPR_KIND.CONST:
      if (exhaustive) {
        if (isBoolSort(expr.sort) && typeof expr.value !== 'boolean') return 'invalid-bool-constant';
        if (isBvSort(expr.sort)) {
          if (typeof expr.value !== 'bigint') return 'invalid-bv-constant';
          if (expr.value < 0n || expr.value >= 1n << BigInt(expr.sort.width)) return 'non-canonical-bv-constant';
        }
        return null;
      }
      if (isBoolSort(expr.sort)) return typeof expr.value === 'boolean' ? null : 'invalid-bool-constant';
      if (typeof expr.value !== 'bigint') return 'invalid-bv-constant';
      return expr.value >= 0n && expr.value < (1n << BigInt(expr.sort.width))
        ? null : 'non-canonical-bv-constant';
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
      if (expr.args.length === 0) return exhaustive ? 'invalid-connective-arity' : 'invalid-connective-expression';
      if (expr.op === BOOL_CONNECTIVE_OP.NOT && expr.args.length !== 1) return 'invalid-connective-arity';
      if (BINARY_CONNECTIVE_OPS.has(expr.op) && expr.args.length !== 2) return 'invalid-connective-arity';
      return null;
    }
    case EXPR_KIND.ITE:
      if (exhaustive) {
        return isBoolSort(expr.cond?.sort) && expr.thenExpr?.sort?.kind === expr.elseExpr?.sort?.kind &&
          ((isBoolSort(expr.thenExpr?.sort) && isBoolSort(expr.sort)) ||
            (isBvSort(expr.thenExpr?.sort) && isBvSort(expr.sort) && expr.thenExpr.sort.width === expr.elseExpr.sort.width && expr.sort.width === expr.thenExpr.sort.width))
          ? null : 'invalid-ite-expression';
      }
      if (!isBoolSort(expr.cond?.sort)) return 'invalid-ite-expression';
      if (isBoolSort(expr.sort)) return isBoolSort(expr.thenExpr?.sort) && isBoolSort(expr.elseExpr?.sort) ? null : 'invalid-ite-expression';
      return isBvSort(expr.sort) && isBvSort(expr.thenExpr?.sort) && isBvSort(expr.elseExpr?.sort) &&
        expr.sort.width === expr.thenExpr.sort.width && expr.sort.width === expr.elseExpr.sort.width ? null : 'invalid-ite-expression';
    case EXPR_KIND.EXTRACT:
      return isBvSort(expr.arg?.sort) && Number.isSafeInteger(expr.high) && Number.isSafeInteger(expr.low) && expr.low >= 0 && expr.high >= expr.low &&
        expr.high < expr.arg.sort.width && isBvSort(expr.sort) && expr.sort.width === expr.high - expr.low + 1 ? null : 'invalid-extract-expression';
    case EXPR_KIND.CONCAT:
      return isBvSort(expr.left?.sort) && isBvSort(expr.right?.sort) && isBvSort(expr.sort) &&
        expr.sort.width === expr.left.sort.width + expr.right.sort.width ? null : 'invalid-concat-expression';
    case EXPR_KIND.CAST:
      return CAST_OP_SET.has(expr.op) && isBvSort(expr.arg?.sort) && isBvSort(expr.sort) &&
        Number.isSafeInteger(expr.targetWidth) && expr.sort.width === expr.targetWidth &&
        ((expr.op === CAST_OP.TRUNC && expr.targetWidth < expr.arg.sort.width) ||
         (EXT_CAST_OPS.has(expr.op) && expr.targetWidth > expr.arg.sort.width)) ? null : 'invalid-cast-expression';
    default: return 'unsupported-expression-kind';
  }
}

export function analyzeSolverExpressions(expressions, { maxExprNodes = 100000, maxExprDepth = 1024 } = {}) {
  if (!Array.isArray(expressions)) return Object.freeze({ unsupportedReason: 'malformed-expression-roots', symbols: [], nodeCount: 0, maxDepth: 0, maxBvWidth: 0, traversalCount: 0 });
  const symbols = new Map();
  const colors = new WeakMap();
  const heights = new WeakMap();
  let nodeCount = 0;
  let maxDepth = 0;
  let maxBvWidth = 0;
  let traversalCount = 0;
  for (const root of expressions) {
    traversalCount++;
    if (traversalCount > maxExprNodes) return Object.freeze({ limitExceeded: true, depthExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
    if (!root || typeof root !== 'object') return Object.freeze({ unsupportedReason: 'malformed-expression-node', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
    if (colors.get(root) === 2) {
      const rootHeight = heights.get(root) || 1;
      maxDepth = Math.max(maxDepth, rootHeight);
      if (rootHeight > maxExprDepth) return Object.freeze({ depthExceeded: true, limitExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth: rootHeight, maxBvWidth, traversalCount });
      continue;
    }
    const stack = [{ node: root, entered: false, children: null, index: 0, childHeight: 0 }];
    while (stack.length) {
      if (stack.length > maxExprDepth) return Object.freeze({ depthExceeded: true, limitExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth: stack.length, maxBvWidth, traversalCount });
      maxDepth = Math.max(maxDepth, stack.length);
      const frame = stack[stack.length - 1];
      if (!frame.entered) {
        if (colors.get(frame.node) === 1) return Object.freeze({ unsupportedReason: 'cyclic-expression-dag', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
        if (colors.get(frame.node) === 2) {
          const height = heights.get(frame.node) || 1;
          const combinedDepth = stack.length - 1 + height;
          maxDepth = Math.max(maxDepth, combinedDepth);
          if (combinedDepth > maxExprDepth) return Object.freeze({ depthExceeded: true, limitExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth: combinedDepth, maxBvWidth, traversalCount });
          stack.pop();
          if (stack.length > 0) stack[stack.length - 1].childHeight = Math.max(stack[stack.length - 1].childHeight, height);
          continue;
        }
        colors.set(frame.node, 1);
        nodeCount++;
        if (nodeCount > maxExprNodes) return Object.freeze({ limitExceeded: true, depthExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
        const invalid = validateExprNode(frame.node);
        if (invalid) return Object.freeze({ unsupportedReason: invalid, symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
        if (isBvSort(frame.node.sort)) maxBvWidth = Math.max(maxBvWidth, frame.node.sort.width);
        if (frame.node.kind === EXPR_KIND.FRESH_SYMBOL) {
          const key = frame.node.symbolId ?? frame.node.name;
          if (typeof frame.node.name !== 'string' || !frame.node.name || typeof key !== 'string' || !key) {
            return Object.freeze({ unsupportedReason: 'malformed-symbol', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
          }
          const existing = symbols.get(key);
          if (existing && !sameSortExact(existing.sort, frame.node.sort)) {
            return Object.freeze({ unsupportedReason: 'symbol-sort-conflict', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
          }
          if (existing && existing.name !== frame.node.name) {
            return Object.freeze({ unsupportedReason: 'symbol-identity-conflict', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
          }
          symbols.set(key, Object.freeze({ key, name: frame.node.name, symbolId: key, sort: frame.node.sort }));
        }
        frame.children = childExpressions(frame.node);
        frame.entered = true;
      }
      if (frame.index < frame.children.length) {
        traversalCount++;
        if (traversalCount > maxExprNodes) return Object.freeze({ limitExceeded: true, depthExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
        const child = frame.children[frame.index++];
        if (!child || typeof child !== 'object') return Object.freeze({ unsupportedReason: 'malformed-expression-node', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
        if (frame.node.kind === EXPR_KIND.CONNECTIVE && !isBoolSort(child.sort)) {
          return Object.freeze({ unsupportedReason: 'invalid-connective-expression', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
        }
        if (colors.get(child) === 1) return Object.freeze({ unsupportedReason: 'cyclic-expression-dag', symbols: [], nodeCount, maxDepth, maxBvWidth, traversalCount });
        if (colors.get(child) === 2) {
          const childHeight = heights.get(child) || 1;
          const combinedDepth = stack.length + childHeight;
          maxDepth = Math.max(maxDepth, combinedDepth);
          if (combinedDepth > maxExprDepth) return Object.freeze({ depthExceeded: true, limitExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth: combinedDepth, maxBvWidth, traversalCount });
          frame.childHeight = Math.max(frame.childHeight, childHeight);
        } else {
          stack.push({ node: child, entered: false, children: null, index: 0, childHeight: 0 });
        }
        continue;
      }
      const height = frame.childHeight + 1;
      heights.set(frame.node, height);
      const combinedDepth = stack.length - 1 + height;
      maxDepth = Math.max(maxDepth, combinedDepth);
      if (combinedDepth > maxExprDepth) return Object.freeze({ depthExceeded: true, limitExceeded: false, unsupportedReason: null, symbols: [], nodeCount, maxDepth: combinedDepth, maxBvWidth, traversalCount });
      colors.set(frame.node, 2);
      stack.pop();
      if (stack.length > 0) stack[stack.length - 1].childHeight = Math.max(stack[stack.length - 1].childHeight, height);
    }
  }
  return Object.freeze({
    symbols: Object.freeze([...symbols.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))),
    nodeCount,
    maxDepth,
    maxBvWidth,
    traversalCount,
    unsupportedReason: null,
    limitExceeded: false,
    depthExceeded: false,
  });
}
