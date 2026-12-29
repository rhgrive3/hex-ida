// @ts-check

import { printProgram } from '../pretty/c.js';
import { RewriteEngine, RewriteHistoryJournal } from '../rewrite/engine.js';
import { DEFAULT_RULES } from '../rewrite/rules.js';

function recoveryTimeBudget(opts, { minMs, maxMs, divisor }) {
  if (Number.isFinite(opts.transformDeadline)) {
    return Math.max(0, opts.transformDeadline - (typeof opts.transformClock === 'function'
      ? opts.transformClock() : globalThis.performance?.now ? globalThis.performance.now() : Date.now()));
  }
  if (opts.decompilerTimeBudgetMs != null) {
    return Math.min(maxMs, Math.max(minMs, Number(opts.decompilerTimeBudgetMs) / divisor));
  }
  return Number(opts.transformSafetyCeilingMs ?? maxMs);
}

export function createRecoveryJournal(result, opts, limits) {
  return new RewriteHistoryJournal(new RewriteEngine(DEFAULT_RULES, {
    maxIterations: 10,
    nodeBudget: Math.min(2048, Number(opts.decompilerNodeBudget || 12000)),
    timeBudgetMs: recoveryTimeBudget(opts, limits),
    deadline: opts.transformDeadline,
    deadlineReason: opts.transformDeadlineReason,
    deterministic: opts.deterministicTransforms === true,
    clock: opts.transformClock,
    shouldAbort: opts.shouldAbort,
    onBudgetExceeded(reason) {
      const mapped = reason === 'work-budget' ? 'transform-work-budget'
        : reason === 'transform-safety-ceiling' || reason === 'transform-time-budget' || reason === 'deadline'
          ? opts.transformDeadlineReason || 'transform-time-budget' : null;
      if (!mapped) return;
      result.degraded = true;
      result.degradationReasons = [...new Set([...(result.degradationReasons || []), mapped])];
      result.warnings = [...new Set([...(result.warnings || []), mapped === 'transform-work-budget'
        ? 'Decompiler rewrite budget reached; output was conservatively degraded.'
        : 'Decompiler pass budget exhausted before optional transforms; the result was conservatively degraded.'])];
    },
    maxApplications: 512,
  }), opts.renderProvenanceBudget?.maxTransformRecords);
}

export function markTruncatedRecoveryHistory(result, engine) {
  if (engine.truncated) result.expressionHistoryBinding = Object.freeze({
    ...result.expressionHistoryBinding, completeness: 'incomplete',
    reasons: Object.freeze([...new Set([...(result.expressionHistoryBinding?.reasons || []), 'recovery-rewrite-history-budget'])]),
  });
}

export function refreshStackOutput(result, opts) {
  const printed = printProgram(result.cAst, { columnWidth: opts.columnWidth || opts.prettyColumnWidth || 88 });
  result.pseudocode = printed.text;
  result.sourceMap = printed.mapping;
  result.lines = result.cAst.body.map((node) => ({
    kind: node.kind,
    indent: node.indent,
    text: node.text,
    row: node.source?.rows?.[0] ?? null,
    addr: node.source?.addresses?.[0] ?? null,
    note: null,
    source: node.source,
  }));
  return printed;
}
