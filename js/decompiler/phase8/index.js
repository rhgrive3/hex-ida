/**
 * Phase 8 vertical runner.
 *
 * This is the one place Phase 8 passes are executed and published. Passes never
 * write to the decompiler state themselves: they return results, and this runner
 * publishes them as a single frozen ledger or publishes nothing at all.
 *
 * Publication is all-or-nothing on purpose. The current `PassManager` merges each
 * pass's return value into shared state as it goes, which is fine for the
 * representation passes it was written for but is exactly how a cancelled or
 * failed optimizer leaves half-transformed facts behind (PHASE8_CHECKPOINT_CONTRACTS
 * P8-1 merge blockers). P8-0 establishes the boundary with one identity pass;
 * P8-1 extends the same boundary to staged IR/AST mutation.
 *
 * The published ledger is deterministic: identical input and identical registry
 * produce an identical `publicationDigest`. Wall-clock timings are reported
 * beside it and are deliberately not part of the digest.
 */

import { stableDigest } from '../../core/identity/index.js';
import { REGION_ERASURE_PASS, runRegionErasurePass, isRegionErasurePlan } from './region-erasure-pass.js';
import { PROOF_REWRITE_PASS, runProofRewritePass, isPhase8RewritePlan } from './pass-validation.js';
import { buildRewriteRegistry, passRewritePolicy, rewriteCoverage, REWRITE_REGISTRY_VERSION } from './rewrite-registry.js';
export { preparePhase8RewritePlan, isPhase8RewritePlan } from './pass-validation.js';

import { PHASE8_CONTRACT_VERSION, PASS_STAGES, createPassResult } from './contract.js';
import { bindAnalysisIdentityToIr, canonicalAnalysisIdentity } from './analysis-identity.js';
import {
  IDENTITY_PASS,
  IDENTITY_SOURCE_TRUNCATED_DIAGNOSTIC,
  identityPassObservation,
  runIdentityPass,
} from './identity-pass.js';
import { commitAnalysisState, createAnalysisState, forkAnalysisState, runPassTransaction, seedAnalysisState } from './transaction.js';
import { SCCP_PASS, runSccpPass } from './sccp.js';
import { GVN_PASS, runGvnPass } from './valuenumber.js';
import { DCE_PASS, runDcePass } from './dce.js';
import { INDUCTION_PASS, runInductionPass } from './induction.js';
import { STRUCTURING_PASS, runStructuringPass } from './structuring.js';
import { AGGREGATE_PASS, runAggregatePass } from './aggregates.js';
import { PROVIDER_INTERFACE_VERSION, PROVIDER_PASS, REGISTERED_PROVIDERS, createProvider, runProviderPass } from './providers.js';
import {
  applyStructuredControlProjection,
  readStructuredControlProjection,
  STRUCTURED_CONTROL_PROJECTION_VERSION,
  isAdoptableConditionalRegion,
} from './structured-control-projection.js';
import {
  LOOP_CONTROL_PROJECTION_VERSION,
  LOOP_PROJECTION_CANCELLED,
  LOOP_PROJECTION_RULE,
  isAdoptableLoopRegion,
  projectNaturalLoops,
  proveNaturalLoopRegion,
} from './loop-control-projection.js';

export {
  applyStructuredControlProjection,
  readStructuredControlProjection,
  STRUCTURED_CONTROL_PROJECTION_VERSION,
  isAdoptableConditionalRegion,
  LOOP_CONTROL_PROJECTION_VERSION,
  LOOP_PROJECTION_CANCELLED,
  LOOP_PROJECTION_RULE,
  isAdoptableLoopRegion,
  projectNaturalLoops,
  proveNaturalLoopRegion,
};

export { PHASE8_CONTRACT_VERSION, PASS_STAGES } from './contract.js';
export { createPassDescriptor, createPassResult, unchangedResult, isCanonicalPassResult, ANALYSIS_KEYS, PASS_STATUSES, COMPLETENESS, BUDGET_CLASSES } from './contract.js';
export { createPhase8ArtifactDescriptor, PHASE8_ARTIFACT_KINDS, PHASE8_ARTIFACT_SCHEMA_VERSION } from './artifact-identity.js';
export { commitAnalysisState, createAnalysisState, forkAnalysisState, invalidationFor, runPassTransaction, seedAnalysisState, transactionDigest } from './transaction.js';
export { SCCP_PASS, describeSccp, runSccpPass } from './sccp.js';
export {
  cardinality, contains, describeRange, emptyFact, emptyRange, evaluateBinaryFact,
  evaluateBinaryRange, factFromRange, fullFact, fullRange, intersectRange, isEmpty,
  isFull, join, joinFacts, normalizeCongruence, rangeOf, refineComparisonFacts,
  refineFactByComparison, sameFact, sameRange, singleton, singletonFact,
  signExtendFact, signExtendRange, truncateFact, truncateRange, widen, widenFacts,
  zeroExtendFact, zeroExtendRange,
} from './range.js';
export { GVN_PASS, loadIsReusable, runGvnPass } from './valuenumber.js';
export { DCE_PASS, observableEffectReason, runDcePass } from './dce.js';
export { INDUCTION_PASS, INDUCTION_SUMMARY_VERSION, classifyLoop, describeLoopFacts, readGuardPredicate, resolveStep, runInductionPass, tripCountOf } from './induction.js';
export { PROVIDER_PASS, PROVIDER_INTERFACE_VERSION, PROVIDER_HINT_KINDS, HINT_STATUSES, REGISTERED_PROVIDERS, ARRAY_TRAVERSAL_PROVIDER, COUNTED_LOOP_PROVIDER, createProvider, describeProviderHints, judgeHint, providerAuthorityFailures, providerView, runProviderPass } from './providers.js';
export { AGGREGATE_PASS, AGGREGATE_SUMMARY_VERSION, AGGREGATE_KINDS, CERTAINTIES, candidatesFor, certaintyOf, describeRegion, forcedContradictions, regionIdentityOf, runAggregatePass } from './aggregates.js';
export { STRUCTURING_PASS, STRUCTURING_SUMMARY_VERSION, EDGE_CONSTRUCTS, accountEdges, classifyEdge, describeStructuring, edgeAccountingFailures, observableEffectsIn, runStructuringPass, successorEdgesOf } from './structuring.js';

/**
 * The Phase 8 pass registry.
 *
 * Order is derived from the declared stage, not from the order of this array,
 * so adding a pass in the wrong place cannot silently reorder the pipeline.
 * Later checkpoints append their passes here; nothing else registers passes.
 */
// Callback-free deadline check used only at the final publication boundary.
const PUBLICATION_DEADLINES = new WeakMap();

const REGISTERED = Object.freeze([
  Object.freeze({ descriptor: IDENTITY_PASS, run: runIdentityPass, observe: identityPassObservation }),
  Object.freeze({ descriptor: SCCP_PASS, run: runSccpPass }),
  Object.freeze({ descriptor: GVN_PASS, run: runGvnPass }),
  Object.freeze({ descriptor: DCE_PASS, run: runDcePass }),
  Object.freeze({ descriptor: INDUCTION_PASS, run: runInductionPass }),
  Object.freeze({ descriptor: AGGREGATE_PASS, run: runAggregatePass }),
  Object.freeze({ descriptor: STRUCTURING_PASS, run: runStructuringPass }),
  Object.freeze({ descriptor: PROVIDER_PASS, run: runProviderPass }),
]);
// `pass-validation.js` re-exports the solver-backed proof plan, while the
// proof plan imports transaction helpers from this module family. Constructing
// the registry at module evaluation time therefore reads the proof descriptor
// through a temporal dead zone when this entry point is imported directly.
// Keep the registry deterministic, but initialize it on first use after the
// dependency cycle has completed.
let rewriteRegistryCache = null;
function rewriteRegistry() {
  rewriteRegistryCache ??= buildRewriteRegistry([...REGISTERED, { descriptor:PROOF_REWRITE_PASS }, { descriptor:REGION_ERASURE_PASS }]);
  return rewriteRegistryCache;
}
export function phase8RewriteRegistry() { return rewriteRegistry(); }

/**
 * Stages that run on the default interactive decompile.
 *
 * Only the canonical-facts stage. Optimizer stages are demand-driven: running a
 * whole middle end on every function the user scrolls past is the eager
 * whole-binary optimization the architecture rules out. The default stage uses
 * a deterministic work budget, so publication cannot depend on whether the
 * host happens to schedule this function quickly or slowly.
 *
 * A caller that wants the optimizer facts asks for them and gets a budget that
 * matches the work.
 */
export const INTERACTIVE_STAGES = Object.freeze(['canonical-facts']);

// The ordinary pipeline has no wall-clock acceptance rule.  A fixed work
// budget bounds the same deterministic pass graph on every machine; callers
// that explicitly provide `timeBudgetMs` still get the documented deadline and
// cancellation semantics.
export const PHASE8_DEFAULT_WORK_BUDGET = 1_000_000;

/**
 * Orders passes within one stage so a producer runs before its consumers.
 *
 * Stage order alone is not enough: two passes in the same stage can still depend
 * on each other, and sorting by id would run them in whatever order their names
 * happen to fall in. That is the "stage dependencies encoded only by incidental
 * array order" the P8-1 merge blockers reject.
 *
 * Ties break on id, so the order is deterministic. A cycle is an error rather
 * than an arbitrary choice.
 */
function orderWithinStage(passes) {
  const remaining = [...passes].sort((left, right) => (left.descriptor.id < right.descriptor.id ? -1 : left.descriptor.id > right.descriptor.id ? 1 : 0));
  const ordered = [];
  const satisfied = new Set();
  while (remaining.length > 0) {
    const index = remaining.findIndex(({ descriptor }) => descriptor.consumes.every((key) => {
      // A key nobody in this stage produces must come from an earlier stage or
      // from the seeded state; either way it does not constrain this ordering.
      const producedHere = remaining.some((candidate) => candidate.descriptor.produces.includes(key));
      return !producedHere || satisfied.has(key);
    }));
    if (index < 0) {
      const stuck = remaining.map(({ descriptor }) => descriptor.id).join(', ');
      throw new TypeError(`phase8-pass-dependency-cycle:${stuck}`);
    }
    const [next] = remaining.splice(index, 1);
    for (const key of next.descriptor.produces) satisfied.add(key);
    ordered.push(next);
  }
  return ordered;
}

const KNOWN_PASS_STAGES = new Set(PASS_STAGES);
const EMPTY_PROVIDERS = Object.freeze([]);
const staticPassListCache = new Map();
const staticPassListMeta = new WeakMap();

function computeOrderedPasses(registry, enabled) {
  const selected = enabled == null ? registry : registry.filter(({ descriptor }) => enabled.has(descriptor.stage));
  const byStage = new Map();
  for (const pass of selected) {
    if (!byStage.has(pass.descriptor.stageIndex)) byStage.set(pass.descriptor.stageIndex, []);
    byStage.get(pass.descriptor.stageIndex).push(pass);
  }
  return Object.freeze([...byStage.keys()].sort((left, right) => left - right)
    .flatMap((stageIndex) => orderWithinStage(byStage.get(stageIndex))));
}

function registerStaticPassList(key, passes) {
  const hasProviderPass = passes.some(({ descriptor }) => descriptor.id === PROVIDER_PASS.id);
  staticPassListCache.set(key, passes);
  staticPassListMeta.set(passes, {
    hasProviderPass,
    noProviderDigest: null,
    defaultProvidersDigest: null,
    emptyProvidersDigest: null,
  });
  return passes;
}

// Pre-sort the static registered pass lists once at module load for both the
// default interactive stage and the full registered set.
registerStaticPassList('*|0', computeOrderedPasses(REGISTERED, null));
registerStaticPassList(`${INTERACTIVE_STAGES[0]}|0`, computeOrderedPasses(REGISTERED, new Set(INTERACTIVE_STAGES)));

export function phase8Passes({ stages = null, proofRewritePlan = null, regionErasurePlan = null } = {}) {
  const planFlags = (proofRewritePlan != null ? 1 : 0) | (regionErasurePlan != null ? 2 : 0);
  const stageKey = stages == null
    ? '*'
    : (stages === INTERACTIVE_STAGES ? INTERACTIVE_STAGES[0] : [...new Set(stages)].sort().join(','));
  const cacheKey = `${stageKey}|${planFlags}`;
  const cached = staticPassListCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const enabled = stages == null ? null : new Set(stages);
  const registry = planFlags === 0
    ? REGISTERED
    : [...REGISTERED,
      ...(proofRewritePlan == null ? [] : [Object.freeze({ descriptor: PROOF_REWRITE_PASS, run: runProofRewritePass })]),
      ...(regionErasurePlan == null ? [] : [Object.freeze({ descriptor: REGION_ERASURE_PASS, run: runRegionErasurePass })])];
  return registerStaticPassList(cacheKey, computeOrderedPasses(registry, enabled));
}

function canonicalProviderSnapshot(provider) {
  if (provider == null || typeof provider !== 'object' || Array.isArray(provider)) {
    throw new TypeError('phase8-provider-invalid');
  }
  // Read every caller-owned authority field exactly once. The returned object is
  // the only provider identity/execution authority used by the rest of a
  // vertical, so stateful accessors cannot describe one registry to the digest
  // and another registry to execution/publication.
  const id = provider.id;
  const version = provider.version;
  const interfaceVersion = provider.interfaceVersion;
  const kinds = provider.kinds;
  const refine = provider.refine;
  if (!Number.isSafeInteger(interfaceVersion) || interfaceVersion <= 0) {
    throw new TypeError('phase8-provider-interface-version-required');
  }
  const canonical = createProvider({ id, version, kinds, refine });
  return Object.freeze({ ...canonical, interfaceVersion });
}

function providerRegistryMaterial(providers) {
  const material = [...providers]
    .map((provider) => ({
      id: provider.id,
      version: provider.version,
      interfaceVersion: provider.interfaceVersion,
      kinds: [...(provider.kinds ?? [])].sort(),
    }))
    .sort((left, right) => {
      const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
      return cmp(left.id, right.id)
        || cmp(String(left.version), String(right.version))
        || cmp(String(left.interfaceVersion), String(right.interfaceVersion))
        || cmp(left.kinds.join(','), right.kinds.join(','));
    });

  for (let index = 1; index < material.length; index += 1) {
    if (material[index - 1].id === material[index].id) {
      throw new TypeError(`phase8-provider-id-duplicate:${material[index].id}`);
    }
  }
  return material;
}

/**
 * Identity of the whole optimizer set.
 *
 * Adding, removing or changing the contract of any pass changes this digest,
 * which is part of Phase 8 artifact key material. Provider identity is included
 * only when the provider pass is present, so provider refinements cannot leave
 * stale provider-derived artifacts behind or invalidate unrelated stage sets.
 */
let defaultCanonicalProvidersCache = null;
function defaultCanonicalProviders() {
  defaultCanonicalProvidersCache ??= Object.freeze([...REGISTERED_PROVIDERS].map(canonicalProviderSnapshot));
  return defaultCanonicalProvidersCache;
}

export function passRegistryDigest(passes = phase8Passes(), providers = REGISTERED_PROVIDERS) {
  const meta = staticPassListMeta.get(passes);
  if (meta !== undefined) {
    if (!meta.hasProviderPass) {
      if (meta.noProviderDigest !== null) return meta.noProviderDigest;
    } else if (providers === REGISTERED_PROVIDERS || (defaultCanonicalProvidersCache !== null && providers === defaultCanonicalProvidersCache)) {
      if (meta.defaultProvidersDigest !== null) return meta.defaultProvidersDigest;
    } else if (Array.isArray(providers) && providers.length === 0) {
      if (meta.emptyProvidersDigest !== null) return meta.emptyProvidersDigest;
    }
  }
  const hasProviderPass = meta !== undefined ? meta.hasProviderPass : passes.some(({ descriptor }) => descriptor.id === PROVIDER_PASS.id);
  const providerRegistry = hasProviderPass ? providerRegistryMaterial(providers) : null;
  const digest = stableDigest(passes.map(({ descriptor }) => ({
    id: descriptor.id,
    version: descriptor.version,
    stage: descriptor.stage,
    budgetClass: descriptor.budgetClass,
    consumes: descriptor.consumes,
    preserves: descriptor.preserves,
    invalidates: descriptor.invalidates,
    produces: descriptor.produces,
    contractVersion: descriptor.contractVersion,
    rewriteRegistryVersion: REWRITE_REGISTRY_VERSION,
    rewritePolicy: passRewritePolicy(descriptor),
    ...(descriptor.id === PROVIDER_PASS.id ? {
      providerInterfaceVersion: PROVIDER_INTERFACE_VERSION,
      providers: providerRegistry,
    } : {}),
  })));
  if (meta !== undefined) {
    if (!meta.hasProviderPass) meta.noProviderDigest = digest;
    else if (providers === REGISTERED_PROVIDERS || (defaultCanonicalProvidersCache !== null && providers === defaultCanonicalProvidersCache)) meta.defaultProvidersDigest = digest;
    else if (Array.isArray(providers) && providers.length === 0) meta.emptyProvidersDigest = digest;
  }
  return digest;
}

const COMPLETENESS_RANK = Object.freeze({ complete: 2, partial: 1, unknown: 0 });

function weakestCompleteness(values) {
  if (values.length === 0) return 'complete';
  return values.reduce((weakest, value) => (
    COMPLETENESS_RANK[value] < COMPLETENESS_RANK[weakest] ? value : weakest
  ), 'complete');
}

function inheritedSourcePartialIdentity(result) {
  return result?.passId === IDENTITY_PASS.id
    && result.completeness === 'partial'
    && result.status === 'unchanged'
    && result.changed === false
    && result.stopReason === 'source-ir-truncated'
    && result.transforms.length === 0
    && result.invalidated.length === 0;
}

function passExecutionCompleteness(result) {
  // The identity pass can finish normally while honestly reporting that its
  // input facts were source-partial. That inherited knowledge limit belongs in
  // sourceCompleteness; it does not mean the registered pass missed its fixed
  // point over the facts it received.
  return inheritedSourcePartialIdentity(result) ? 'complete' : result.completeness;
}

function sourceKnowledge(ir) {
  if (ir == null) {
    return Object.freeze({
      sourceCompleteness: 'unknown',
      sourceStopReason: null,
      sourceDiagnostics: Object.freeze([]),
    });
  }
  const truncated = ir.truncated === true;
  return Object.freeze({
    sourceCompleteness: truncated ? 'partial' : 'complete',
    sourceStopReason: truncated ? 'source-ir-truncated' : null,
    sourceDiagnostics: Object.freeze(truncated ? [IDENTITY_SOURCE_TRUNCATED_DIAGNOSTIC] : []),
  });
}

function aborted(budget) {
  try { return typeof budget?.shouldAbort === 'function' && budget.shouldAbort() === true; }
  // A cancellation predicate that throws is treated as cancelled, never as
  // permission to continue.
  catch { return true; }
}

function clock() {
  return globalThis.performance?.now ? globalThis.performance.now() : Date.now();
}

/**
 * A ledger that was not published. It still carries a reason, because a Phase 8
 * result that is simply absent is indistinguishable from a Phase 8 that never
 * ran, and "unknown stays explicit" is a non-negotiable principle.
 */
function withheldLedgerBase(status, reason, diagnostics, registryDigest, analysisVersions = null, rewriteCoverage = null, source = null, enabledStages = null) {
  const ledger = {
    contractVersion: PHASE8_CONTRACT_VERSION,
    registryDigest,
    status,
    published: false,
    completeness: 'unknown',
    degraded: true,
    enabledStages: Object.freeze(enabledStages == null ? [...PASS_STAGES] : [...enabledStages]),
    passes: Object.freeze([]),
    transformCount: 0,
    rewriteCoverage,
    produced: Object.freeze([]),
    invalidated: Object.freeze([]),
    diagnostics: Object.freeze(diagnostics),
    observations: Object.freeze({}),
    sourceCompleteness: source?.sourceCompleteness ?? 'unknown',
    sourceStopReason: source?.sourceStopReason ?? null,
    sourceDiagnostics: Object.freeze([...(source?.sourceDiagnostics ?? [])]),
    // The state is unchanged, so before and after are the same snapshot. Saying
    // so explicitly is what lets a consumer prove nothing was committed.
    analysisVersions: analysisVersions == null ? null : Object.freeze({ before: analysisVersions, after: analysisVersions }),
    stopReason: reason,
  };
  ledger.publicationDigest = stableDigest({ ...ledger, publicationDigest: undefined });
  return Object.freeze(ledger);
}

/**
 * Runs every registered Phase 8 pass over one function's canonical facts.
 *
 * Returns `{ ledger, timings, analysis }`. `ledger` is deterministic and safe to
 * publish or key an artifact with; `timings` is observational; `analysis` is the
 * authoritative state after the transactions committed.
 *
 * Cancellation and pass failure withhold the whole ledger. A partially executed
 * optimizer set is not a smaller optimizer set — it is an unknown one. The
 * per-pass transaction has already guaranteed that nothing was committed in
 * those cases, so the withheld ledger and the untouched state agree.
 */
export function runPhase8Vertical(context = {}, budget = {}) {
  const enabledStages = context.enabledStages ?? null;
  // A stage selector is an explicit caller contract: any unknown stage name
  // (typo, renamed stage) must fail closed instead of silently selecting no
  // passes and publishing a "complete" ledger for work that never ran (#5464).
  if (enabledStages != null) {
    if (!Array.isArray(enabledStages)) throw new TypeError('phase8-enabled-stages-invalid');
    for (const stage of enabledStages) {
      if (!KNOWN_PASS_STAGES.has(stage)) throw new TypeError(`phase8-enabled-stage-unknown:${stage}`);
    }
  }
  const proofRewritePlan = context.proofRewritePlan ?? context.opts?.phase8RewritePlan;
  const regionErasurePlan = context.regionErasurePlan ?? context.opts?.phase8RegionErasurePlan;
  let source = sourceKnowledge(null);
  const passes = phase8Passes({ stages: enabledStages, proofRewritePlan, regionErasurePlan });
  const withheldLedger = (status, reason, diagnostics, digest, versions = null) =>
    withheldLedgerBase(status,reason,diagnostics,digest,versions,
      rewriteCoverage(rewriteRegistry(),passes,[],false,reason), source, enabledStages);
  // The digest covers the passes and refinement providers that actually ran.
  // Disabled/custom provider sets therefore cannot reuse a provider artifact
  // produced under a different refinement registry. Provider-free stage sets
  // must not observe provider authority at all; provider-bearing sets snapshot
  // that authority once so accessors cannot change execution after digest.
  const passMeta = staticPassListMeta.get(passes);
  const hasProviderPass = passMeta !== undefined ? passMeta.hasProviderPass : passes.some(({ descriptor }) => descriptor.id === PROVIDER_PASS.id);
  const configuredProviders = !hasProviderPass || context.opts?.phase8Providers === false
    ? EMPTY_PROVIDERS
    : (context.providers ?? REGISTERED_PROVIDERS);
  const providers = !hasProviderPass || configuredProviders === EMPTY_PROVIDERS
    ? EMPTY_PROVIDERS
    : configuredProviders === REGISTERED_PROVIDERS
      ? defaultCanonicalProviders()
      : Object.freeze([...configuredProviders].map(canonicalProviderSnapshot));
  const registryDigest = passRegistryDigest(passes, providers);
  const cancelledBeforeStart = (analysis, versions) => ({
    ledger: withheldLedger('cancelled', 'cancelled-before-start', [{
      severity: 'info',
      code: 'phase8.cancelled',
      message: 'Phase 8 was cancelled before any pass started.',
      reason: 'The decompiler budget was already exhausted when the Phase 8 stage was reached.',
    }], registryDigest, versions),
    timings: Object.freeze([]),
    analysis,
  });
  const suppliedAnalysis = context.analysis;
  const externallyProvidedAnalysis = suppliedAnalysis != null;
  // A cancelled request needs no new facts. In particular, seeding can scan a
  // large function's values to discover provenance before the first pass runs.
  if (!externallyProvidedAnalysis && aborted(budget)) {
    const empty = createAnalysisState();
    return cancelledBeforeStart(empty, empty.snapshot());
  }
  const contextDescriptors = Object.getOwnPropertyDescriptors(context);
  delete contextDescriptors.providers;
  const providerContext = Object.create(Object.getPrototypeOf(context), {
    ...contextDescriptors,
    providers: { value: providers, enumerable: true, configurable: true },
  });
  let authoritative;
  try {
    const ir = context.ir;
    source = sourceKnowledge(ir);
    authoritative = externallyProvidedAnalysis ? suppliedAnalysis : seedAnalysisState(ir, { types: context.types ?? null });
  } catch (error) {
    // Seeding reads upstream facts. If reading them throws, Phase 8 knows
    // nothing about this function and must say so rather than proceeding with a
    // half-built state.
    return {
      ledger: withheldLedger('failed', 'analysis-seed-failed', [{
        severity: 'error',
        code: 'phase8.seed.failed',
        message: 'Phase 8 could not read the canonical analysis facts for this function.',
        reason: String(error?.message ?? error),
      }], registryDigest, null),
      timings: Object.freeze([]),
      analysis: null,
    };
  }
  const before = authoritative.snapshot();

  if (aborted(budget)) return cancelledBeforeStart(authoritative, before);

  let analysis;
  const forkPrivateAnalysis = () => {
    try {
      return forkAnalysisState(authoritative);
    } catch (error) {
      return { __forkError: error };
    }
  };
  if (externallyProvidedAnalysis) {
    // Caller-supplied analysis state is always forked up front so a partial
    // optimizer set cannot mutate or replace authoritative facts.
    const forked = forkPrivateAnalysis();
    if (forked?.__forkError) {
      return {
        ledger: withheldLedger('failed', 'analysis-fork-failed', [{
          severity: 'error',
          code: 'phase8.analysis.fork-failed',
          message: 'Phase 8 could not create an isolated analysis snapshot.',
          reason: String(forked.__forkError?.message ?? forked.__forkError),
        }], registryDigest, before),
        timings: Object.freeze([]),
        analysis: authoritative,
      };
    }
    analysis = forked;
  } else {
    // Freshly seeded state is already private to this vertical; defer forking
    // until a pass that can mutate analysis state is about to execute.
    analysis = authoritative;
  }
  // Scalar passes share one identity proof for this isolated, non-mutating
  // vertical. The identity module itself never caches by object; direct callers
  // and later runs always re-derive it from the current IR.
  const needsScalarIdentity = passes.some(({ descriptor }) =>
    ['phase8.sccp', 'phase8.gvn', 'phase8.induction'].includes(descriptor.id));
  const needsProjectionIdentity = enabledStages?.some((stage) =>
    stage === 'structuring' || stage === 'rendering') === true;
  const resolvedAnalysisIdentity = needsScalarIdentity || needsProjectionIdentity
    ? canonicalAnalysisIdentity({ ...providerContext, analysis: authoritative }) : null;
  const analysisIdentityBinding = bindAnalysisIdentityToIr(context.ir, resolvedAnalysisIdentity);
  const passContext = {
    ...providerContext,
    analysis,
    resolvedAnalysisIdentity,
    requireRewritePolicy: true,
  };
  const results = [];
  const timings = [];
  const observations = {};
  const invalidated = new Set();
  for (const pass of passes) {
    if (analysis === authoritative && (pass.descriptor.produces.length > 0 || pass.descriptor.invalidates.length > 0)) {
      const forked = forkPrivateAnalysis();
      if (forked?.__forkError) {
        return {
          ledger: withheldLedger('failed', 'analysis-fork-failed', [{
            severity: 'error',
            code: 'phase8.analysis.fork-failed',
            message: 'Phase 8 could not create an isolated analysis snapshot.',
            reason: String(forked.__forkError?.message ?? forked.__forkError),
          }], registryDigest, before),
          timings: Object.freeze(timings),
          analysis: authoritative,
        };
      }
      analysis = forked;
      passContext.analysis = analysis;
    }
    const started = clock();
    const outcome = runPassTransaction(analysis, pass, passContext, budget);
    timings.push({ passId: pass.descriptor.id, elapsedMs: clock() - started });

    if (!outcome.committed) {
      const reason = outcome.stopReason ?? 'unknown';
      // A missing declared input is not a failure: it is an honest unsupported
      // answer for that pass, and the rest of the set may still be meaningful.
      if (reason.startsWith('missing-input:')) {
        results.push(createPassResult({
          descriptor: pass.descriptor,
          status: 'unsupported',
          changed: false,
          completeness: 'unknown',
          stopReason: reason,
          diagnostics: [{
            severity: 'info',
            code: 'phase8.pass.missing-input',
            message: `Phase 8 pass did not run: ${pass.descriptor.id}`,
            reason: `A declared input analysis is unavailable (${reason.slice('missing-input:'.length)}); the pass refuses to improvise a substitute.`,
          }],
        }));
        continue;
      }
      // Cancellation or failure. Nothing was committed, and nothing is published.
      const cancelled = reason.startsWith('cancelled');
      return {
        ledger: withheldLedger(cancelled ? 'cancelled' : 'failed', `${cancelled ? '' : 'pass-failed:'}${cancelled ? reason : pass.descriptor.id}`, [{
          severity: cancelled ? 'info' : 'error',
          code: cancelled ? 'phase8.cancelled' : 'phase8.pass.failed',
          message: cancelled
            ? 'Phase 8 was cancelled part way through the pass set.'
            : `Phase 8 pass failed: ${pass.descriptor.id}`,
          reason,
        }], registryDigest, before),
        timings: Object.freeze(timings),
        analysis: authoritative,
      };
    }

    // Provider failures are intentionally local to the optional refinement
    // layer. Their partial providerHints artifact is useful audit evidence and
    // must not withhold the complete generic result. Other incomplete passes
    // still discard the private vertical, so budget/cancel/truncation cannot
    // publish a mixed or partial optimizer set.
    const providerPartial = pass.descriptor.id === 'phase8.providers'
      && outcome.result.status === 'changed'
      && outcome.result.completeness === 'partial';
    const inheritedSourcePartial = inheritedSourcePartialIdentity(outcome.result);
    if (!providerPartial && !inheritedSourcePartial
      && (outcome.result.completeness !== 'complete' || outcome.result.status === 'degraded')) {
      return {
        ledger: withheldLedger('cancelled', `pass-incomplete:${pass.descriptor.id}`, [{
          severity: 'warning',
          code: 'phase8.pass.incomplete',
          message: `Phase 8 pass did not reach a complete fixed point: ${pass.descriptor.id}`,
          reason: `The pass reported completeness=${outcome.result.completeness} and its private state was discarded.`,
        }], registryDigest, before),
        timings: Object.freeze(timings),
        analysis: authoritative,
      };
    }

    results.push(outcome.result);
    for (const key of outcome.invalidated) invalidated.add(key);
    if (typeof pass.observe === 'function') observations[pass.descriptor.id] = pass.observe(passContext);
  }

  const diagnostics = results.flatMap((result) => result.diagnostics);
  const ledger = {
    contractVersion: PHASE8_CONTRACT_VERSION,
    registryDigest,
    status: 'published',
    published: true,
    // Ledger completeness is execution completeness: every pass reached its
    // fixed point over its input. Source knowledge has its own explicit fields.
    completeness: weakestCompleteness(results.map(passExecutionCompleteness)),
    ...source,
    degraded: results.some((result) => result.status === 'degraded'),
    passes: Object.freeze(results),
    transformCount: results.reduce((total, result) => total + result.transforms.length, 0),
    rewriteCoverage: rewriteCoverage(rewriteRegistry(),passes,results,true),
    // Analyses this run produced, so a consumer can tell "the optimizer ran and
    // found nothing" apart from "the optimizer never ran".
    produced: Object.freeze([...new Set(results.flatMap((result) => result.produced))].sort()),
    invalidated: Object.freeze([...invalidated].sort()),
    diagnostics: Object.freeze(diagnostics),
    observations: Object.freeze(observations),
    enabledStages: Object.freeze(enabledStages == null ? [...PASS_STAGES] : [...enabledStages]),
    // Analysis versions before and after. Invalidation is a property a consumer
    // can check, not a claim it has to believe.
    analysisVersions: Object.freeze({ before, after: analysis.snapshot() }),
    stopReason: null,
  };
  ledger.publicationDigest = stableDigest({ ...ledger, publicationDigest: undefined });
  if (aborted(budget) || (proofRewritePlan != null && !isPhase8RewritePlan(proofRewritePlan, context))
    || (regionErasurePlan != null && !isRegionErasurePlan(regionErasurePlan, context))) {
    return {
      ledger: withheldLedger('cancelled', 'cancelled-or-stale-before-publication', [], registryDigest, before),
      timings: Object.freeze(timings), analysis: authoritative,
    };
  }
  if (PUBLICATION_DEADLINES.get(budget)?.()) {
    return {
      ledger: withheldLedger('cancelled', 'deadline-before-publication', [], registryDigest, before),
      timings: Object.freeze(timings), analysis: authoritative,
    };
  }
  if (analysis !== authoritative && !commitAnalysisState(authoritative, analysis, before)) {
    return {
      ledger: withheldLedger('failed', 'analysis-concurrent-change', [{
        severity: 'error',
        code: 'phase8.analysis.concurrent-change',
        message: 'Phase 8 discarded its private result because authoritative analysis changed during the run.',
        reason: 'The initial analysis version snapshot no longer matches the commit boundary.',
      }], registryDigest, before),
      timings: Object.freeze(timings),
      analysis: authoritative,
    };
  }
  return {
    ledger: Object.freeze(ledger),
    timings: Object.freeze(timings),
    analysis: authoritative,
    analysisIdentityBinding,
  };
}

/**
 * Runs the Phase 8 vertical with its own budget.
 *
 * Phase 8 deliberately does not share the representation passes' deadline. The
 * existing `PassManager` deadline is a fixed-point/rewrite allowance, and simply
 * inserting a Phase 8 stage into it made two budget-saturated corpus functions
 * lose rewrite iterations — the same pseudocode, but a measurably different
 * rewrite fixed point. A middle-end that degrades the existing output merely by
 * being present is not a no-op, and "performance work must not trade correctness
 * for confidence" is a Master Architecture invariant.
 *
 * So Phase 8 gets a separate, declared allowance. Its cost is visible in the
 * active-function latency budget rather than hidden by taking it from another
 * pass.
 */
export function runPhase8Stage(context = {}, options = {}) {
  const stages = options.stages ?? INTERACTIVE_STAGES;
  const hasCustomClock = typeof options.clock === 'function' || typeof context.opts?.transformClock === 'function';
  const readClock = typeof options.clock === 'function' ? options.clock
    : typeof context.opts?.transformClock === 'function' ? context.opts.transformClock : clock;
  const started = readClock();
  const external = typeof options.shouldAbort === 'function' ? options.shouldAbort
    : typeof context.opts?.shouldAbort === 'function' ? context.opts.shouldAbort : null;
  const explicitTimeBudget = options.timeBudgetMs != null;
  const parsedTimeBudget = explicitTimeBudget && typeof options.timeBudgetMs === 'number' ? options.timeBudgetMs : null;
  // Invalid explicit deadlines fail closed as an immediate cancellation. A
  // NaN deadline would otherwise never compare true and silently disable the
  // caller's requested resource bound.
  const timeBudgetMs = explicitTimeBudget && Number.isFinite(parsedTimeBudget)
    ? Math.max(0, parsedTimeBudget) : explicitTimeBudget ? 0 : null;
  const hasExplicitInheritedDeadline = options.deadline !== undefined && options.deadline !== null
    || (context.opts?.transformDeadline !== undefined && context.opts?.transformDeadline !== null);
  const inheritedDeadline = options.deadline ?? context.opts?.transformDeadline ?? null;
  const validInheritedDeadline = !hasExplicitInheritedDeadline
    ? null
    : (typeof inheritedDeadline === 'number' && Number.isFinite(inheritedDeadline) ? inheritedDeadline : started);
  const localDeadline = explicitTimeBudget ? started + timeBudgetMs : null;
  const deadline = localDeadline == null ? validInheritedDeadline
    : validInheritedDeadline == null ? localDeadline : Math.min(localDeadline, validInheritedDeadline);
  const hasDeadline = deadline != null;
  const deadlineReason = explicitTimeBudget && (validInheritedDeadline == null || localDeadline <= validInheritedDeadline)
    ? 'phase8-time-budget'
    : validInheritedDeadline != null
      ? options.deadlineReason ?? context.opts?.transformDeadlineReason ?? 'transform-safety-ceiling'
      : null;
  const parsedWorkBudget = options.maxWorkItems ?? options.workBudget ?? PHASE8_DEFAULT_WORK_BUDGET;
  const maxWorkItems = Number.isSafeInteger(parsedWorkBudget) && parsedWorkBudget >= 0
    ? parsedWorkBudget : 0;
  let workChecks = 0;
  let workBudgetExceeded = false;
  let deadlineExceeded = false;
  let externalAbort = false;
  const budget = {
    timeBudgetMs,
    deadline,
    deterministic: !hasDeadline,
    maxWorkItems,
    budgetClass: options.budgetClass ?? 'interactive',
    shouldAbort: () => {
      if (external != null) {
        try {
          if (external() === true) { externalAbort = true; return true; }
        } catch {
          externalAbort = true;
          return true;
        }
      }
      if (deadlineExceeded) return true;
      if (hasDeadline && (hasCustomClock || (workChecks & 63) === 0) && readClock() >= deadline) { deadlineExceeded = true; return true; }
      if (workChecks >= maxWorkItems) { workBudgetExceeded = true; return true; }
      workChecks += 1;
      return false;
    },
  };
  PUBLICATION_DEADLINES.set(budget, () => {
    if (!hasDeadline || readClock() < deadline) return false;
    deadlineExceeded = true;
    return true;
  });
  try {
    const outcome = runPhase8Vertical({ ...context, enabledStages: stages }, budget);
    const stopReason = workBudgetExceeded ? 'transform-work-budget'
      : deadlineExceeded ? deadlineReason : null;
    let ledger = outcome.ledger;
    if (stopReason && ledger?.published === false) {
      ledger = { ...ledger, stopReason };
      ledger.publicationDigest = stableDigest({ ...ledger, publicationDigest: undefined });
      ledger = Object.freeze(ledger);
    }
    return { ...outcome, ledger,
      budget: Object.freeze({ maxWorkItems, workChecks, workBudgetExceeded, deadlineExceeded, externalAbort, stopReason }),
      elapsedMs: readClock() - started };
  } finally {
    PUBLICATION_DEADLINES.delete(budget);
  }
}
