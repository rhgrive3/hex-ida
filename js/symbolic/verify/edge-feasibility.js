/**
 * js/symbolic/verify/edge-feasibility.js
 *
 * Conditional Edge Feasibility verification.
 * Determines whether a conditional control flow edge is feasible or proved infeasible
 * under explicit, satisfiable source-entry preconditions.
 *
 * CRITICAL PROCESS SAFETY GUARD:
 * Local edge infeasibility is strictly distinguished from global unreachability.
 * This module NEVER claims or labels an edge as "globally unreachable".
 */

import {
  EXPR_KIND,
  createUnary,
  createBinary,
  createCompare,
  createConnective,
  createIte,
  createExtract,
  createConcat,
  createCast,
} from '../expr/index.js';
import { TRANSLATION_STATUS, COMPLETENESS_STATUS, createCompleteness } from '../translate/support-matrix.js';
import { translateSemanticIR } from '../translate/semantic-ir.js';

function symbolIdentityKey(sym) {
  if (!sym || sym.kind !== EXPR_KIND.FRESH_SYMBOL) return null;
  const meta = sym.meta && typeof sym.meta === 'object' ? sym.meta : {};
  const sortKind = sym.sort?.kind ?? '';
  const sortWidth = sym.sort?.width ?? '';
  if (meta.source === 'argument') {
    return `arg|${String(meta.reg ?? '')}|${String(meta.argIndex ?? '')}|${String(sym.name ?? '')}|${sortKind}|${sortWidth}`;
  }
  return `sym|${String(sym.name ?? '')}|${sortKind}|${sortWidth}`;
}

function collectExprSymbols(root, registry) {
  if (!root || typeof root !== 'object') return;
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const expr = stack.pop();
    if (!expr || typeof expr !== 'object' || seen.has(expr)) continue;
    seen.add(expr);
    if (expr.kind === EXPR_KIND.FRESH_SYMBOL) {
      const key = symbolIdentityKey(expr);
      if (key && !registry.has(key)) registry.set(key, expr);
      continue;
    }
    if (expr.kind === EXPR_KIND.UNARY || expr.kind === EXPR_KIND.EXTRACT || expr.kind === EXPR_KIND.CAST) {
      if (expr.arg) stack.push(expr.arg);
    } else if (expr.kind === EXPR_KIND.BINARY || expr.kind === EXPR_KIND.COMPARE || expr.kind === EXPR_KIND.CONCAT) {
      if (expr.left) stack.push(expr.left);
      if (expr.right) stack.push(expr.right);
    } else if (expr.kind === EXPR_KIND.CONNECTIVE && Array.isArray(expr.args)) {
      for (const arg of expr.args) stack.push(arg);
    } else if (expr.kind === EXPR_KIND.ITE) {
      if (expr.cond) stack.push(expr.cond);
      if (expr.thenExpr) stack.push(expr.thenExpr);
      if (expr.elseExpr) stack.push(expr.elseExpr);
    }
  }
}

function unifyTranslatedSymbols(root, registry) {
  if (!root || typeof root !== 'object' || registry.size === 0) return root;
  const seen = new Map();
  const stack = [[root, false]];
  while (stack.length > 0) {
    const [expr, expanded] = stack.pop();
    if (!expr || typeof expr !== 'object' || seen.has(expr)) continue;
    if (expr.kind === EXPR_KIND.FRESH_SYMBOL) {
      const key = symbolIdentityKey(expr);
      if (key && registry.has(key)) {
        seen.set(expr, registry.get(key));
      } else {
        if (key) registry.set(key, expr);
        seen.set(expr, expr);
      }
      continue;
    }
    if (!expanded) {
      stack.push([expr, true]);
      if (expr.kind === EXPR_KIND.UNARY || expr.kind === EXPR_KIND.EXTRACT || expr.kind === EXPR_KIND.CAST) {
        if (expr.arg && !seen.has(expr.arg)) stack.push([expr.arg, false]);
      } else if (expr.kind === EXPR_KIND.BINARY || expr.kind === EXPR_KIND.COMPARE || expr.kind === EXPR_KIND.CONCAT) {
        if (expr.right && !seen.has(expr.right)) stack.push([expr.right, false]);
        if (expr.left && !seen.has(expr.left)) stack.push([expr.left, false]);
      } else if (expr.kind === EXPR_KIND.CONNECTIVE && Array.isArray(expr.args)) {
        for (let i = expr.args.length - 1; i >= 0; i -= 1) {
          if (expr.args[i] && !seen.has(expr.args[i])) stack.push([expr.args[i], false]);
        }
      } else if (expr.kind === EXPR_KIND.ITE) {
        if (expr.elseExpr && !seen.has(expr.elseExpr)) stack.push([expr.elseExpr, false]);
        if (expr.thenExpr && !seen.has(expr.thenExpr)) stack.push([expr.thenExpr, false]);
        if (expr.cond && !seen.has(expr.cond)) stack.push([expr.cond, false]);
      }
      continue;
    }
    let next = expr;
    if (expr.kind === EXPR_KIND.UNARY) {
      const arg = seen.get(expr.arg) || expr.arg;
      if (arg !== expr.arg) next = createUnary(expr.op, arg);
    } else if (expr.kind === EXPR_KIND.BINARY) {
      const left = seen.get(expr.left) || expr.left;
      const right = seen.get(expr.right) || expr.right;
      if (left !== expr.left || right !== expr.right) next = createBinary(expr.op, left, right);
    } else if (expr.kind === EXPR_KIND.COMPARE) {
      const left = seen.get(expr.left) || expr.left;
      const right = seen.get(expr.right) || expr.right;
      if (left !== expr.left || right !== expr.right) next = createCompare(expr.op, left, right);
    } else if (expr.kind === EXPR_KIND.CONNECTIVE) {
      const args = expr.args.map((a) => seen.get(a) || a);
      if (args.some((a, idx) => a !== expr.args[idx])) next = createConnective(expr.op, ...args);
    } else if (expr.kind === EXPR_KIND.ITE) {
      const cond = seen.get(expr.cond) || expr.cond;
      const thenExpr = seen.get(expr.thenExpr) || expr.thenExpr;
      const elseExpr = seen.get(expr.elseExpr) || expr.elseExpr;
      if (cond !== expr.cond || thenExpr !== expr.thenExpr || elseExpr !== expr.elseExpr) {
        next = createIte(cond, thenExpr, elseExpr);
      }
    } else if (expr.kind === EXPR_KIND.EXTRACT) {
      const arg = seen.get(expr.arg) || expr.arg;
      if (arg !== expr.arg) next = createExtract(arg, expr.high, expr.low);
    } else if (expr.kind === EXPR_KIND.CONCAT) {
      const left = seen.get(expr.left) || expr.left;
      const right = seen.get(expr.right) || expr.right;
      if (left !== expr.left || right !== expr.right) next = createConcat(left, right);
    } else if (expr.kind === EXPR_KIND.CAST) {
      const arg = seen.get(expr.arg) || expr.arg;
      if (arg !== expr.arg) next = createCast(expr.op, arg, expr.targetWidth);
    }
    seen.set(expr, next);
  }
  return seen.get(root) || root;
}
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

export async function verifyConditionalEdgeFeasibility({
  ir = null,
  fromBlock = null,
  toBlock = null,
  edgeCondition = null,
  preconditions = null,
  backend = null,
  session = null,
  options = {},
  queryKind = VERIFICATION_QUERY_KIND.CONDITIONAL_EDGE_FEASIBILITY,
  claimKind = CLAIM_KIND.EDGE_INFEASIBLE,
} = {}) {
  if (!edgeCondition) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind,
      reasonCode: 'missing-edge-condition',
      proofStatement: 'Missing edge condition for verification',
      solverStatus: SOLVER_STATUS.INVALID_QUERY,
      assumptions: Object.freeze([]),
      completeness: createCompleteness({ translation: COMPLETENESS_STATUS.UNSUPPORTED }),
      queryHash: null,
      query: null,
      solverResult: null,
    });
  }

  const ownsSession = !session && Boolean(backend);
  const activeSession = session || (backend ? backend.createSession(options) : null);
  if (!activeSession || typeof activeSession.check !== 'function') {
    if (ownsSession) {
      try { await activeSession?.dispose?.(); } catch { /* best effort */ }
    }
    throw new TypeError('verifyConditionalEdgeFeasibility: a valid backend or session is required');
  }

  try {

  // Keep the translator's bit-width normalization authoritative for every IR
  // translation in this verification. This prevents coercible structured values
  // (or numeric strings) from being encoded differently in query identity.
  const translatedBitWidth = typeof options.bitWidth === 'number' ? (options.bitWidth || 64) : 64;
  const translationOptions = { ...options, bitWidth: translatedBitWidth };

  // 1. Translate edge condition if not already an Expr DAG node
  let edgeExpr = null;
  let translationRes = null;

  if (edgeCondition.kind && edgeCondition.sort) {
    // Already an Expr DAG node
    edgeExpr = edgeCondition;
    translationRes = {
      status: TRANSLATION_STATUS.EXACT,
      expression: edgeCondition,
      assumptions: [],
      unsupportedEntities: [],
      semanticUnknowns: 0,
      completeness: createCompleteness(),
    };
  } else {
    // IR instruction or value
    const rawTrans = translateSemanticIR(edgeCondition, {
      ir,
      fromBlock,
      ...translationOptions,
    });
    translationRes = {
      status: rawTrans.status,
      expression: rawTrans.expression,
      assumptions: [...(rawTrans.assumptions || [])],
      unsupportedEntities: [...(rawTrans.unsupportedEntities || [])],
      semanticUnknowns: rawTrans.semanticUnknowns || 0,
      completeness: rawTrans.completeness,
    };
    edgeExpr = translationRes.expression;
  }

  if (!edgeExpr) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind,
      reasonCode: 'translation-failed',
      proofStatement: 'Edge condition could not be translated into symbolic expression',
      solverStatus: SOLVER_STATUS.UNSUPPORTED,
      assumptions: Object.freeze(translationRes?.assumptions || []),
      completeness: translationRes?.completeness || createCompleteness({ translation: COMPLETENESS_STATUS.UNSUPPORTED }),
      queryHash: null,
      query: null,
      solverResult: null,
    });
  }

  // 2. Normalize preconditions P
  let pExpr = null;
  const statusRank = (status) => status === TRANSLATION_STATUS.EXACT ? 3
    : status === TRANSLATION_STATUS.EXACT_WITH_ASSUMPTIONS ? 2
      : status === TRANSLATION_STATUS.PARTIAL ? 1
        : 0;
  const mergePreconditionTranslation = (pTrans) => {
    if (pTrans.status && statusRank(pTrans.status) < statusRank(translationRes.status)) {
      translationRes.status = pTrans.status;
    }
    if (pTrans.assumptions?.length) {
      translationRes.assumptions = [...(translationRes.assumptions || []), ...pTrans.assumptions];
    }
    if (pTrans.unsupportedEntities?.length) {
      translationRes.unsupportedEntities = [
        ...(translationRes.unsupportedEntities || []),
        ...pTrans.unsupportedEntities,
      ];
    }
    if (pTrans.semanticUnknowns) {
      translationRes.semanticUnknowns = (translationRes.semanticUnknowns || 0) + pTrans.semanticUnknowns;
    }
    if (pTrans.completeness) {
      const rank = (status) => status === COMPLETENESS_STATUS.UNSUPPORTED ? 0
        : status === COMPLETENESS_STATUS.PARTIAL ? 1 : 2;
      const mergeStatus = (a, b) => rank(a) <= rank(b) ? a : b;
      const keys = new Set([
        ...Object.keys(translationRes.completeness || {}),
        ...Object.keys(pTrans.completeness || {}),
      ]);
      translationRes.completeness = createCompleteness(Object.fromEntries(
        [...keys].map((key) => [
          key,
          mergeStatus(
            translationRes.completeness?.[key] || COMPLETENESS_STATUS.COMPLETE,
            pTrans.completeness?.[key] || COMPLETENESS_STATUS.COMPLETE,
          ),
        ])
      ));
    }
  };
  const failPreconditionTranslation = () => Object.freeze({
    verdict: VERDICT.UNKNOWN,
    claimKind,
    reasonCode: 'precondition-translation-failed',
    proofStatement: 'Preconditions could not be translated into symbolic expression',
    solverStatus: SOLVER_STATUS.UNSUPPORTED,
    preconditionStatus: 'unknown',
    assumptions: Object.freeze(translationRes.assumptions || []),
    completeness: translationRes.completeness || createCompleteness({ translation: COMPLETENESS_STATUS.UNSUPPORTED }),
    queryHash: null,
    query: null,
    solverResult: null,
    evidence: null,
  });
  const sharedSymbols = new Map();
  collectExprSymbols(edgeExpr, sharedSymbols);
  if (preconditions) {
    if (Array.isArray(preconditions)) {
      const normalized = [];
      for (const item of preconditions) {
        if (item && item.kind && item.sort) {
          collectExprSymbols(item, sharedSymbols);
          normalized.push(item);
        } else {
          const pTrans = translateSemanticIR(item, { ir, fromBlock, ...translationOptions });
          mergePreconditionTranslation(pTrans);
          if (!pTrans.expression) return failPreconditionTranslation();
          normalized.push(unifyTranslatedSymbols(pTrans.expression, sharedSymbols));
        }
      }
      pExpr = normalized;
    } else if (preconditions.kind && preconditions.sort) {
      pExpr = preconditions;
    } else {
      const pTrans = translateSemanticIR(preconditions, { ir, fromBlock, ...translationOptions });
      mergePreconditionTranslation(pTrans);
      if (!pTrans.expression) return failPreconditionTranslation();
      pExpr = unifyTranslatedSymbols(pTrans.expression, sharedSymbols);
    }
  }

  // 3. Build query Q = P ∧ EdgeCondition
  const queryConstraints = [];
  if (Array.isArray(pExpr)) {
    queryConstraints.push(...pExpr.filter(Boolean));
  } else if (pExpr) {
    queryConstraints.push(pExpr);
  }
  queryConstraints.push(edgeExpr);

  const queryBitWidth = typeof options.bitWidth === 'number'
    ? translatedBitWidth
    : edgeExpr.sort?.width ?? translatedBitWidth;
  const query = createVerificationQuery({
    kind: queryKind,
    claimKind,
    targetEntity: { fromBlock, toBlock },
    constraints: queryConstraints,
    assertion: null,
    assumptions: translationRes.assumptions,
    completeness: translationRes.completeness,
    semanticIrVersion: options.semanticIrVersion,
    translatorVersion: options.translatorVersion,
    architecture: options.architecture,
    bitWidth: queryBitWidth,
    proofScope: options.proofScope || {
      kind: queryKind,
      fromBlock,
      toBlock,
      global: queryKind === VERIFICATION_QUERY_KIND.GLOBAL_EDGE_REACHABILITY,
    },
  });

  // 4. Solve query Q
  const solverResult = await activeSession.check(query, options);

  const lifecycle = solverResult?.lifecycle || {};
  const isTimedOut = lifecycle.timedOut === true || solverResult.status === SOLVER_STATUS.TIMEOUT;
  const isCancelled = lifecycle.cancelled === true || solverResult.status === SOLVER_STATUS.CANCELLED;
  const isStale = lifecycle.stale === true;
  const isDisposed = lifecycle.disposed === true;
  if (isTimedOut || isCancelled || isStale || isDisposed) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind,
      reasonCode: isTimedOut ? 'timeout' : isStale ? 'stale-result' : isDisposed ? 'disposed-session' : 'cancelled',
      proofStatement: 'Solver result was invalidated by timeout, cancellation, disposal, or stale query replacement',
      solverStatus: solverResult.status,
      preconditionStatus: 'unknown',
      assumptions: Object.freeze(translationRes.assumptions || []),
      completeness: translationRes.completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
      evidence: null,
    });
  }
  if (lifecycle.publishable === false && (solverResult.status === SOLVER_STATUS.SAT || solverResult.status === SOLVER_STATUS.UNSAT)) {
    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind,
      reasonCode: lifecycle.budgetExceeded ? 'budget-exceeded' : lifecycle.late ? 'late-result' : 'unpublishable-result',
      proofStatement: 'Solver result was marked non-publishable and cannot be promoted',
      solverStatus: solverResult.status,
      preconditionStatus: 'unknown',
      assumptions: Object.freeze(translationRes.assumptions || []),
      completeness: translationRes.completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
      evidence: null,
    });
  }

  // 5. Evaluate Solver Result
  // Case A: SAT -> Feasible counterexample found
  if (solverResult.status === SOLVER_STATUS.SAT) {
    const modelValidation = validateSatModel(query, solverResult.model);
    if (!modelValidation.valid) {
      return Object.freeze({
        verdict: VERDICT.UNKNOWN,
        claimKind,
        reasonCode: 'invalid-sat-model',
        proofStatement: 'Solver returned SAT model that failed independent validation',
        solverStatus: SOLVER_STATUS.PROVIDER_FAILURE,
        preconditionStatus: 'unknown',
        counterexample: solverResult.model,
        counterexampleValidation: modelValidation,
        assumptions: Object.freeze(translationRes.assumptions || []),
        completeness: translationRes.completeness,
        queryHash: query.queryHash,
        query,
        solverResult,
      });
    }

    return Object.freeze({
      verdict: VERDICT.REFUTED,
      claimKind,
      proofStatement: `Conditional edge from block ${fromBlock ?? 'unknown'} to ${toBlock ?? 'unknown'} is FEASIBLE under preconditions (witness found)`,
      solverStatus: solverResult.status,
      preconditionStatus: 'satisfiable',
      counterexample: solverResult.model,
      counterexampleValidation: Object.freeze({ valid: true }),
      assumptions: Object.freeze(translationRes.assumptions || []),
      completeness: translationRes.completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
    });
  }

  // Case B: UNSAT -> Verify precondition consistency before granting proof
  if (solverResult.status === SOLVER_STATUS.UNSAT) {
    const pCheck = await checkPreconditionsConsistency(pExpr, activeSession, options);

    if (!pCheck.consistent) {
      if (pCheck.status === SOLVER_STATUS.UNSAT) {
        return Object.freeze({
          verdict: VERDICT.UNKNOWN,
          claimKind,
          reasonCode: 'inconsistent-preconditions',
          proofStatement:
            'Preconditions are inconsistent (UNSAT); cannot prove edge infeasibility (vacuous proof rejected)',
          solverStatus: solverResult.status,
          preconditionStatus: 'inconsistent',
          assumptions: Object.freeze(translationRes.assumptions || []),
          completeness: translationRes.completeness,
          queryHash: query.queryHash,
          query,
          solverResult,
        });
      }

      return Object.freeze({
        verdict: VERDICT.UNKNOWN,
        claimKind,
        reasonCode: pCheck.reason || 'unresolved-preconditions',
        proofStatement: `Preconditions satisfiability could not be resolved (${pCheck.status})`,
        solverStatus: solverResult.status,
        preconditionStatus: 'unknown',
        assumptions: Object.freeze(translationRes.assumptions || []),
        completeness: translationRes.completeness,
        queryHash: query.queryHash,
        query,
        solverResult,
      });
    }

    // Preconditions are satisfiable; check full proof eligibility
    const eligibility = checkProofEligibility({
      queryValid: true,
      query,
      translationStatus: translationRes.status,
      scopeCompleteness: translationRes.completeness,
      semanticUnknowns: translationRes.semanticUnknowns,
      unsupportedEntities: translationRes.unsupportedEntities,
      assumptionsExplicit: true,
      preconditionsConsistent: true,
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

    if (eligibility.eligible) {
      const proofBackend = activeSession.backend || backend;
      const evidence = createSymbolicEvidence({
        queryKind: query.kind,
        claimKind,
        proofStatement: `Conditional edge from block ${fromBlock ?? 'unknown'} to ${toBlock ?? 'unknown'} is PROVED INFEASIBLE under satisfiable preconditions`,
        targetEntities: [String(fromBlock ?? 'unknown'), String(toBlock ?? 'unknown')],
        queryHash: query.queryHash,
        exprSchemaVersion: '1.0.0',
        translatorVersion: query.translatorVersion,
        semanticIrVersion: query.semanticIrVersion,
        backendId: proofBackend.id,
        backendVersion: proofBackend.version,
        proofAuthority: proofBackend.proofAuthority,
        capabilityFingerprint: proofBackend.capabilityFingerprint(),
        solverStatus: solverResult.status,
        preconditionStatus: 'satisfiable',
        validationStatus: 'not-applicable',
        assumptions: translationRes.assumptions || [],
        completeness: translationRes.completeness,
        architecture: query.architecture,
        bitWidth: query.bitWidth,
        proofScope: query.proofScope,
        verdict: VERDICT.PROVED,
      });
      return Object.freeze({
        verdict: VERDICT.PROVED,
        claimKind,
        proofStatement: `Conditional edge from block ${fromBlock ?? 'unknown'} to ${toBlock ?? 'unknown'} is PROVED INFEASIBLE under satisfiable preconditions`,
        solverStatus: solverResult.status,
        preconditionStatus: 'satisfiable',
        assumptions: Object.freeze(translationRes.assumptions || []),
        completeness: translationRes.completeness,
        queryHash: query.queryHash,
        query,
        solverResult,
        proofAuthority: proofBackend.proofAuthority,
        capabilityFingerprint: proofBackend.capabilityFingerprint(),
        evidence,
      });
    }

    return Object.freeze({
      verdict: VERDICT.UNKNOWN,
      claimKind,
      reasonCode: eligibility.reasons.join('; '),
      proofStatement: `Proof ineligible: ${eligibility.reasons.join(', ')}`,
      solverStatus: solverResult.status,
      preconditionStatus: 'satisfiable',
      assumptions: Object.freeze(translationRes.assumptions || []),
      completeness: translationRes.completeness,
      queryHash: query.queryHash,
      query,
      solverResult,
    });
  }

  // Case C: Non-conclusive solver statuses (TIMEOUT, CANCELLED, RESOURCE_LIMIT, UNSUPPORTED, etc.)
  return Object.freeze({
    verdict: VERDICT.UNKNOWN,
    claimKind,
    reasonCode: solverResult.reason || solverResult.status,
    proofStatement: `Verification inconclusive: solver status ${solverResult.status}${
      solverResult.reason ? ` (${solverResult.reason})` : ''
    }`,
    solverStatus: solverResult.status,
    preconditionStatus: 'unknown',
    assumptions: Object.freeze(translationRes.assumptions || []),
    completeness: translationRes.completeness,
    queryHash: query.queryHash,
    query,
    solverResult,
  });
  } finally {
    if (ownsSession) {
      try { await activeSession.dispose?.(); } catch { /* best effort */ }
    }
  }
}
