import os from 'node:os';
import { Worker } from 'node:worker_threads';

import { passRegistryDigest, phase8Passes } from '../../../js/decompiler/phase8/index.js';
import { loadCorpus } from './build-corpus.mjs';
import {
  MEASUREMENT_TIME_BUDGET_MS,
  architectureBoundaryViolations,
  artifactIdentityFailures,
  collectStructuralPasses,
  completeResultDivergences,
  determinismFailures,
  loadFrozenBaseline,
  loadFrozenProvenance,
  observeCorpusRetaining,
  performanceMetrics,
  qualityVector,
  safetyCounters,
} from './metrics.mjs';

const WORKER_URL = new URL('./parallel-metric-worker.mjs', import.meta.url);
const MAX_DEFAULT_WORKERS = 4;

export function resolvePhase8MetricWorkers(env = process.env, availableParallelism = os.availableParallelism()) {
  const requested = Number(env?.HEX_PHASE8_METRIC_WORKERS);
  if (Number.isSafeInteger(requested) && requested >= 1) return Math.min(8, requested);
  const available = Number.isSafeInteger(availableParallelism) && availableParallelism >= 1 ? availableParallelism : 1;
  return Math.max(1, Math.min(MAX_DEFAULT_WORKERS, available <= 2 ? available : available - 1));
}

function serialIndependentPasses({ corpus, observations, outcomes = null, decompilerTimeBudgetMs }) {
  return {
    determinism: determinismFailures({ corpus, first: observations, decompilerTimeBudgetMs }),
    ...structuralPasses({ corpus, outcomes, decompilerTimeBudgetMs }),
  };
}

// Accounting, certainty and providers read only `ir`/`types` of a decompile that
// is identical to the observation run, so they reuse its retained outcomes when
// the caller has them (each decompiles the corpus itself otherwise).
function structuralPasses({ corpus, outcomes, decompilerTimeBudgetMs }) {
  return collectStructuralPasses({ corpus, decompilerTimeBudgetMs, outcomes });
}

function runMetricWorker(task, { corpus, observations = null, decompilerTimeBudgetMs, startIndex = 0, stride = 1, includePublicationDigests = false }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, {
      workerData: {
        task,
        corpus,
        firstObservations: task === 'determinism' ? observations : null,
        decompilerTimeBudgetMs,
        startIndex,
        stride,
        includePublicationDigests,
      },
    });
    let payload = null;
    let settled = false;

    worker.once('message', (message) => { payload = message; });
    worker.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(`phase8 metric worker exited with status ${code}: ${task}`));
        return;
      }
      if (payload?.ok !== true) {
        const error = new Error(payload?.error?.message || `phase8 metric worker failed: ${task}`);
        if (payload?.error?.stack) error.stack = payload.error.stack;
        reject(error);
        return;
      }
      resolve(payload.value);
    });
  });
}

export async function runIndependentPhase8MetricPasses({
  corpus = loadCorpus(),
  observations,
  outcomes = null,
  decompilerTimeBudgetMs = MEASUREMENT_TIME_BUDGET_MS,
  env = process.env,
} = {}) {
  if (!Array.isArray(observations)) throw new TypeError('phase8 parallel metrics: observations are required');
  // Provider authority runs the normal stage twice (providers off/on) after the
  // same full decompile, so start it first. Determinism is the lightest of these
  // whole-corpus passes and is intentionally last. A shared worker queue starts
  // the next proof as soon as any worker becomes free; there is no batch barrier.
  const tasks = ['providers', 'certainty', 'accounting', 'determinism'];
  const workers = Math.min(tasks.length, resolvePhase8MetricWorkers(env));
  if (workers <= 1) return serialIndependentPasses({ corpus, observations, outcomes, decompilerTimeBudgetMs });
  if (Array.isArray(outcomes) && outcomes.length === corpus.functions.length) {
    // The structural passes need no decompile of their own: they run on this
    // thread from the retained outcomes while the only pass that still has to
    // decompile the corpus (the independent determinism re-run) runs in a worker.
    const determinism = runMetricWorker('determinism', { corpus, observations, decompilerTimeBudgetMs });
    determinism.catch(() => {}); // surfaced by the await below; never unhandled while this thread works
    let structural;
    try {
      structural = structuralPasses({ corpus, outcomes, decompilerTimeBudgetMs });
    } catch (error) {
      await determinism.catch(() => {});
      throw error;
    }
    return { determinism: await determinism, ...structural };
  }

  const results = {};
  let nextTask = 0;
  async function workerLoop() {
    while (true) {
      const index = nextTask++;
      if (index >= tasks.length) return;
      const task = tasks[index];
      results[task] = await runMetricWorker(task, {
        corpus,
        observations,
        decompilerTimeBudgetMs,
      });
    }
  }
  await Promise.all(Array.from({ length: workers }, () => workerLoop()));
  return results;
}

/**
 * Observe every function in a Phase 8 corpus across bounded worker threads using
 * round-robin strided partitioning so heavy functions are balanced evenly.
 */
export async function observeCorpusParallel({
  corpus = loadCorpus(),
  decompilerTimeBudgetMs = MEASUREMENT_TIME_BUDGET_MS,
  env = process.env,
  includePublicationDigests = false,
} = {}) {
  const total = corpus.functions.length;
  const workers = Math.min(total, resolvePhase8MetricWorkers(env));
  if (workers <= 1 || total <= 1) {
    const { decompileEntry, observationOf } = await import('./decompile-corpus.mjs');
    const observations = [];
    const publicationDigests = includePublicationDigests ? [] : null;
    for (let index = 0; index < total; index += 1) {
      const entry = corpus.functions[index];
      const outcome = decompileEntry(entry, { index, decompilerTimeBudgetMs, toolchain: corpus.toolchain ?? null });
      observations.push(observationOf(entry, outcome));
      if (publicationDigests) publicationDigests.push(outcome.failure ? { failure: outcome.failure } : { publicationDigest: outcome.result?.phase8?.publicationDigest });
    }
    return includePublicationDigests ? { observations, publicationDigests } : observations;
  }
  const promises = [];
  for (let workerId = 0; workerId < workers; workerId += 1) {
    promises.push(runMetricWorker('observe-slice', {
      corpus,
      decompilerTimeBudgetMs,
      startIndex: workerId,
      stride: workers,
      includePublicationDigests,
    }));
  }
  const parts = await Promise.all(promises);
  const observations = new Array(total);
  const publicationDigests = includePublicationDigests ? new Array(total) : null;
  for (let workerId = 0; workerId < workers; workerId += 1) {
    const part = parts[workerId];
    for (let offset = 0; offset < part.observations.length; offset += 1) {
      const index = workerId + offset * workers;
      observations[index] = part.observations[offset];
      if (publicationDigests) publicationDigests[index] = part.publicationDigests[offset];
    }
  }
  return includePublicationDigests ? { observations, publicationDigests } : observations;
}

/**
 * Same evidence contract as collectPhase8Metrics(), but independent whole-corpus
 * verification passes run on bounded worker threads. The production performance
 * measurement remains exclusive and starts only after every proof worker has
 * exited, so worker CPU contention cannot contaminate the release latency metric.
 */
export async function collectPhase8MetricsParallel({ repetitions = 3, includePerformance = true, env = process.env } = {}) {
  const corpus = loadCorpus();
  const baseline = loadFrozenBaseline();
  const frozenProvenance = loadFrozenProvenance(undefined, baseline);
  const observed = observeCorpusRetaining({ corpus, decompilerTimeBudgetMs: MEASUREMENT_TIME_BUDGET_MS });
  const observations = observed.observations;
  let outcomes = observed.outcomes;
  observed.outcomes = null; // single owner, so `outcomes = null` below really releases the IR
  const quality = qualityVector(observations);
  const baselineQuality = qualityVector(baseline.observations);
  const boundary = architectureBoundaryViolations();
  const artifactFailures = artifactIdentityFailures();
  const independent = await runIndependentPhase8MetricPasses({
    corpus,
    observations,
    outcomes,
    decompilerTimeBudgetMs: MEASUREMENT_TIME_BUDGET_MS,
    env,
  });
  // The retained IR is only needed by the structural passes: drop it before the
  // exclusive performance measurement.
  outcomes = null;
  const performance = includePerformance ? performanceMetrics({ repetitions, corpus }) : null;
  const productionDivergences = performance ? completeResultDivergences(performance.runs) : null;

  return {
    corpus: {
      corpusId: corpus.corpusId,
      corpusVersion: corpus.corpusVersion,
      corpusDigest: corpus.corpusDigest,
      toolchain: corpus.toolchain,
      frozenBaselineDigest: baseline.observationsDigest,
      frozenProvenanceDigest: frozenProvenance.observationsDigest,
      baselineCommit: baseline.baseCommit,
      provenanceBaseCommit: frozenProvenance.baseProductSha,
    },
    registry: {
      passRegistryDigest: passRegistryDigest(),
      passes: phase8Passes().map(({ descriptor }) => ({ id: descriptor.id, version: descriptor.version, stage: descriptor.stage })),
    },
    quality: { baseline: baselineQuality, candidate: quality },
    safety: {
      ...safetyCounters(observations, baseline, frozenProvenance),
      architectureBoundaryViolationCount: boundary.length,
      architectureBoundaryViolations: boundary.slice(0, 10),
      staleArtifactAcceptanceCount: artifactFailures.length,
      staleArtifactAcceptanceDetails: artifactFailures,
      transformDeterminismFailureCount: independent.determinism.length,
      transformDeterminismFailures: independent.determinism,
      completeResultDivergenceCount: productionDivergences == null ? null : productionDivergences.length,
      completeResultDivergences: productionDivergences ?? [],
      lostCfgEdgeCount: independent.accounting.lostCfgEdgeCount,
      edgeAccounting: independent.accounting,
      forcedTypeContradictionCount: independent.certainty.forcedTypeContradictionCount,
      aggregateCertainty: independent.certainty,
      providerEvidence: independent.providers,
    },
    performance: performance == null ? null : { ...performance, runs: undefined },
  };
}
