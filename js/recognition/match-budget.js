import { FUNCTION_FINGERPRINT_VERSION } from '../fingerprint/index.js';

export function isCurrentPrecomputedFingerprint(fn, mode = null) {
  if (!fn || typeof fn !== 'object') return false;
  if (fn.version !== FUNCTION_FINGERPRINT_VERSION) return false;
  if (fn.bytes != null || Array.isArray(fn.instructions)) return false;
  if (mode === 'full') return fn.schema === 'hex.function-fingerprint';
  if (mode === 'fast') return fn.schema === 'hex.function-fingerprint-fast' || fn.schema === 'hex.function-fingerprint';
  return fn.schema === 'hex.function-fingerprint' || fn.schema === 'hex.function-fingerprint-fast';
}

export const DEFAULT_MATCH_BUDGET = Object.freeze({
  // Preprocessing is deliberately budgeted separately from candidate/solver
  // work: raw-function fingerprinting can dominate both CPU and memory.
  maxPreprocessFunctions: 700_000,
  maxPreprocessInputBytes: 256 * 1024 * 1024,
  maxPreprocessEstimatedBytes: 256 * 1024 * 1024,
  maxPreprocessWork: 4_000_000,
  maxIndexEntries: 2_000_000,
  maxCandidateEvaluations: 500_000,
  maxCandidateEdges: 100_000,
  // Public-API admission bound for externally supplied candidate iterables
  // (#8914). The raw-enumeration cap is intentionally large so an already
  // bounded `matchFunctions()` eligible array (governed by
  // maxCandidateEvaluations/maxCandidateEdges above) never trips it; it exists
  // only to stop an unbounded or duplicate-heavy generator from being
  // enumerated forever before the retained-edge cap or cancellation fires.
  maxCandidateAdmission: 2_000_000,
  maxComponentNodes: 2_048,
  maxComponentEdges: 20_000,
  maxSolverRelaxations: 500_000,
  maxSolverAugmentations: 2_048,
  maxPostprocessWork: 500_000,
  maxWallMs: 2_000,
});

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function limit(value, fallback) {
  return isPositiveSafeInteger(value) ? value : fallback;
}

function arrayLength(value) { return Array.isArray(value) ? value.length : 0; }
function rawFunctionCost(fn, mode = null) {
  if (isCurrentPrecomputedFingerprint(fn, mode)) return { inputBytes:0, estimatedBytes:320, work:1 };
  const bytes = Number(fn?.bytes?.byteLength ?? fn?.bytes?.length ?? 0);
  const inputBytes = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
  const instructions = arrayLength(fn?.instructions);
  const blocks = Array.isArray(fn?.cfg?.blocks) ? fn.cfg.blocks.length : 0;
  const metadata = arrayLength(fn?.strings) + arrayLength(fn?.imports) + arrayLength(fn?.calls)
    + arrayLength(fn?.constants) + arrayLength(fn?.relocationOffsets) + arrayLength(fn?.relocationRanges);
  const semantic = fn?.semantic || fn?.irSemantic || {};
  const semanticItems = arrayLength(semantic.reads) + arrayLength(semantic.writes) + arrayLength(semantic.rmw)
    + arrayLength(semantic.calls) + arrayLength(semantic.thresholds) + arrayLength(semantic.operations);
  // The estimate is intentionally conservative. fingerprintFunction copies
  // relocation-normalized bytes and creates normalized instruction/metadata
  // arrays, so count both bounded byte sampling and object/string overhead.
  const estimatedBytes = 768 + Math.min(inputBytes, 4096) + instructions * 48 + blocks * 96
    + metadata * 48 + semanticItems * 48;
  const work = 1 + Math.ceil(inputBytes / 64) + instructions + blocks * 2 + metadata + semanticItems;
  return { inputBytes, estimatedBytes, work };
}

export function createMatchBudget(overrides = {}) {
  const limits = {
    maxPreprocessFunctions: limit(overrides.maxPreprocessFunctions, DEFAULT_MATCH_BUDGET.maxPreprocessFunctions),
    maxPreprocessInputBytes: limit(overrides.maxPreprocessInputBytes, DEFAULT_MATCH_BUDGET.maxPreprocessInputBytes),
    maxPreprocessEstimatedBytes: limit(overrides.maxPreprocessEstimatedBytes, DEFAULT_MATCH_BUDGET.maxPreprocessEstimatedBytes),
    maxPreprocessWork: limit(overrides.maxPreprocessWork, DEFAULT_MATCH_BUDGET.maxPreprocessWork),
    maxIndexEntries: limit(overrides.maxIndexEntries, DEFAULT_MATCH_BUDGET.maxIndexEntries),
    maxCandidateEvaluations: limit(overrides.maxCandidateEvaluations, DEFAULT_MATCH_BUDGET.maxCandidateEvaluations),
    maxCandidateEdges: limit(overrides.maxCandidateEdges, DEFAULT_MATCH_BUDGET.maxCandidateEdges),
    maxCandidateAdmission: limit(overrides.maxCandidateAdmission, DEFAULT_MATCH_BUDGET.maxCandidateAdmission),
    maxComponentNodes: limit(overrides.maxComponentNodes, DEFAULT_MATCH_BUDGET.maxComponentNodes),
    maxComponentEdges: limit(overrides.maxComponentEdges, DEFAULT_MATCH_BUDGET.maxComponentEdges),
    maxSolverRelaxations: limit(overrides.maxSolverRelaxations, DEFAULT_MATCH_BUDGET.maxSolverRelaxations),
    maxSolverAugmentations: limit(overrides.maxSolverAugmentations, DEFAULT_MATCH_BUDGET.maxSolverAugmentations),
    maxPostprocessWork: limit(overrides.maxPostprocessWork, DEFAULT_MATCH_BUDGET.maxPostprocessWork),
    maxWallMs: limit(overrides.maxWallMs, DEFAULT_MATCH_BUDGET.maxWallMs),
  };
  const now = typeof overrides.now === 'function' ? overrides.now : Date.now;
  const signal = overrides.signal || null;
  const started = now();
  let preprocessFunctions = 0;
  let preprocessInputBytes = 0;
  let preprocessEstimatedBytes = 0;
  let preprocessWork = 0;
  let fingerprintsBuilt = 0;
  let indexEntries = 0;
  let candidateEvaluations = 0;
  let candidateEdges = 0;
  let candidateAdmissions = 0;
  let retainedCandidateEdges = 0;
  let solverRelaxations = 0;
  let solverAugmentations = 0;
  let postprocessWork = 0;
  let postprocessingStopped = false;
  let postprocessingReason = null;
  let oversizedComponents = 0;
  let truncated = false;
  let candidateGraphIncomplete = false;
  let preprocessingIncomplete = false;
  let reason = null;

  const stop = (message, incomplete = false, preprocessing = false) => {
    truncated = true;
    if (incomplete) candidateGraphIncomplete = true;
    if (preprocessing) preprocessingIncomplete = true;
    if (reason == null) reason = message;
    return false;
  };
  const wallOkay = (stage, incomplete = false, preprocessing = false) => {
    if (truncated) return false;
    if (signal?.aborted) return stop(`${stage} aborted`, incomplete, preprocessing);
    if (now() - started > limits.maxWallMs) return stop(`${stage} exceeded ${limits.maxWallMs} ms wall-clock budget`, incomplete, preprocessing);
    return true;
  };
  const stopPostprocessing = (message) => {
    truncated = true;
    postprocessingStopped = true;
    if (postprocessingReason == null) postprocessingReason = message;
    // Solver/candidate truncation remains the first-result authority. A later
    // post-processing failure still has its own diagnostic without replacing
    // the original reason that made the solver result incomplete.
    if (reason == null) reason = message;
    return false;
  };
  const postprocessingWallOkay = (stage = 'match post-processing') => {
    if (postprocessingStopped) return false;
    if (signal?.aborted) return stopPostprocessing(`${stage} aborted`);
    if (now() - started > limits.maxWallMs) return stopPostprocessing(`${stage} exceeded ${limits.maxWallMs} ms wall-clock budget`);
    return true;
  };

  return {
    limits,
    get truncated() { return truncated; },
    get globalTruncated() { return truncated; },
    get candidateGraphIncomplete() { return candidateGraphIncomplete; },
    get preprocessingIncomplete() { return preprocessingIncomplete; },
    get reason() { return reason; },
    preprocess(fn, stage = 'fingerprint preprocessing', mode = null) {
      if (truncated) return false;
      if (!wallOkay(stage, true, true)) return false;
      const cost = rawFunctionCost(fn, mode);
      if (preprocessFunctions >= limits.maxPreprocessFunctions) return stop(`preprocessing functions exceed ${limits.maxPreprocessFunctions}`, true, true);
      if (cost.inputBytes > limits.maxPreprocessInputBytes - preprocessInputBytes) return stop(`preprocessing input bytes exceed ${limits.maxPreprocessInputBytes}`, true, true);
      if (cost.estimatedBytes > limits.maxPreprocessEstimatedBytes - preprocessEstimatedBytes) return stop(`preprocessing estimated memory exceeds ${limits.maxPreprocessEstimatedBytes} bytes`, true, true);
      if (cost.work > limits.maxPreprocessWork - preprocessWork) return stop(`preprocessing work exceeds ${limits.maxPreprocessWork}`, true, true);
      preprocessFunctions++;
      preprocessInputBytes += cost.inputBytes;
      preprocessEstimatedBytes += cost.estimatedBytes;
      preprocessWork += cost.work;
      return true;
    },
    fingerprinted() {
      fingerprintsBuilt++;
      return !truncated;
    },
    indexEntry() {
      if (truncated) return false;
      if (indexEntries >= limits.maxIndexEntries) return stop(`index entries exceed ${limits.maxIndexEntries}`, true, true);
      indexEntries++;
      return (indexEntries & 0xfff) === 0 ? wallOkay('fingerprint index construction', true, true) : true;
    },
    checkPreprocessWall(stage = 'fingerprint preprocessing') { return wallOkay(stage, true, true); },
    candidate() {
      if (truncated) return false;
      candidateEvaluations++;
      if (candidateEvaluations > limits.maxCandidateEvaluations) return stop(`candidate evaluations exceeded ${limits.maxCandidateEvaluations}`, true);
      return (candidateEvaluations & 0xfff) === 0 ? wallOkay('candidate generation', true) : true;
    },
    edge() {
      if (truncated) return false;
      candidateEdges++;
      if (candidateEdges > limits.maxCandidateEdges) return stop(`candidate edges exceeded ${limits.maxCandidateEdges}`, true);
      return true;
    },
    checkCandidateWall() { return wallOkay('candidate generation', true); },
    // #8914: a caller-supplied candidate iterable must be treated as
    // untrusted/enumerating work, not a free buffer. admitCandidate() is
    // consulted BEFORE requesting the next item from a non-array iterator so an
    // already-aborted signal or exhausted admission budget cannot consume the
    // stream at all; checkCandidateRetained() caps how many valid candidates are
    // kept in adjacency before the solver's own component budget would otherwise
    // be reached only after the full enumeration. admitEnumerated() is the
    // integer-only variant used for an already-materialized array (the
    // matchFunctions() eligible path): it bounds raw enumeration count and
    // retained adjacency WITHOUT reading AbortSignal or the wall clock, so the
    // solver/post-processing stage-independence that #4527 pins stays exact.
    admitEnumerated() {
      if (truncated) return false;
      candidateAdmissions++;
      if (candidateAdmissions > limits.maxCandidateAdmission) {
        return stop(`candidate admissions exceeded ${limits.maxCandidateAdmission}`, true);
      }
      return true;
    },
    admitCandidate() {
      if (truncated) return false;
      if (signal?.aborted) return stop('candidate admission aborted', true);
      candidateAdmissions++;
      if (candidateAdmissions > limits.maxCandidateAdmission) {
        return stop(`candidate admissions exceeded ${limits.maxCandidateAdmission}`, true);
      }
      return (candidateAdmissions & 0xfff) === 0 ? wallOkay('candidate admission', true) : true;
    },
    checkCandidateRetained() {
      if (truncated) return false;
      retainedCandidateEdges++;
      if (retainedCandidateEdges > limits.maxCandidateEdges) {
        return stop(`retained candidate adjacency exceeded ${limits.maxCandidateEdges}`, true);
      }
      return true;
    },
    get admissionEnumerated() { return candidateAdmissions; },
    get admissionRetained() { return retainedCandidateEdges; },
    checkSolverWall(stage = 'matching') { return wallOkay(stage, false); },
    checkPostprocessingWall(stage = 'match post-processing') { return postprocessingWallOkay(stage); },
    postprocess(cost = 1, stage = 'match post-processing') {
      if (postprocessingStopped) return false;
      if (!Number.isSafeInteger(cost) || cost < 1) return stopPostprocessing('match post-processing cost is invalid');
      if (postprocessWork > limits.maxPostprocessWork - cost) {
        return stopPostprocessing(`post-processing work exceeded ${limits.maxPostprocessWork}`);
      }
      if (!postprocessingWallOkay(stage)) return false;
      postprocessWork += cost;
      return true;
    },
    allowComponent(nodeCount, edgeCount) {
      if (nodeCount > limits.maxComponentNodes || edgeCount > limits.maxComponentEdges) {
        oversizedComponents++;
        return false;
      }
      return wallOkay('component solving', false);
    },
    solverRelaxation() {
      if (truncated) return false;
      solverRelaxations++;
      if (solverRelaxations > limits.maxSolverRelaxations) return stop(`solver relaxations exceeded ${limits.maxSolverRelaxations}`);
      return (solverRelaxations & 0xfff) === 0 ? wallOkay('exact solver', false) : true;
    },
    solverAugmentation() {
      if (truncated) return false;
      solverAugmentations++;
      if (solverAugmentations > limits.maxSolverAugmentations) return stop(`solver augmentations exceeded ${limits.maxSolverAugmentations}`);
      return true;
    },
    snapshot() {
      return {
        ...limits,
        preprocessFunctions,
        preprocessInputBytes,
        preprocessEstimatedBytes,
        preprocessWork,
        fingerprintsBuilt,
        indexEntries,
        candidateEvaluations,
        candidateEdges: Math.min(candidateEdges, limits.maxCandidateEdges),
        solverRelaxations,
        solverAugmentations,
        postprocessWork,
        postprocessingStopped,
        postprocessingReason,
        oversizedComponents,
        truncated,
        candidateGraphIncomplete,
        preprocessingIncomplete,
        reason,
      };
    },
  };
}
