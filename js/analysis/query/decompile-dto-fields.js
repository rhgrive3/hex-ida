// @ts-check
/**
 * Field schema of the published decompile DTO (`analysis-query-decompile-presentation-v1`).
 * Shared by the query adapter (js/analysis/query/app-adapter.js) and the
 * off-thread decompile fallback (js/platform/decompile-rpc.js), so a result
 * computed in the engine worker is reduced with exactly the same lists the
 * adapter publishes with. Leaf module on purpose: the worker must not pull in
 * the adapter's import graph.
 */

export const DECOMPILE_PUBLIC_FIELDS = Object.freeze([
  'semantic', 'signature', 'summary', 'pseudocode', 'text', 'code',
  'lines', 'evidence', 'warnings', 'labels', 'coverage',
  'renderProvenance', 'unknownInstructions',
  'completeness', 'partial', 'lossFlags', 'lossReasons', 'wasmAccelerated',
  'codeBreaks', 'returnsImmediately',
]);

// Producer-owned analysis state that is never published. A field is listed here
// because the field itself is internal by contract; its contents are not
// inspected, which is why producer-owned observers such as `ctx.rowOfAddress`
// do not fail the query. A field in neither list is unknown to the schema: it is never
// published, it fails closed when it carries an unclonable value, and it is
// reported as an explicit projection loss otherwise (never a silent drop).
export const DECOMPILE_INTERNAL_FIELDS = Object.freeze([
  'ir', 'ctx', 'types', 'highVariables', 'cAst', 'semanticAst', 'semanticFacts',
  'sourceMap', 'prototype', 'aggregateLayouts', 'rewriteProof', 'rewriteStats',
  'passMetrics', 'phase8', 'phase8Projection', 'metrics', 'importantInputs',
  'importantOutputs', 'sideEffects', 'conditions', 'expressionHistoryBinding',
  'semanticSuppressionHistory', 'semanticControlRenderHistory',
  'semanticStatementRenderHistory',
  'semanticStoreRenderHistory', 'switchRenderHistory', 'legacyFallback',
  'objcSyntax', 'globalEvidence', 'engine', 'fallbackReason', 'nativeWasmUserContext',
  // Engine-RPC limitation metadata; the public DTO carries lossFlags/lossReasons.
  'loss_flags', 'reasons',
  // The engine read every word although the instruction model stopped early.
  'wholeFunction',
]);
