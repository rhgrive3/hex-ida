/**
 * js/symbolic/verify/equivalence.js
 *
 * Bounded Equivalence Verification over Semantic IR slices.
 * Verifies whether two code paths / functions / transformations produce
 * identical observable outputs and memory states under declared preconditions.
 * Strictly prevents vacuous proofs and requires memory/effect dimension completeness.
 */

import {
  EXPR_KIND,
  bvSort,
  boolSort,
  BV_COMPARE_OP,
  BOOL_CONNECTIVE_OP,
} from '../expr/kinds.js';
import {
  createBool,
  createBinary,
  createCompare,
  createConnective,
} from '../expr/factory.js';
import { computeStructuralHash } from '../expr/hash.js';
import {
  TRANSLATION_STATUS,
  COMPLETENESS_STATUS,
  createCompleteness,
} from '../translate/support-matrix.js';
import { translateSemanticIR } from '../translate/semantic-ir.js';
import { isValidSolverResult, SOLVER_STATUS } from '../solver/result.js';
import {
  VERIFICATION_QUERY_KIND,
  CLAIM_KIND,
  VERDICT,
  createVerificationQuery,
} from './query.js';
import { validateSatModel } from './validate-model.js';
import { checkProofEligibility } from './eligibility.js';
import { checkPreconditionsConsistency } from './preconditions.js';
import { createSymbolicEvidence } from '../evidence/symbolic-evidence.js';
import { ownDataEntries } from '../expr/data-boundary.js';

function collectFreshSymbols(root, out = [], seen = new Set()) {
  if (!root || typeof root !== 'object') return out;
  const stack = [root];
  while (stack.length > 0) {
    const expr = stack.pop();
    if (!expr || typeof expr !== 'object' || seen.has(expr)) continue;
    seen.add(expr);
    if (expr.kind === EXPR_KIND.FRESH_SYMBOL) out.push(expr);
    if (expr.kind === EXPR_KIND.UNARY || expr.kind === EXPR_KIND.EXTRACT || expr.kind === EXPR_KIND.CAST) {
      stack.push(expr.arg);
    } else if (expr.kind === EXPR_KIND.BINARY || expr.kind === EXPR_KIND.COMPARE || expr.kind === EXPR_KIND.CONCAT) {
      stack.push(expr.right, expr.left);
    } else if (expr.kind === EXPR_KIND.CONNECTIVE) {
      const args = expr.args || [];
      for (let i = args.length - 1; i >= 0; i--) stack.push(args[i]);
    } else if (expr.kind === EXPR_KIND.ITE) {
      stack.push(expr.elseExpr, expr.thenExpr, expr.cond);
    }
  }
  return out;
}

function resolveSymbol(symbols, key) {
  if (!key) return null;
  return symbols.find((symbol) => symbol === key || symbol.symbolId === String(key) || symbol.name === String(key)) || null;
}

function replaceSymbols(root, replacements, seen = new Map()) {
  if (!root || typeof root !== 'object') return root;
  const stack = [[root, false]];
  while (stack.length > 0) {
    const [expr, expanded] = stack.pop();
    if (!expr || typeof expr !== 'object' || seen.has(expr)) continue;
    if (expr.kind === EXPR_KIND.FRESH_SYMBOL) {
      seen.set(expr, replacements.get(expr) || expr);
      continue;
    }
    if (!expanded) {
      stack.push([expr, true]);
      if (expr.kind === EXPR_KIND.UNARY || expr.kind === EXPR_KIND.EXTRACT || expr.kind === EXPR_KIND.CAST) {
        if (expr.arg && typeof expr.arg === 'object' && !seen.has(expr.arg)) stack.push([expr.arg, false]);
      } else if (expr.kind === EXPR_KIND.BINARY || expr.kind === EXPR_KIND.COMPARE || expr.kind === EXPR_KIND.CONCAT) {
        if (expr.right && typeof expr.right === 'object' && !seen.has(expr.right)) stack.push([expr.right, false]);
        if (expr.left && typeof expr.left === 'object' && !seen.has(expr.left)) stack.push([expr.left, false]);
      } else if (expr.kind === EXPR_KIND.CONNECTIVE) {
        const args = expr.args || [];
        for (let i = args.length - 1; i >= 0; i--) {
          if (args[i] && typeof args[i] === 'object' && !seen.has(args[i])) stack.push([args[i], false]);
        }
      } else if (expr.kind === EXPR_KIND.ITE) {
        if (expr.elseExpr && typeof expr.elseExpr === 'object' && !seen.has(expr.elseExpr)) stack.push([expr.elseExpr, false]);
        if (expr.thenExpr && typeof expr.thenExpr === 'object' && !seen.has(expr.thenExpr)) stack.push([expr.thenExpr, false]);
        if (expr.cond && typeof expr.cond === 'object' && !seen.has(expr.cond)) stack.push([expr.cond, false]);
      }
      continue;
    }
    const resolve = (child) => (child && typeof child === 'object' && seen.has(child) ? seen.get(child) : child);
    const children = {};
    if (expr.kind === EXPR_KIND.UNARY || expr.kind === EXPR_KIND.EXTRACT || expr.kind === EXPR_KIND.CAST) {
      children.arg = resolve(expr.arg);
    } else if (expr.kind === EXPR_KIND.BINARY || expr.kind === EXPR_KIND.COMPARE || expr.kind === EXPR_KIND.CONCAT) {
      children.left = resolve(expr.left);
      children.right = resolve(expr.right);
    } else if (expr.kind === EXPR_KIND.CONNECTIVE) {
      children.args = Object.freeze((expr.args || []).map(resolve));
    } else if (expr.kind === EXPR_KIND.ITE) {
      children.cond = resolve(expr.cond);
      children.thenExpr = resolve(expr.thenExpr);
      children.elseExpr = resolve(expr.elseExpr);
    }
    seen.set(expr, Object.keys(children).length === 0 ? expr : Object.freeze({ ...expr, ...children }));
  }
  return seen.get(root) ?? root;
}

function correspondAfterSymbols(beforeExpr, afterExpr, correspondence = {}) {
  const beforeSymbols = collectFreshSymbols(beforeExpr);
  const afterSymbols = collectFreshSymbols(afterExpr);
  const replacements = new Map();
  for (const symbol of afterSymbols) if (beforeSymbols.includes(symbol)) replacements.set(symbol, symbol);

  const addPair = (afterKey, beforeKey) => {
    const after = resolveSymbol(afterSymbols, afterKey);
    const before = resolveSymbol(beforeSymbols, beforeKey);
    if (after && before && after.sort.kind === before.sort.kind && after.sort.width === before.sort.width) replacements.set(after, before);
  };
  for (const pair of Array.isArray(correspondence.inputs) ? correspondence.inputs : []) {
    addPair(pair?.after ?? pair?.afterSymbol ?? pair?.afterName, pair?.before ?? pair?.beforeSymbol ?? pair?.beforeName);
  }
  for (const [afterKey, beforeKey] of Object.entries(correspondence.symbols || {})) addPair(afterKey, beforeKey);

  const beforeArgs = correspondence.beforeArgs || {};
  const afterArgs = correspondence.afterArgs || {};
  for (const [index, beforeKey] of Object.entries(beforeArgs)) {
    if (afterArgs[index] !== undefined) addPair(afterArgs[index], beforeKey);
  }

  const unresolved = afterSymbols.filter((symbol) => !replacements.has(symbol));
  if (unresolved.length > 0) {
    return { ok: false, reason: 'missing-input-state-correspondence', symbols: unresolved.map((symbol) => symbol.name) };
  }
  return { ok: true, expression: replaceSymbols(afterExpr, replacements), replacements };
}

function memoryRegionIdentitySnapshot(memoryRegions) {
  if (!Array.isArray(memoryRegions)) return memoryRegions;
  ownDataEntries(memoryRegions, 4096);
  return Object.freeze(memoryRegions.map(region => {
    if (region == null || typeof region !== 'object' || Array.isArray(region)) return region;
    const normalized = Object.create(null);
    for (const [key, value] of ownDataEntries(region, 64)) {
      normalized[key] = typeof value === 'bigint'
        ? Object.freeze({ scalarType:'bigint', decimal:value.toString() }) : value;
    }
    return Object.freeze(normalized);
  }));
}

export async function verifyBoundedEquivalence({
  beforeIr = null,
  afterIr = null,
  beforeTarget = null,
  afterTarget = null,
  correspondence = {},
  preconditions = null,
  memoryRegions = [],
  backend = null,
  session = null,
  options = {},
} = {}) {
  if (!beforeTarget || !afterTarget) {
    throw new TypeError('verifyBoundedEquivalence: beforeTarget and afterTarget are required');
  }

  const ownsSession = !session && Boolean(backend);
  const activeSession = session || (backend ? backend.createSession(options) : null);
  if (!activeSession || typeof activeSession.check !== 'function') {
    if (ownsSession) {
      try { await activeSession?.dispose?.(); } catch { /* best effort */ }
    }
    throw new TypeError('verifyBoundedEquivalence: a valid backend or session is required');
  }

  try {

  // 1. Translate beforeTarget and afterTarget into Expr DAG
  let beforeExpr = null;
  let beforeTrans = null;
  if (beforeTarget.kind && beforeTarget.sort) {
    beforeExpr = beforeTarget;
    beforeTrans = {
      status: TRANSLATION_STATUS.EXACT,
      expression: beforeExpr,
      assumptions: [],
      unsupportedEntities: [],
      semanticUnknowns: 0,
      completeness: createCompleteness(),
      originMap: {},
    };
  } else {
    beforeTrans = translateSemanticIR(beforeTarget, {
      ir: beforeIr,
      symbolicArgs: correspondence.beforeArgs || {},
      ...options,
    });
    beforeExpr = beforeTrans.expression;
  }

  let afterExpr = null;
  let afterTrans = null;
  if (afterTarget.kind && afterTarget.sort) {
    afterExpr = afterTarget;
    afterTrans = {
      status: TRANSLATION_STATUS.EXACT,
      expression: afterExpr,
      assumptions: [],
      unsupportedEntities: [],
      semanticUnknowns: 0,
      completeness: createCompleteness(),
      originMap: {},
    };
  } else {
    afterTrans = translateSemanticIR(afterTarget, {
      ir: afterIr,
      symbolicArgs: correspondence.afterArgs || {},
      ...options,
    });
    afterExpr = afterTrans.expression;
  }

  const combinedAssumptions = [
    ...(beforeTrans?.assumptions || []),
    ...(afterTrans?.assumptions || []),
  ];
  const combinedUnsupported = [
    ...(beforeTrans?.unsupportedEntities || []),
    ...(afterTrans?.unsupportedEntities || []),
  ];
  const combinedUnknowns =
    (beforeTrans?.semanticUnknowns || 0) + (afterTrans?.semanticUnknowns || 0);

  if (!beforeExpr || !afterExpr) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind: CLAIM_KIND.EQUIVALENT,
      reasonCode: 'translation-failed',
      proofStatement: 'One or both equivalence targets could not be translated into symbolic expressions',
      solverStatus: SOLVER_STATUS.UNSUPPORTED,
      assumptions: Object.freeze(combinedAssumptions),
      completeness: createCompleteness({ translation: COMPLETENESS_STATUS.UNSUPPORTED }),
      queryHash: null,
      query: null,
      solverResult: null,
      evidence: null,
    });
  }

  // Sort mismatch is a query incompatibility, never a witnessed refutation.
  // Check preconditions first so contradictory conditions cannot bypass the
  // vacuous-proof guard (#6092).
  if (beforeExpr.sort.kind !== afterExpr.sort.kind || (beforeExpr.sort.width ?? null) !== (afterExpr.sort.width ?? null)) {
    let sortPreconditionExpr = null;
    if (preconditions != null) {
      if (Array.isArray(preconditions)) {
        const normalized = [];
        for (const item of preconditions) {
          if (item && item.kind && item.sort) {
            normalized.push(item);
          } else {
            const itemTrans = translateSemanticIR(item, { ir: beforeIr, symbolicArgs: /** @type {any} */ (correspondence).beforeArgs || /** @type {any} */ (options).symbolicArgs || {}, ...options });
            if (!itemTrans.expression) {
              return Object.freeze({
                verdict: VERDICT.UNKNOWN,
                claimKind: CLAIM_KIND.EQUIVALENT,
                reasonCode: 'precondition-translation-failed',
                proofStatement: 'Preconditions could not be translated into symbolic expression',
                solverStatus: SOLVER_STATUS.UNSUPPORTED,
                assumptions: Object.freeze([...combinedAssumptions, ...(itemTrans.assumptions || [])]),
                completeness: createCompleteness({ translation: COMPLETENESS_STATUS.UNSUPPORTED }),
                queryHash: null,
                query: null,
                solverResult: null,
                evidence: null,
              });
            }
            normalized.push(itemTrans.expression);
          }
        }
        sortPreconditionExpr = normalized;
      } else if (preconditions.kind && preconditions.sort) {
        sortPreconditionExpr = preconditions;
      } else {
        const sortPreconditionTrans = translateSemanticIR(preconditions, { ir: beforeIr, symbolicArgs: /** @type {any} */ (correspondence).beforeArgs || /** @type {any} */ (options).symbolicArgs || {}, ...options });
        if (!sortPreconditionTrans.expression) {
          return Object.freeze({
            verdict: VERDICT.UNKNOWN,
            claimKind: CLAIM_KIND.EQUIVALENT,
            reasonCode: 'precondition-translation-failed',
            proofStatement: 'Preconditions could not be translated into symbolic expression',
            solverStatus: SOLVER_STATUS.UNSUPPORTED,
            assumptions: Object.freeze([...combinedAssumptions, ...(sortPreconditionTrans.assumptions || [])]),
            completeness: createCompleteness({ translation: COMPLETENESS_STATUS.UNSUPPORTED }),
            queryHash: null,
            query: null,
            solverResult: null,
            evidence: null,
          });
        }
        sortPreconditionExpr = sortPreconditionTrans.expression;
      }
    }
    const pCheckSort = await checkPreconditionsConsistency(sortPreconditionExpr, activeSession, options);
    if (!pCheckSort.consistent) {
      const inconsistent = pCheckSort.status === SOLVER_STATUS.UNSAT;
      return Object.freeze({
        verdict: VERDICT.UNKNOWN,
        claimKind: CLAIM_KIND.EQUIVALENT,
        reasonCode: inconsistent ? 'inconsistent-preconditions' : (pCheckSort.reason || 'unresolved-preconditions'),
        proofStatement: inconsistent
          ? 'Equivalence cannot be proved or refuted: claim preconditions are contradictory (vacuous proof rejected)'
          : `Equivalence preconditions could not be resolved (${pCheckSort.status})`,
        solverStatus: pCheckSort.status,
        preconditionConsistency: pCheckSort,
        assumptions: Object.freeze(combinedAssumptions),
        completeness: createCompleteness({ queryScope: COMPLETENESS_STATUS.PARTIAL }),
        queryHash: null,
        query: null,
        solverResult: null,
        evidence: null,
      });
    }
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind: CLAIM_KIND.EQUIVALENT,
      reasonCode: 'sort-width-mismatch',
      proofStatement: `Equivalence targets have incompatible sorts (before: ${beforeExpr.sort.kind}${beforeExpr.sort.width || ''}, after: ${afterExpr.sort.kind}${afterExpr.sort.width || ''})`,
      solverStatus: SOLVER_STATUS.UNSUPPORTED,
      assumptions: Object.freeze(combinedAssumptions),
      completeness: createCompleteness({ queryScope: COMPLETENESS_STATUS.PARTIAL }),
      queryHash: null,
      query: null,
      solverResult: null,
      evidence: null,
    });
  }

  const correspondenceResult = correspondAfterSymbols(beforeExpr, afterExpr, correspondence);
  if (!correspondenceResult.ok) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind: CLAIM_KIND.EQUIVALENT,
      reasonCode: correspondenceResult.reason,
      proofStatement: 'Equivalence requires an explicit correspondence for every symbolic input/state value',
      solverStatus: SOLVER_STATUS.UNSUPPORTED,
      assumptions: Object.freeze(combinedAssumptions),
      completeness: createCompleteness({ queryScope: COMPLETENESS_STATUS.PARTIAL }),
      queryHash: null,
      query: null,
      solverResult: null,
      evidence: null,
      unresolvedSymbols: Object.freeze(correspondenceResult.symbols),
    });
  }
  afterExpr = correspondenceResult.expression;
  const symbolReplacements = correspondenceResult.replacements;

  // 2. Translate preconditions P
  let pExpr = null;
  const pAssumptions = [];
  const pUnsupported = [];
  let pUnknowns = 0;
  const pTransList = [];
  const failPreconditionTranslation = () => Object.freeze({
    verdict: VERDICT.UNKNOWN,
    claimKind: CLAIM_KIND.EQUIVALENT,
    reasonCode: 'precondition-translation-failed',
    proofStatement: 'Preconditions could not be translated into symbolic expression',
    solverStatus: SOLVER_STATUS.UNSUPPORTED,
    assumptions: Object.freeze([...combinedAssumptions, ...pAssumptions]),
    completeness: createCompleteness({ translation: COMPLETENESS_STATUS.UNSUPPORTED }),
    queryHash: null,
    query: null,
    solverResult: null,
    evidence: null,
  });
  const beforeSymbolByIdentity = new Map();
  const symbolIdentityKey = (sym) => {
    if (!sym || sym.kind !== EXPR_KIND.FRESH_SYMBOL) return null;
    const meta = sym.meta && typeof sym.meta === 'object' ? sym.meta : {};
    const sortKind = sym.sort?.kind ?? '';
    const sortWidth = sym.sort?.width ?? '';
    if (meta.source === 'argument') {
      return `arg|${String(meta.reg ?? '')}|${String(meta.argIndex ?? '')}|${String(sym.name ?? '')}|${sortKind}|${sortWidth}`;
    }
    return `sym|${String(sym.name ?? '')}|${sortKind}|${sortWidth}`;
  };
  for (const sym of collectFreshSymbols(beforeExpr)) {
    const key = symbolIdentityKey(sym);
    if (key && !beforeSymbolByIdentity.has(key)) beforeSymbolByIdentity.set(key, sym);
  }
  const unifyWithBeforeSymbols = (expr) => {
    if (!expr || typeof expr !== 'object' || beforeSymbolByIdentity.size === 0) return expr;
    const remap = new Map();
    for (const sym of collectFreshSymbols(expr)) {
      const key = symbolIdentityKey(sym);
      if (key && beforeSymbolByIdentity.has(key)) {
        const target = beforeSymbolByIdentity.get(key);
        if (target !== sym) remap.set(sym, target);
      } else if (key) {
        beforeSymbolByIdentity.set(key, sym);
      }
    }
    return remap.size > 0 ? replaceSymbols(expr, remap) : expr;
  };
  const precondSymbolicArgs = /** @type {any} */ (correspondence).beforeArgs || /** @type {any} */ (options).symbolicArgs || {};
  if (preconditions) {
    if (Array.isArray(preconditions)) {
      const normalized = [];
      for (const item of preconditions) {
        if (item && item.kind && item.sort) {
          normalized.push(item);
        } else {
          const itemTrans = translateSemanticIR(item, { ir: beforeIr, symbolicArgs: precondSymbolicArgs, ...options });
          pTransList.push(itemTrans);
          pAssumptions.push(...(itemTrans.assumptions || []));
          pUnsupported.push(...(itemTrans.unsupportedEntities || []));
          pUnknowns += itemTrans.semanticUnknowns || 0;
          if (!itemTrans.expression) return failPreconditionTranslation();
          normalized.push(unifyWithBeforeSymbols(itemTrans.expression));
        }
      }
      pExpr = normalized;
    } else if (preconditions.kind && preconditions.sort) {
      pExpr = preconditions;
    } else {
      const pTrans = translateSemanticIR(preconditions, { ir: beforeIr, symbolicArgs: precondSymbolicArgs, ...options });
      pTransList.push(pTrans);
      pAssumptions.push(...(pTrans.assumptions || []));
      pUnsupported.push(...(pTrans.unsupportedEntities || []));
      pUnknowns += pTrans.semanticUnknowns || 0;
      if (!pTrans.expression) return failPreconditionTranslation();
      pExpr = unifyWithBeforeSymbols(pTrans.expression);
    }
  }
  if (Array.isArray(pExpr)) pExpr = pExpr.map((expr) => replaceSymbols(expr, symbolReplacements));
  else if (pExpr) pExpr = replaceSymbols(pExpr, symbolReplacements);

  const diffCond = beforeExpr.sort.kind === 'bool'
    ? createConnective(BOOL_CONNECTIVE_OP.NE, beforeExpr, afterExpr)
    : createCompare(BV_COMPARE_OP.NE, beforeExpr, afterExpr);

  // Assertion for solver query: diffCond is true (looking for counterexample difference)
  const constraints = pExpr ? (Array.isArray(pExpr) ? pExpr : [pExpr]) : [];
  const allAssumptions = [...combinedAssumptions, ...pAssumptions];
  const allUnsupported = [...combinedUnsupported, ...pUnsupported];
  const allUnknowns = combinedUnknowns + pUnknowns;

  const translationResults = [beforeTrans, afterTrans, ...pTransList].filter(Boolean);
  const mergeCompleteness = (key) => {
    const statuses = translationResults.map((item) => item.completeness?.[key] || COMPLETENESS_STATUS.PARTIAL);
    if (statuses.includes(COMPLETENESS_STATUS.UNSUPPORTED)) return COMPLETENESS_STATUS.UNSUPPORTED;
    if (statuses.includes(COMPLETENESS_STATUS.PARTIAL)) return COMPLETENESS_STATUS.PARTIAL;
    return COMPLETENESS_STATUS.COMPLETE;
  };
  // #6093: memoryRegions declare an observable memory scope in the proof, but
  // this query encodes only the before/after output difference — memory state
  // equality is never translated into a solver constraint. A non-empty
  // memoryRegions list must therefore fail closed: the affected completeness
  // dimensions cannot be complete, so UNSAT on the output difference alone can
  // never mint a PROVED equivalence that silently ignores declared memory.
  const memoryScopeClaimed = Array.isArray(memoryRegions) && memoryRegions.length > 0;
  const completeness = createCompleteness({
    translation: allUnknowns > 0 || allUnsupported.length > 0 ? COMPLETENESS_STATUS.UNSUPPORTED : mergeCompleteness('translation'),
    controlFlow: mergeCompleteness('controlFlow'),
    memoryEffects: memoryScopeClaimed ? COMPLETENESS_STATUS.PARTIAL : mergeCompleteness('memoryEffects'),
    pathCoverage: mergeCompleteness('pathCoverage'),
    queryScope: memoryScopeClaimed ? COMPLETENESS_STATUS.PARTIAL : mergeCompleteness('queryScope'),
  });

  const queryMemoryRegions = memoryRegionIdentitySnapshot(memoryRegions);
  const query = createVerificationQuery({
    kind: VERIFICATION_QUERY_KIND.BOUNDED_EQUIVALENCE,
    claimKind: CLAIM_KIND.EQUIVALENT,
    targetEntity: {
      beforeId: beforeTarget.id || 'target_before',
      afterId: afterTarget.id || 'target_after',
      memoryRegions:queryMemoryRegions,
    },
    constraints,
    assertion: diffCond,
    assumptions: allAssumptions,
    completeness,
    semanticIrVersion: options.semanticIrVersion,
    translatorVersion: options.translatorVersion,
    architecture: options.architecture,
    bitWidth: options.bitWidth ?? beforeExpr.sort?.width ?? null,
    proofScope: options.proofScope || {
      kind: VERIFICATION_QUERY_KIND.BOUNDED_EQUIVALENCE,
      memoryRegions:queryMemoryRegions,
    },
  });

  // 4. Execute solver check
  const solverResult = await activeSession.check(query, options);

  const lifecycle = solverResult?.lifecycle || {};
  const isTimedOut = lifecycle.timedOut === true || solverResult.status === SOLVER_STATUS.TIMEOUT;
  const isCancelled = lifecycle.cancelled === true || solverResult.status === SOLVER_STATUS.CANCELLED;
  const isStale = lifecycle.stale === true;
  const isDisposed = lifecycle.disposed === true;
  if (isTimedOut || isCancelled || isStale || isDisposed) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind: CLAIM_KIND.EQUIVALENT,
      reasonCode: isTimedOut ? 'timeout' : isStale ? 'stale-result' : isDisposed ? 'disposed-session' : 'cancelled',
      proofStatement: 'Solver result was invalidated by timeout, cancellation, disposal, or stale query replacement',
      solverStatus: solverResult.status,
      assumptions: Object.freeze(allAssumptions),
      completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
      evidence: null,
    });
  }
  if (lifecycle.publishable === false && (solverResult.status === SOLVER_STATUS.SAT || solverResult.status === SOLVER_STATUS.UNSAT)) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind: CLAIM_KIND.EQUIVALENT,
      reasonCode: lifecycle.budgetExceeded ? 'budget-exceeded' : lifecycle.late ? 'late-result' : 'unpublishable-result',
      proofStatement: 'Solver result was marked non-publishable and cannot be promoted',
      solverStatus: solverResult.status,
      assumptions: Object.freeze(allAssumptions),
      completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
      evidence: null,
    });
  }

  // 5. Evaluate result
  if (solverResult.status === SOLVER_STATUS.SAT) {
    // Difference found: validate counterexample model
    const validation = validateSatModel(query, solverResult.model);
    if (!validation.valid) {
      return Object.freeze({
        verdict: VERDICT.UNKNOWN,
        claimKind: CLAIM_KIND.EQUIVALENT,
        reasonCode: 'invalid-counterexample-model',
        proofStatement: `Solver produced SAT difference but model validation failed: ${validation.reason}`,
        solverStatus: SOLVER_STATUS.PROVIDER_FAILURE,
        validation,
        assumptions: Object.freeze(allAssumptions),
        completeness,
        queryHash: query.queryHash,
        query,
        solverResult,
        evidence: null,
      });
    }

    const evidence = createSymbolicEvidence({
      queryKind: VERIFICATION_QUERY_KIND.BOUNDED_EQUIVALENCE,
      claimKind: CLAIM_KIND.EQUIVALENT,
      proofStatement: 'Bounded equivalence refuted: concrete input/state produces differing observable outputs',
      targetEntities: [String(query.targetEntity.beforeId), String(query.targetEntity.afterId)],
      queryHash: query.queryHash,
      exprSchemaVersion: '1.0.0',
      translatorVersion: query.translatorVersion,
      semanticIrVersion: query.semanticIrVersion,
      backendId: (activeSession.backend || backend)?.id || 'unknown',
      backendVersion: (activeSession.backend || backend)?.version || '0.0.0',
      proofAuthority: (activeSession.backend || backend)?.proofAuthority || 'none',
      capabilityFingerprint: (activeSession.backend || backend)?.capabilityFingerprint?.() || null,
      solverStatus: solverResult.status,
      preconditionStatus: 'satisfiable',
      validationStatus: 'validated',
      assumptions: allAssumptions,
      completeness,
      architecture: query.architecture,
      bitWidth: query.bitWidth,
      proofScope: query.proofScope,
      origins: [
        ...Object.keys(beforeTrans?.originMap || {}),
        ...Object.keys(afterTrans?.originMap || {}),
      ],
      verdict: VERDICT.REFUTED,
      witnessModel: solverResult.model,
    });

    return Object.freeze({
      verdict: VERDICT.REFUTED,
      claimKind: CLAIM_KIND.EQUIVALENT,
      reasonCode: 'observable-difference-found',
      proofStatement: 'Bounded equivalence refuted: counterexample found',
      solverStatus: solverResult.status,
      counterexample: solverResult.model,
      validation,
      assumptions: Object.freeze(allAssumptions),
      completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
      evidence,
    });
  }

  if (solverResult.status === SOLVER_STATUS.UNSAT) {
    // Check preconditions consistency (Vacuous proof guard)
    const pCheck = await checkPreconditionsConsistency(pExpr, activeSession, options);
    if (!pCheck.consistent) {
      const inconsistent = pCheck.status === SOLVER_STATUS.UNSAT;
      return Object.freeze({
        verdict: VERDICT.UNKNOWN,
        claimKind: CLAIM_KIND.EQUIVALENT,
        reasonCode: inconsistent ? 'inconsistent-preconditions' : (pCheck.reason || 'unresolved-preconditions'),
        proofStatement: inconsistent
          ? 'Equivalence cannot be proved: claim preconditions are contradictory (vacuous proof rejected)'
          : `Equivalence preconditions could not be resolved (${pCheck.status})`,
        solverStatus: solverResult.status,
        preconditionConsistency: pCheck,
        assumptions: Object.freeze(allAssumptions),
        completeness,
        queryHash: query.queryHash,
        query,
        solverResult,
        evidence: null,
      });
    }

    const eligibility = checkProofEligibility({
      queryValid: true,
      query,
      translationStatus:
        allUnknowns === 0 && allUnsupported.length === 0
          ? (allAssumptions.length > 0 ? TRANSLATION_STATUS.EXACT_WITH_ASSUMPTIONS : TRANSLATION_STATUS.EXACT)
          : TRANSLATION_STATUS.UNSUPPORTED,
      scopeCompleteness: completeness,
      semanticUnknowns: allUnknowns,
      unsupportedEntities: allUnsupported,
      assumptionsExplicit: true,
      preconditionsConsistent: pCheck.consistent === true,
      backend: activeSession.backend || backend,
      solverResult,
      validSolverResult: isValidSolverResult(solverResult, { query, backend: activeSession.backend || backend }),
      solverResultStatus: solverResult.status,
      cancelled: activeSession.isCancelled?.() ?? false,
      timedOut: lifecycle.timedOut === true,
      stale: lifecycle.stale === true,
      disposed: lifecycle.disposed === true,
      budgetExceeded: options.budgetExceeded ?? false,
      budgetFailure: lifecycle.budgetExceeded === true,
    });

    if (!eligibility.eligible) {
      return Object.freeze({
        verdict: VERDICT.UNKNOWN,
        claimKind: CLAIM_KIND.EQUIVALENT,
        reasonCode: 'proof-ineligible',
        proofStatement: `Equivalence UNSAT cannot be promoted to PROVED: ${eligibility.reasons.join('; ')}`,
        solverStatus: solverResult.status,
        eligibility,
        assumptions: Object.freeze(allAssumptions),
        completeness,
        queryHash: query.queryHash,
        query,
        solverResult,
        evidence: null,
      });
    }

    const evidence = createSymbolicEvidence({
      queryKind: VERIFICATION_QUERY_KIND.BOUNDED_EQUIVALENCE,
      claimKind: CLAIM_KIND.EQUIVALENT,
      proofStatement: 'Bounded equivalence proved: observable outputs and states are identical under satisfiable preconditions',
      targetEntities: [String(query.targetEntity.beforeId), String(query.targetEntity.afterId)],
      queryHash: query.queryHash,
      exprSchemaVersion: '1.0.0',
      translatorVersion: query.translatorVersion,
      semanticIrVersion: query.semanticIrVersion,
      backendId: (activeSession.backend || backend)?.id || 'unknown',
      backendVersion: (activeSession.backend || backend)?.version || '0.0.0',
      proofAuthority: (activeSession.backend || backend)?.proofAuthority || 'none',
      capabilityFingerprint: (activeSession.backend || backend)?.capabilityFingerprint?.() || null,
      solverStatus: solverResult.status,
      preconditionStatus: 'satisfiable',
      validationStatus: 'validated',
      assumptions: allAssumptions,
      completeness,
      architecture: query.architecture,
      bitWidth: query.bitWidth,
      proofScope: query.proofScope,
      origins: [
        ...Object.keys(beforeTrans?.originMap || {}),
        ...Object.keys(afterTrans?.originMap || {}),
      ],
      verdict: VERDICT.PROVED,
    });

    return Object.freeze({
      verdict: VERDICT.PROVED,
      claimKind: CLAIM_KIND.EQUIVALENT,
      reasonCode: 'proved-equivalent',
      proofStatement: 'Bounded equivalence proved: no observable difference exists under preconditions',
      solverStatus: solverResult.status,
      assumptions: Object.freeze(allAssumptions),
      completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
      evidence,
    });
  }

  // Other solver failure statuses
  return Object.freeze({
    verdict: VERDICT.UNKNOWN,
    claimKind: CLAIM_KIND.EQUIVALENT,
    reasonCode: `solver-failure-${solverResult.status}`,
    proofStatement: `Solver failed to verify equivalence: ${solverResult.reason || solverResult.status}`,
    solverStatus: solverResult.status,
    assumptions: Object.freeze(allAssumptions),
    completeness,
    queryHash: query.queryHash,
    query,
    solverResult,
    evidence: null,
  });
  } finally {
    if (ownsSession) {
      try { await activeSession.dispose?.(); } catch { /* best effort */ }
    }
  }
}
