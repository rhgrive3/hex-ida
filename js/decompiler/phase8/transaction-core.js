/**
 * Phase 8 analysis state and pass transactions.
 *
 * A Phase 8 pass never writes to shared state. It reads an authoritative
 * analysis state, stages what it wants to produce, and returns. This module is
 * the only thing that commits, and it commits everything or nothing.
 *
 * That is not defensive style. The existing `PassManager` merges each pass's
 * return value into shared state as the pass returns, so a pass that is
 * cancelled or throws part way through leaves its partial work behind as
 * authoritative fact. With fixed-point optimizers that is the shape of a bug
 * nobody can reproduce: the output depends on when the deadline happened to
 * fire.
 *
 * Invalidation is fail-closed. A pass that changed something invalidates every
 * analysis it did not explicitly promise to preserve. Declaring `invalidates` is
 * still required — it documents intent and is checked — but correctness does not
 * depend on the declaration being complete, because the one thing an author
 * reliably forgets is the analysis they never thought about.
 */

import { stableDigest } from '../../core/identity/index.js';

import { ANALYSIS_KEYS, PHASE8_CONTRACT_VERSION, snapshotCanonicalPassResult, createPassResult } from './contract.js';
import { rewritePolicyFailure } from './rewrite-registry.js';
// DCE registers after module initialization, avoiding a transaction/DCE import
// cycle while preserving the exact descriptor and runner identities.
let canonicalDceRunner = null;
let canonicalDceDescriptor = null;
export function registerDcePassRunner(runner, descriptor) {
  if (typeof runner !== 'function' || descriptor?.id !== 'phase8.dce') {
    throw new TypeError('phase8-dce-runner-invalid');
  }
  if (canonicalDceRunner != null && (canonicalDceRunner !== runner || canonicalDceDescriptor !== descriptor)) {
    throw new TypeError('phase8-dce-runner-already-registered');
  }
  canonicalDceRunner = runner;
  canonicalDceDescriptor = descriptor;
}

// The proof producer binds its private capabilities after this dependency-free
// transaction module has initialized. Keeping this API injectable avoids a
// module-evaluation cycle through the public transaction facade while leaving
// one canonical state/commit engine and one proof authority.
let phase8ProofApi = null;
let phase8RegionProofApi = null;
export function configurePhase8RegionProofApi(api) {
  if (!api || typeof api !== 'object' || typeof api.REGION_ERASURE_PASS !== 'object'
    || typeof api.regionAdmissionReason !== 'function' || typeof api.regionPublicationResult !== 'function') {
    fail('phase8-region-proof-api-invalid');
  }
  if (phase8RegionProofApi) fail('phase8-region-proof-api-already-configured');
  phase8RegionProofApi = Object.freeze({ ...api });
}
export function configurePhase8ProofApi(api) {
  if (!api || typeof api !== 'object') fail('phase8-proof-api-required');
  if (phase8ProofApi) fail('phase8-proof-api-already-configured');
  const required = ['PROOF_REWRITE_PASS', 'proofAdmissionReason', 'proofPublicationResult',
    'attachValidatedRewriteMetadata', 'recomputeEquivalenceProofId', 'validatedRewriteMetadataFor',
    'hasCanonicalEquivalenceAuthority'];
  if (required.some((key) => typeof api[key] !== (key === 'PROOF_REWRITE_PASS' ? 'object' : 'function'))) {
    fail('phase8-proof-api-invalid');
  }
  phase8ProofApi = Object.freeze({ ...api });
}

function fail(code) { throw new TypeError(code); }

const ANALYSIS_SET = new Set(ANALYSIS_KEYS);
const ANALYSIS_MUTATORS = new WeakMap();
const ANALYSIS_LINEAGE = new WeakMap();
const COMMITTED_PROOF_OVERLAYS = new WeakMap();
const COMMITTED_REGION_OVERLAYS = new WeakMap();
const COMMITTED_DCE_ARTIFACTS = new WeakMap();


/**
 * The authoritative analysis state.
 *
 * Every entry carries a version. A version is what lets a consumer say "the fact
 * I cached was derived from ssa@3 and ssa is now at 4", which is the difference
 * between reuse and stale reuse.
 */
export function createAnalysisState(initial = {}, initialVersions = null) {
  const values = new Map();
  const versions = new Map();
  for (const key of ANALYSIS_KEYS) {
    const present = Object.hasOwn(initial, key);
    const requestedVersion = initialVersions?.[key];
    const version = Number.isInteger(requestedVersion) && requestedVersion >= 0
      ? requestedVersion : (present ? 1 : 0);
    values.set(key, present ? initial[key] : null);
    versions.set(key, version);
  }

  const api = {
    get(key) {
      if (!ANALYSIS_SET.has(key)) fail(`phase8-analysis-unknown-key:${key}`);
      return values.get(key);
    },
    version(key) {
      if (!ANALYSIS_SET.has(key)) fail(`phase8-analysis-unknown-key:${key}`);
      return versions.get(key);
    },
    /** A version-only view. Comparing two snapshots shows exactly what moved. */
    snapshot() {
      return Object.freeze(Object.fromEntries(ANALYSIS_KEYS.map((key) => [key, versions.get(key)])));
    },
    /** Present analyses, for a consumer deciding what it may rely on. */
    available() {
      return Object.freeze(ANALYSIS_KEYS.filter((key) => versions.get(key) > 0 && values.get(key) != null));
    },
  };
  Object.freeze(api);
  ANALYSIS_MUTATORS.set(api, Object.freeze({
    write(key, value) {
      values.set(key, value);
      versions.set(key, versions.get(key) + 1);
    },
    drop(key) {
      if (versions.get(key) === 0 || values.get(key) == null) return false;
      values.set(key, null);
      versions.set(key, versions.get(key) + 1);
      return true;
    },
  }));
  return api;
}

function analysisMutators(state) {
  const mutators = ANALYSIS_MUTATORS.get(state);
  if (mutators == null) fail('phase8-analysis-state-required');
  return mutators;
}

/** Clone an authoritative state without resetting the evidence versions. */
export function forkAnalysisState(source) {
  if (source == null || typeof source.snapshot !== 'function' || typeof source.get !== 'function' || !ANALYSIS_MUTATORS.has(source)) {
    fail('phase8-analysis-state-required');
  }
  const versions = source.snapshot();
  const initial = {};
  for (const key of ANALYSIS_KEYS) if (versions[key] > 0 && source.get(key) != null) initial[key] = source.get(key);
  const working = createAnalysisState(initial, versions);
  if (COMMITTED_PROOF_OVERLAYS.has(source)) {
    COMMITTED_PROOF_OVERLAYS.set(working, COMMITTED_PROOF_OVERLAYS.get(source));
  }
  if (COMMITTED_DCE_ARTIFACTS.has(source)) COMMITTED_DCE_ARTIFACTS.set(working, COMMITTED_DCE_ARTIFACTS.get(source));
  if (COMMITTED_REGION_OVERLAYS.has(source)) COMMITTED_REGION_OVERLAYS.set(working, COMMITTED_REGION_OVERLAYS.get(source));
  ANALYSIS_LINEAGE.set(working, Object.freeze({
    source,
    before: Object.freeze(Object.fromEntries(ANALYSIS_KEYS.map((key) => [key, versions[key]]))),
  }));
  return working;
}

/**
 * Commit a private vertical state while preserving the exact version delta.
 * The snapshot guard makes a concurrent writer a failed publication rather
 * than silently overwriting newer authoritative evidence.
 */
export function commitAnalysisState(target, working, before) {
  if (target == null || working == null || before == null) return false;
  const targetMutators = ANALYSIS_MUTATORS.get(target);
  if (targetMutators == null) return false;
  const workingMutators = ANALYSIS_MUTATORS.get(working);
  if (workingMutators == null) return false;
  const lineage = ANALYSIS_LINEAGE.get(working);
  if (lineage == null || lineage.source !== target) return false;
  if (ANALYSIS_KEYS.some((key) => lineage.before[key] !== before[key])) return false;
  const current = target.snapshot();
  if (ANALYSIS_KEYS.some((key) => current[key] !== before[key])) return false;
  for (const key of ANALYSIS_KEYS) {
    const delta = working.version(key) - before[key];
    if (delta < 0) return false;
    if (delta === 0) continue;
    const finalValue = working.get(key);
    for (let step = 0; step < delta; step += 1) {
      const last = step === delta - 1;
      if (last && finalValue == null && target.get(key) != null) targetMutators.drop(key);
      else targetMutators.write(key, last ? finalValue : null);
    }
  }
  if (COMMITTED_PROOF_OVERLAYS.has(working)
    && working.get('provedRewrites') === COMMITTED_PROOF_OVERLAYS.get(working)) {
    COMMITTED_PROOF_OVERLAYS.set(target, COMMITTED_PROOF_OVERLAYS.get(working));
  } else {
    COMMITTED_PROOF_OVERLAYS.delete(target);
  }
  if (COMMITTED_DCE_ARTIFACTS.has(working) && working.get('deadCode') === COMMITTED_DCE_ARTIFACTS.get(working)) {
    COMMITTED_DCE_ARTIFACTS.set(target, COMMITTED_DCE_ARTIFACTS.get(working));
  } else COMMITTED_DCE_ARTIFACTS.delete(target);
  if (COMMITTED_REGION_OVERLAYS.has(working) && working.get('provedRegions') === COMMITTED_REGION_OVERLAYS.get(working)) {
    COMMITTED_REGION_OVERLAYS.set(target, COMMITTED_REGION_OVERLAYS.get(working));
  } else COMMITTED_REGION_OVERLAYS.delete(target);
  return true;
}

/** Read-only proof authority for projection consumers. */
export function committedProofOverlay(state) {
  const overlay = COMMITTED_PROOF_OVERLAYS.get(state);
  return overlay && ANALYSIS_MUTATORS.has(state) && state.get('provedRewrites') === overlay ? overlay : null;
}

export function committedRegionOverlay(state) {
  const overlay = COMMITTED_REGION_OVERLAYS.get(state);
  return overlay && ANALYSIS_MUTATORS.has(state) && state.get('provedRegions') === overlay ? overlay : null;
}

export function committedDceArtifact(state) {
  const facts = COMMITTED_DCE_ARTIFACTS.get(state);
  return facts && ANALYSIS_MUTATORS.has(state) && state.get('deadCode') === facts ? facts : null;
}

/**
 * The write surface a pass sees.
 *
 * Writes go into a private map. The pass cannot reach authoritative state even
 * by accident, so "did this pass mutate something it should not have" is not a
 * question that needs asking.
 */
function createStagingArea(descriptor) {
  const staged = new Map();
  return {
    area: {
      stage(key, value) {
        if (!ANALYSIS_SET.has(key)) fail(`phase8-analysis-unknown-key:${key}`);
        // A pass may only stage what it declared it produces. An undeclared
        // write is an undeclared dependency for everything downstream.
        if (!descriptor.produces.includes(key)) fail(`phase8-pass-undeclared-production:${descriptor.id}:${key}`);
        if (value == null) fail(`phase8-pass-produced-analysis-value-required:${key}`);
        staged.set(key, value);
      },
      staged: () => Object.freeze([...staged.keys()].sort()),
      // Read-only view for the proof transaction adapter. Values are detached
      // from the staging map so admission cannot mutate the commit surface.
      stagedEntries: () => Object.freeze([...staged.entries()]),
    },
    take: () => staged,
  };
}

function aborted(budget) {
  try { return typeof budget?.shouldAbort === 'function' && budget.shouldAbort() === true; }
  catch { return true; }
}

function ownedPassResult(result, descriptor) {
  return snapshotCanonicalPassResult(result, descriptor);
}

/**
 * Computes what a committed pass invalidates.
 *
 * `preserves` is the promise; everything else the pass could have touched is
 * assumed broken. `produces` is written rather than dropped, so a pass that
 * recomputes an analysis does not invalidate the thing it just produced.
 */
export function invalidationFor(descriptor, { changed }) {
  if (!changed) return Object.freeze([]);
  const kept = new Set([...descriptor.preserves, ...descriptor.produces]);
  return Object.freeze(ANALYSIS_KEYS.filter((key) => !kept.has(key)).sort());
}

/**
 * Runs one pass against the state and commits atomically on success.
 *
 * Returns `{ committed, result, invalidated, staged, stopReason }`. When
 * `committed` is false nothing was written and no version moved: the state is
 * exactly what it was before the call.
 */
function runPassTransactionCore(state, pass, context = {}, budget = {}) {
  const descriptor = pass.descriptor;
  if (!descriptor || descriptor.contractVersion !== PHASE8_CONTRACT_VERSION) fail('phase8-transaction-descriptor-required');

  // A pass may not run at all if a fact it consumes is absent. Running it anyway
  // and letting it improvise is how a decompiler grows a private heuristic in
  // place of a missing upstream fact.
  const missing = descriptor.consumes.filter((key) => state.version(key) === 0 || state.get(key) == null);
  if (missing.length) {
    return Object.freeze({
      committed: false, result: null, invalidated: Object.freeze([]), staged: Object.freeze([]),
      stopReason: `missing-input:${missing.join(',')}`,
    });
  }
  if (aborted(budget)) {
    return Object.freeze({ committed: false, result: null, invalidated: Object.freeze([]), staged: Object.freeze([]), stopReason: 'cancelled-before-start' });
  }

  const { area, take } = createStagingArea(descriptor);
  let result;
  try {
    result = pass.run(context, budget, area);
  } catch (error) {
    return Object.freeze({
      committed: false, result: null, invalidated: Object.freeze([]), staged: Object.freeze([]),
      stopReason: `failed:${error?.message ?? String(error)}`,
    });
  }

  // Checked after the pass as well as before it. A pass that outlived the
  // deadline must not have its work committed as if it had finished in time.
  if (aborted(budget)) {
    return Object.freeze({ committed: false, result: null, invalidated: Object.freeze([]), staged: Object.freeze([]), stopReason: 'cancelled-mid-pass' });
  }

  const rawResult = result;
  const stagedWrites = take();
  const refuse = (stopReason) => Object.freeze({
    committed: false, result: null, invalidated: Object.freeze([]), staged: Object.freeze([]), stopReason,
  });

  // Proof capabilities are object-identity authority and cannot survive a data
  // snapshot. Validate them while private, then snapshot only a bounded audit
  // projection for the public ledger. Other pass results stay on the generic
  // untrusted PassResult snapshot path.
  const proofPass = phase8ProofApi?.PROOF_REWRITE_PASS;
  const regionPass = phase8RegionProofApi?.REGION_ERASURE_PASS;
  if (descriptor === regionPass) {
    const failure = phase8RegionProofApi.regionAdmissionReason(rawResult, stagedWrites, descriptor, context);
    if (failure) return refuse(failure);
    result = phase8RegionProofApi.regionPublicationResult(rawResult);
    if (result == null) return refuse('region-proof-publication-invalid');
  } else if (stagedWrites.has('provedRegions')) return refuse('region-proof-pass-mismatch');
  if (descriptor === proofPass) {
    const proofFailure = phase8ProofApi.proofAdmissionReason(rawResult, stagedWrites, descriptor, context);
    if (proofFailure) return refuse(proofFailure);
    result = phase8ProofApi.proofPublicationResult(rawResult);
    if (result == null) return refuse('proof-publication-invalid');
  }

  // Validate untrusted pass output before any later contract check can
  // dereference it. This must remain before descriptor-identity validation.
  const ownedResult = ownedPassResult(result, descriptor);
  if (ownedResult == null) return refuse(`malformed-result:${descriptor.id}`);
  // From here onward every contract check and publication uses the same owned,
  // immutable data snapshot. Caller-owned getters/proxies cannot validate one
  // value and later substitute another at the commit boundary.
  result = ownedResult;
  // A result may only exercise the descriptor authority of the pass that was
  // actually invoked. Otherwise mutation/invalidation uses one descriptor while
  // provenance and replay identity name another pass. Shape, ownership and the
  // global contract version were already settled by the snapshot guard above.
  if (result.passId !== descriptor.id
      || result.passVersion !== descriptor.version
      || result.stage !== descriptor.stage) {
    return refuse(`result-descriptor-mismatch:${descriptor.id}`);
  }
  const policyFailure = rewritePolicyFailure(descriptor,result,
    {required:context.requireRewritePolicy === true,proofPass:descriptor === proofPass,regionPass:descriptor === regionPass});
  if (policyFailure) return refuse(policyFailure);
  // A contract violation is refused the same way a cancellation is: nothing
  // commits and the caller gets a reason. Throwing here instead would turn a
  // withheld ledger into an uncaught exception at the vertical, which is a
  // worse failure mode for the same fault.
  if (!result.changed && stagedWrites.size > 0) return refuse(`unchanged-with-staged-writes:${descriptor.id}`);
  // What the pass staged and what it declared it produced must agree, or the
  // ledger describes a different commit than the one that happened.
  const stagedKeys = [...stagedWrites.keys()].sort().join(',');
  const declaredKeys = [...result.produced].sort().join(',');
  if (stagedKeys !== declaredKeys) return refuse(`staged-production-mismatch:${descriptor.id}:${stagedKeys || 'none'}!=${declaredKeys || 'none'}`);

  // A partial result may be useful when there is no prior artifact, but it can
  // never replace a complete authoritative result.  The vertical runner uses
  // a private state as well, so this guard also protects direct pass callers.
  if (result.completeness !== 'complete') {
    const completeKey = result.produced.find((key) => state.get(key)?.completeness === 'complete');
    if (completeKey != null) return refuse(`incomplete-result-would-overwrite-complete:${descriptor.id}:${completeKey}`);
  }

  // Last check immediately before the only mutation point.  A cancellation
  // that arrives while validating the staged result must not become a commit.
  if (aborted(budget)) return refuse('cancelled-before-commit');
  if (descriptor === proofPass) {
    const finalProofFailure = phase8ProofApi.proofAdmissionReason(rawResult, stagedWrites, descriptor, context);
    if (finalProofFailure) return refuse(finalProofFailure);
  }
  if (descriptor === regionPass) {
    const failure = phase8RegionProofApi.regionAdmissionReason(rawResult, stagedWrites, descriptor, context);
    if (failure) return refuse(failure);
  }

  // Commit. Nothing above this line touched authoritative state.
  const mutators = analysisMutators(state);
  const invalidated = invalidationFor(descriptor, { changed: result.changed });
  const actuallyInvalidated = [];
  for (const key of invalidated) if (mutators.drop(key)) actuallyInvalidated.push(key);
  for (const [key, value] of stagedWrites) mutators.write(key, value);
  if (stagedWrites.has('deadCode')) {
    if (descriptor === canonicalDceDescriptor && (pass.originalRun ?? pass.run) === canonicalDceRunner) COMMITTED_DCE_ARTIFACTS.set(state, stagedWrites.get('deadCode'));
    else COMMITTED_DCE_ARTIFACTS.delete(state);
  } else if (actuallyInvalidated.includes('deadCode')) COMMITTED_DCE_ARTIFACTS.delete(state);
  if (stagedWrites.has('provedRewrites')) {
    COMMITTED_PROOF_OVERLAYS.set(state, stagedWrites.get('provedRewrites'));
  } else if (actuallyInvalidated.includes('provedRewrites')) {
    COMMITTED_PROOF_OVERLAYS.delete(state);
  }
  if (stagedWrites.has('provedRegions')) COMMITTED_REGION_OVERLAYS.set(state, stagedWrites.get('provedRegions'));
  else if (actuallyInvalidated.includes('provedRegions')) COMMITTED_REGION_OVERLAYS.delete(state);

  return Object.freeze({
    committed: true,
    result,
    invalidated: Object.freeze(actuallyInvalidated),
    staged: Object.freeze([...stagedWrites.keys()].sort()),
    stopReason: null,
  });
}

/**
 * Replay identity for a transaction outcome.
 *
 * Deliberately excludes timings. Two runs of the same pass over the same input
 * must agree on what changed, what was invalidated and why — a differing
 * elapsed time is not a differing result.
 */
export function transactionDigest(outcome) {
  return stableDigest({
    committed: outcome.committed,
    stopReason: outcome.stopReason,
    invalidated: outcome.invalidated,
    staged: outcome.staged,
    result: outcome.result == null ? null : {
      passId: outcome.result.passId,
      passVersion: outcome.result.passVersion,
      status: outcome.result.status,
      changed: outcome.result.changed,
      completeness: outcome.result.completeness,
      transforms: outcome.result.transforms,
      invalidated: outcome.result.invalidated,
      stopReason: outcome.result.stopReason,
    },
  });
}

/**
 * Seeds the analysis state from the canonical facts the decompiler already
 * holds.
 *
 * Phase 8 does not recompute CFG, dominance, loops, SSA or origins. Those are
 * upstream truth and they are already attached to the IR the pipeline consumes;
 * seeding from them is what keeps Phase 8 from growing a second copy of any of
 * them. An absent fact stays absent — version 0, unavailable — rather than being
 * approximated, so a pass that needs it refuses to run instead of improvising.
 */
export function seedAnalysisState(ir, upstream = {}) {
  if (!ir || typeof ir !== 'object') return createAnalysisState({});
  const seed = {};
  // Recovered types arrive from Phase 7 alongside the IR rather than on it.
  // Seeding them here is the same rule as everything else in this function: the
  // fact is upstream truth, and a Phase 8 pass that needs it must read it rather
  // than grow a second type engine.
  if (upstream.types != null) seed.types = Object.freeze({ recovered: upstream.types });
  if (Array.isArray(ir.blocks) && ir.blocks.length > 0) {
    seed.cfg = Object.freeze({ blocks: ir.blocks, entry: ir.entry ?? null, backEdges: ir.backEdges ?? null });
  }
  if (ir.idom != null || ir.dominators != null) {
    // Post-dominance travels with dominance: both are views of the same
    // canonical control-flow analysis, and a consumer that has one and not the
    // other ends up deriving the missing half itself.
    seed.dominators = Object.freeze({
      idom: ir.idom ?? null,
      dominators: ir.dominators ?? null,
      ipdom: ir.ipdom ?? ir.immediatePostDominators ?? null,
      postDominators: ir.postDominators ?? null,
    });
  }
  if (ir.loops != null) {
    seed.loops = Object.freeze({ loops: ir.loops, backEdges: ir.backEdges ?? null });
  }
  if (Array.isArray(ir.values) && ir.values.length > 0) {
    seed.ssa = Object.freeze({ values: ir.values, defUse: ir.defUse ?? null });
  }
  // Origins are what every transform record has to point back at. If the IR
  // carries no origin at all, Phase 8 must not claim provenance it cannot show.
  if (ir.origin != null || (Array.isArray(ir.values) && ir.values.some((value) => value?.origin != null))) {
    seed.origins = Object.freeze({ functionOrigin: ir.origin ?? null, values: ir.values ?? [] });
  }
  return createAnalysisState(seed);
}

// C4-04 rewrite admission is layered over the root transaction so the
// existing private proof/DCE overlays and invalidation rules remain intact.
class RewriteRefusal extends Error {
  constructor(reason) { super(`phase8-c4-04-refusal:${reason}`); this.reason = reason; }
}

function admission(result, descriptor, metadata) {
  const transforms = [];
  const retainedIndexes = [];
  const diagnostics = [];
  for (let index = 0; index < result.transforms.length; index += 1) {
    const transform = result.transforms[index];
    const validation = transform.validation;
    if (validation == null) {
      if (transform.rewrite != null) throw new RewriteRefusal('rewrite-unvalidated');
      transforms.push(transform); retainedIndexes.push(index); continue;
    }
    if (validation.validation === 'refuted') throw new RewriteRefusal('rewrite-refuted');
    if (validation.validation === 'equivalent') {
      if (metadata?.[index]?.equivalenceAuthority !== true
        || !phase8ProofApi.hasCanonicalEquivalenceAuthority(metadata[index].authoritySource)) {
        throw new RewriteRefusal('rewrite-equivalence-authority-missing');
      }
      const expected = phase8ProofApi.recomputeEquivalenceProofId(transform, descriptor);
      if (validation.equivalenceProofId !== expected) throw new RewriteRefusal('rewrite-proof-id-mismatch');
      transforms.push(transform); retainedIndexes.push(index); continue;
    }
    if (validation.validation === 'unknown' || validation.validation === 'unsupported') {
      const reason = validation.reason ?? validation.validation;
      diagnostics.push(Object.freeze({
        severity:'warning', code:'phase8-rewrite-not-adopted',
        message:`rewrite ${String(transform.kind)} was not adopted: ${String(reason)}`,
        reason:String(reason),
      }));
      continue;
    }
    throw new RewriteRefusal('rewrite-validation-malformed');
  }
  return { transforms, retainedIndexes, diagnostics };
}

function coreResultOf(result, descriptor, admitted) {
  const withheldCount = result.transforms.length - admitted.transforms.length;
  if (withheldCount > 0 && result.produced.length > 0) {
    throw new RewriteRefusal('withheld-rewrite-has-produced-artifacts');
  }
  const retainedChange = admitted.transforms.length > 0 || result.produced.length > 0;
  return createPassResult({
    descriptor,
    status:retainedChange ? result.status : 'unchanged',
    changed:retainedChange,
    completeness:result.completeness,
    transforms:admitted.transforms.map(({ kind, targets, proof, originRefs }) => ({ kind, targets, proof, originRefs })),
    diagnostics:[...result.diagnostics, ...admitted.diagnostics],
    invalidated:retainedChange ? result.invalidated : [],
    produced:result.produced,
    stopReason:result.stopReason,
  });
}

/**
 * Run the root atomic transaction with C4-04 metadata admission when a pass
 * result carries the private validated-rewrite sidecar.
 */
export function runPassTransaction(state, pass, context = {}, budget = {}) {
  let publishedMetadata = null;
  let retainedIndexes = null;
  const wrapped = {
    descriptor:pass.descriptor,
    run(passContext, passBudget, area) {
      const raw = pass.run(passContext, passBudget, area);
      const metadata = phase8ProofApi?.validatedRewriteMetadataFor(raw);
      if (metadata == null) return raw;
      const enriched = phase8ProofApi.attachValidatedRewriteMetadata(raw, metadata);
      const admitted = admission(enriched, pass.descriptor, metadata);
      publishedMetadata = metadata;
      retainedIndexes = admitted.retainedIndexes;
      return coreResultOf(enriched, pass.descriptor, admitted);
    },
    // Preserve identity checks for the root DCE overlay despite wrapping run().
    originalRun:pass.run,
  };
  const outcome = runPassTransactionCore(state, wrapped, context, budget);
  if (!outcome.committed && typeof outcome.stopReason === 'string' && outcome.stopReason.startsWith('failed:phase8-c4-04-refusal:')) {
    const reason = outcome.stopReason.slice('failed:phase8-c4-04-refusal:'.length);
    return Object.freeze({ ...outcome, stopReason:`${reason}:${pass.descriptor.id}` });
  }
  if (!outcome.committed || publishedMetadata == null || outcome.result == null) return outcome;
  const retainedMetadata = retainedIndexes.map((index) => publishedMetadata[index]);
  const result = phase8ProofApi.attachValidatedRewriteMetadata(outcome.result, retainedMetadata);
  return Object.freeze({ ...outcome, result });
}
