/**
 * js/symbolic/expr/serialize.js
 *
 * Deterministic canonical serialization and deserialization for Expr DAGs.
 * Enforces stable schema versions, sorted object keys, and exact BigInt hex representations.
 */

import {
  SORT_KIND,
  EXPR_KIND,
  boolSort,
  bvSort,
} from './kinds.js';
import {
  createBool,
  createBv,
  createFreshSymbol,
  restoreFreshSymbol,
  withSymbolAllocatorTransaction,
  createUnknownSemantic,
  createUnary,
  createBinary,
  createCompare,
  createConnective,
  createIte,
  createExtract,
  createConcat,
  createCast,
} from './factory.js';

export const EXPR_SCHEMA_VERSION = '1.0.0';
export const EXPR_DAG_VERSION = '1.0.0';

export function canonicalizeObject(obj) {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(canonicalizeObject);
  }
  const sorted = Object.create(null);
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = canonicalizeObject(obj[key]);
  }
  return sorted;
}

const MAX_EXPR_TO_PLAIN_NODES = 65536;

export function exprToPlain(node, _budget = { nodes: 0 }) {
  if (!node) return null;
  if (++_budget.nodes > MAX_EXPR_TO_PLAIN_NODES) {
    throw new RangeError(`exprToPlain: expression exceeds node budget (${MAX_EXPR_TO_PLAIN_NODES})`);
  }
  const base = {
    kind: node.kind,
    sort: node.sort.kind === SORT_KIND.BOOL ? { kind: 'bool' } : { kind: 'bv', width: node.sort.width },
  };

  switch (node.kind) {
    case EXPR_KIND.CONST:
      return {
        ...base,
        value: typeof node.value === 'bigint' ? `0x${node.value.toString(16)}` : node.value,
      };

    case EXPR_KIND.FRESH_SYMBOL:
      return {
        ...base,
        name: node.name,
        symbolId: node.symbolId,
        meta: node.meta && Object.keys(node.meta).length ? node.meta : undefined,
      };

    case EXPR_KIND.UNKNOWN_SEMANTIC:
      return {
        ...base,
        reason: node.reason,
        detail: node.detail ?? undefined,
      };

    case EXPR_KIND.UNARY:
      return {
        ...base,
        op: node.op,
        arg: exprToPlain(node.arg, _budget),
      };

    case EXPR_KIND.BINARY:
      return {
        ...base,
        op: node.op,
        left: exprToPlain(node.left, _budget),
        right: exprToPlain(node.right, _budget),
      };

    case EXPR_KIND.COMPARE:
      return {
        ...base,
        op: node.op,
        left: exprToPlain(node.left, _budget),
        right: exprToPlain(node.right, _budget),
      };

    case EXPR_KIND.CONNECTIVE:
      return {
        ...base,
        op: node.op,
        args: node.args.map((arg) => exprToPlain(arg, _budget)),
      };

    case EXPR_KIND.ITE:
      return {
        ...base,
        cond: exprToPlain(node.cond, _budget),
        thenExpr: exprToPlain(node.thenExpr, _budget),
        elseExpr: exprToPlain(node.elseExpr, _budget),
      };

    case EXPR_KIND.EXTRACT:
      return {
        ...base,
        high: node.high,
        low: node.low,
        arg: exprToPlain(node.arg, _budget),
      };

    case EXPR_KIND.CONCAT:
      return {
        ...base,
        left: exprToPlain(node.left, _budget),
        right: exprToPlain(node.right, _budget),
      };

    case EXPR_KIND.CAST:
      return {
        ...base,
        op: node.op,
        targetWidth: node.targetWidth,
        arg: exprToPlain(node.arg, _budget),
      };

    default:
      throw new TypeError(`exprToPlain: unknown node kind '${node.kind}'`);
  }
}

function sortFromPlain(plain) {
  const kind = plain?.sort?.kind;
  if (kind === 'bool') return boolSort();
  if (kind === 'bv') return bvSort(plain.sort.width);
  throw new TypeError(`sortFromPlain: unknown sort kind '${String(kind)}'`);
}

/*
 * A legacy blank/missing symbol id needs a new allocation, but a canonical id
 * may appear later in the same serialized tree. Reserve every canonical id
 * first so traversal order cannot mint a replacement that collides with an id
 * already present in the payload.
 */
function sortKey(sort) {
  return sort.kind === SORT_KIND.BOOL ? 'bool' : `bv:${sort.width}`;
}

/*
 * Fresh symbols bind to solver environments by symbolId, so one deserialize
 * operation must never produce two nodes sharing a symbolId with divergent
 * declarations. The same id may legitimately reappear (DAG sharing), but only
 * with an identical name and sort; anything else would split structural
 * identity from binding identity and is rejected as malformed.
 */
function assertConsistentFreshSymbolDeclaration(seen, plain) {
  const symbolId = typeof plain.symbolId === 'string' ? plain.symbolId : null;
  if (symbolId == null || symbolId.trim() === '') return;
  const declaration = { name: plain.name, sort: sortKey(sortFromPlain(plain)) };
  const existing = seen.get(symbolId);
  if (existing) {
    if (existing.name !== declaration.name || existing.sort !== declaration.sort) {
      throw new TypeError(
        `plainToExpr: conflicting fresh symbol declaration for symbolId '${symbolId}'`
        + ` (${existing.name}/${existing.sort} vs ${declaration.name}/${declaration.sort})`,
      );
    }
    return;
  }
  seen.set(symbolId, declaration);
}

// Deserialization is an untrusted-input boundary: the DAG walker must run
// inside an explicit depth/node budget instead of relying on the native call
// stack, so oversized inputs fail as domain errors rather than synchronous
// RangeErrors (#5489). #8753 extends the same authority to embedded payloads
// (unknown-semantic `detail`), hex scalar magnitudes, and falsy children,
// none of which were previously charged to the budget.
export const EXPR_DAG_MAX_DEPTH = 1024;
export const EXPR_DAG_MAX_NODES = 1_048_576;
export const EXPR_DAG_MAX_SCALAR_BYTES = 64 * 1024 * 1024;

function dagBudgetGuard(plain, depth, budget) {
  if (depth > EXPR_DAG_MAX_DEPTH) {
    throw new TypeError(`plainToExpr: expression DAG depth budget exceeded (>${EXPR_DAG_MAX_DEPTH})`);
  }
  budget.nodes += 1;
  if (budget.nodes > EXPR_DAG_MAX_NODES) {
    throw new TypeError(`plainToExpr: expression DAG node budget exceeded (>${EXPR_DAG_MAX_NODES})`);
  }
}

function chargeScalarBytes(budget, size) {
  budget.bytes += size;
  if (budget.bytes > EXPR_DAG_MAX_SCALAR_BYTES) {
    throw new TypeError(`plainToExpr: expression DAG scalar byte budget exceeded (>${EXPR_DAG_MAX_SCALAR_BYTES})`);
  }
}

// A canonical width-N BV literal never needs more than ceil(N/4) hex digits,
// so an over-long digit run is provably non-canonical and must be rejected
// before any BigInt conversion (which is superlinear in digit count).
function maxCanonicalHexDigits(width) {
  return Math.ceil(width / 4);
}

function hexPreview(value) {
  if (typeof value !== 'string') return String(value);
  if (value.length <= 72) return JSON.stringify(value);
  return `"${value.slice(0, 64)}…(${value.length} hex characters)"`;
}

// `detail` is caller-controlled payload that later becomes JSON.stringify's
// recursion input; admit it iteratively under the same depth/node/byte
// budgets instead of letting an embedded object bypass them.
function admitDetailPayload(detail, budget) {
  if (detail == null) return detail;
  if (typeof detail === 'string') {
    chargeScalarBytes(budget, detail.length);
    return detail;
  }
  if (typeof detail !== 'object') return detail;
  const active = new Set();
  const walk = (value, depth) => {
    dagBudgetGuard(value, depth, budget);
    if (typeof value === 'string') {
      chargeScalarBytes(budget, value.length);
      return value;
    }
    if (!value || typeof value !== 'object') return value;
    if (active.has(value)) throw new TypeError('deserializeExprDag: circular detail payload');
    active.add(value);
    try {
      if (Array.isArray(value)) {
        const out = [];
        for (let i = 0; i < value.length; i += 1) {
          const desc = Object.getOwnPropertyDescriptor(value, i);
          if (desc && (desc.get || desc.set)) throw new TypeError('deserializeExprDag: accessor property not allowed in detail payload');
          out.push(walk(desc ? desc.value : undefined, depth + 1));
        }
        return out;
      }
      const out = {};
      for (const key of Object.keys(value)) {
        chargeScalarBytes(budget, key.length);
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || desc.get || desc.set) throw new TypeError('deserializeExprDag: accessor property not allowed in detail payload');
        Object.defineProperty(out, key, { value: walk(desc.value, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      active.delete(value);
    }
  };
  return walk(detail, 1);
}

function reserveCanonicalFreshSymbolIds(plain, seen = new Map(), depth = 0, budget = { nodes: 0, bytes: 0 }) {
  // Falsy child slots count as traversal work too (#8753): charge before the
  // early return so an oversized null/undefined array cannot be walked for
  // free in this pass either.
  dagBudgetGuard(plain, depth, budget);
  if (!plain || typeof plain !== 'object') return;
  switch (plain.kind) {
    case EXPR_KIND.FRESH_SYMBOL:
      assertConsistentFreshSymbolDeclaration(seen, plain);
      if (typeof plain.symbolId === 'string' && plain.symbolId.trim() !== '') {
        restoreFreshSymbol(sortFromPlain(plain), plain.name, plain.symbolId, plain.meta || {});
      }
      return;
    case EXPR_KIND.UNARY:
    case EXPR_KIND.EXTRACT:
    case EXPR_KIND.CAST:
      reserveCanonicalFreshSymbolIds(plain.arg, seen, depth + 1, budget);
      return;
    case EXPR_KIND.BINARY:
    case EXPR_KIND.COMPARE:
    case EXPR_KIND.CONCAT:
      reserveCanonicalFreshSymbolIds(plain.left, seen, depth + 1, budget);
      reserveCanonicalFreshSymbolIds(plain.right, seen, depth + 1, budget);
      return;
    case EXPR_KIND.CONNECTIVE:
      for (const arg of plain.args || []) reserveCanonicalFreshSymbolIds(arg, seen, depth + 1, budget);
      return;
    case EXPR_KIND.ITE:
      reserveCanonicalFreshSymbolIds(plain.cond, seen, depth + 1, budget);
      reserveCanonicalFreshSymbolIds(plain.thenExpr, seen, depth + 1, budget);
      reserveCanonicalFreshSymbolIds(plain.elseExpr, seen, depth + 1, budget);
      return;
    default:
      return;
  }
}

function plainNodeToExpr(plain, depth = 0, budget = { nodes: 0, bytes: 0 }) {
  // Falsy children are still serialized input work: charge them to the node
  // budget before short-circuiting so an oversized array cannot be walked
  // without the documented budget error (#8753).
  dagBudgetGuard(plain, depth, budget);
  if (!plain) return null;
  const sort = sortFromPlain(plain);

  switch (plain.kind) {
    case EXPR_KIND.CONST:
      if (sort.kind === SORT_KIND.BOOL) {
        if (typeof plain.value !== 'boolean') {
          throw new TypeError(`deserializeExprDag: Bool const value must be a boolean, got ${typeof plain.value}`);
        }
        return createBool(plain.value);
      }
      if (typeof plain.value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(plain.value)) {
        throw new TypeError(`deserializeExprDag: BV const value must be a canonical hex string starting with 0x, got ${hexPreview(plain.value)}`);
      }
      if (plain.value.length - 2 > maxCanonicalHexDigits(sort.width)) {
        throw new TypeError(`deserializeExprDag: BV const value must be a canonical hex string starting with 0x, got ${hexPreview(plain.value)}`);
      }
      {
        chargeScalarBytes(budget, plain.value.length);
        const value = createBv(sort.width, BigInt(plain.value));
        if (plain.value !== `0x${value.value.toString(16)}`) {
          throw new TypeError(`deserializeExprDag: BV const value must be a canonical hex string starting with 0x, got ${hexPreview(plain.value)}`);
        }
        return value;
      }

    case EXPR_KIND.FRESH_SYMBOL: {
      if (typeof plain.name === 'string') chargeScalarBytes(budget, plain.name.length);
      if (typeof plain.symbolId === 'string') chargeScalarBytes(budget, plain.symbolId.length);
      let safeMeta = {};
      if (plain.meta !== undefined && plain.meta !== null) {
        if (typeof plain.meta !== 'object' || Array.isArray(plain.meta)) {
          throw new TypeError('plainToExpr: fresh symbol meta must be a plain object when present');
        }
        safeMeta = admitDetailPayload(plain.meta, budget);
      }
      // Restore the saved canonical symbolId. Discarding a present malformed ID
      // would silently rebind the serialized symbol to a fresh identity. Only
      // legacy payloads where the ID is missing or a blank string may allocate
      // a replacement.
      if (plain.symbolId == null && !Object.prototype.hasOwnProperty.call(plain, 'symbolId')) {
        return createFreshSymbol(sort, plain.name, safeMeta);
      }
      if (typeof plain.symbolId === 'string' && plain.symbolId.trim() === '') {
        return createFreshSymbol(sort, plain.name, safeMeta);
      }
      if (typeof plain.symbolId !== 'string') {
        throw new TypeError('plainToExpr: fresh symbolId must be a string when present');
      }
      return restoreFreshSymbol(sort, plain.name, plain.symbolId, safeMeta);
    }

    case EXPR_KIND.UNKNOWN_SEMANTIC: {
      if (typeof plain.reason === 'string') chargeScalarBytes(budget, plain.reason.length);
      const safeDetail = admitDetailPayload(plain.detail, budget);
      return createUnknownSemantic(sort, plain.reason, safeDetail);
    }

    case EXPR_KIND.UNARY:
      return createUnary(plain.op, plainNodeToExpr(plain.arg, depth + 1, budget));

    case EXPR_KIND.BINARY:
      return createBinary(plain.op, plainNodeToExpr(plain.left, depth + 1, budget), plainNodeToExpr(plain.right, depth + 1, budget));

    case EXPR_KIND.COMPARE:
      return createCompare(plain.op, plainNodeToExpr(plain.left, depth + 1, budget), plainNodeToExpr(plain.right, depth + 1, budget));

    case EXPR_KIND.CONNECTIVE:
      return createConnective(plain.op, plain.args.map((arg) => plainNodeToExpr(arg, depth + 1, budget)));

    case EXPR_KIND.ITE:
      return createIte(plainNodeToExpr(plain.cond, depth + 1, budget), plainNodeToExpr(plain.thenExpr, depth + 1, budget), plainNodeToExpr(plain.elseExpr, depth + 1, budget));

    case EXPR_KIND.EXTRACT:
      return createExtract(plainNodeToExpr(plain.arg, depth + 1, budget), plain.high, plain.low);

    case EXPR_KIND.CONCAT:
      return createConcat(plainNodeToExpr(plain.left, depth + 1, budget), plainNodeToExpr(plain.right, depth + 1, budget));

    case EXPR_KIND.CAST:
      return createCast(plain.op, plainNodeToExpr(plain.arg, depth + 1, budget), plain.targetWidth);

    default:
      throw new TypeError(`plainToExpr: unknown plain node kind '${plain.kind}'`);
  }
}

export function plainToExpr(plain) {
  // The reservation and materialization passes both mint/advance global fresh
  // symbol ids, so run them as one allocator transaction: a throw from either
  // pass must roll the counter back and cannot deplete the id space (#5149).
  return withSymbolAllocatorTransaction(() => {
    // The symbol-reservation pass and materialization pass are two traversals of
    // the same logical DAG. Keep independent work counters so the public node
    // budget describes input nodes rather than being consumed twice (#5489).
    const reserveBudget = { nodes: 0, bytes: 0 };
    reserveCanonicalFreshSymbolIds(plain, new Map(), 0, reserveBudget);
    const materializeBudget = { nodes: 0, bytes: 0 };
    return plainNodeToExpr(plain, 0, materializeBudget);
  });
}

export function serializeExprDag(node, options = {}) {
  const payload = {
    schemaVersion: EXPR_SCHEMA_VERSION,
    expressionDagVersion: EXPR_DAG_VERSION,
    metadata: options.metadata || {},
    root: exprToPlain(node),
  };
  const canonical = canonicalizeObject(payload);
  return JSON.stringify(canonical);
}

// Iterative pre-parse scan: the native JSON parser itself recurses per
// nesting level, so a deeply nested JSON text would throw a raw RangeError
// from inside JSON.parse before the DAG budget guard can reject it (#5489).
function assertExprDagJsonDepthBudget(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') {
      depth += 1;
      if (depth > EXPR_DAG_MAX_DEPTH) {
        throw new TypeError(`deserializeExprDag: expression DAG JSON depth budget exceeded (>${EXPR_DAG_MAX_DEPTH})`);
      }
    } else if (char === '}' || char === ']') depth -= 1;
  }
}

export function deserializeExprDag(jsonOrObject) {
  if (typeof jsonOrObject === 'string') {
    assertExprDagJsonDepthBudget(jsonOrObject);
  }
  const obj = typeof jsonOrObject === 'string' ? JSON.parse(jsonOrObject) : jsonOrObject;
  if (!obj || typeof obj !== 'object') {
    throw new TypeError('deserializeExprDag: input must be a valid serialized DAG object or JSON');
  }
  if (obj.schemaVersion !== EXPR_SCHEMA_VERSION) {
    throw new Error(`deserializeExprDag: incompatible schema version ${obj.schemaVersion}, expected ${EXPR_SCHEMA_VERSION}`);
  }
  if (obj.expressionDagVersion !== EXPR_DAG_VERSION) {
    throw new Error(`deserializeExprDag: incompatible expression DAG version ${obj.expressionDagVersion}, expected ${EXPR_DAG_VERSION}`);
  }
  return plainToExpr(obj.root);
}
