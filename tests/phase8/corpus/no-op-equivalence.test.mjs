import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { stableDigest } from '../../../js/core/identity/index.js';
import { loadCorpus } from '../../../tools/validation/phase8/build-corpus.mjs';
import { missingUses } from '../helpers/ir-fixtures.mjs';
import { decompileEntry } from '../../../tools/validation/phase8/decompile-corpus.mjs';
import { MEASUREMENT_TIME_BUDGET_MS, loadFrozenBaseline, observeCorpusRetaining, qualityVector, safetyCounters } from '../../../tools/validation/phase8/metrics.mjs';
import { observeCorpusParallel } from '../../../tools/validation/phase8/parallel-metrics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * P8-I keeps the P8-0 frozen-baseline proof but no longer requires a no-op:
 * the final product is expected to improve its high-level projection. The
 * invariant is now same questions + conservative safety + preserved provenance
 * + the profile's required strict readability improvements.
 */

const corpus = loadCorpus();
const baseline = loadFrozenBaseline();
// #10190: two worker runs can repeat the same indexing or digest error.
// Start the two-worker run before the independent serial pass to keep the
// original two full traversals. An odd corpus also exercises uneven slices.
const options = { corpus, decompilerTimeBudgetMs: MEASUREMENT_TIME_BUDGET_MS };
// #10281: the DCE premise check used to decompile these same 135 entries
// again with the same index, frozen toolchain, deep profile and 20 s budget.
// Read the IR from the serial pass only. The workers still run independently.
const [parallel, { observations, outcomes }] = await Promise.all([
  observeCorpusParallel({ ...options, env: { HEX_PHASE8_METRIC_WORKERS: '2' }, includePublicationDigests: true }),
  Promise.resolve().then(() => observeCorpusRetaining(options)),
]);
const byId = new Map(baseline.observations.map((observation) => [observation.id, observation]));
const counters = safetyCounters(observations, baseline);

test('the IR maintains complete use lists, which is what makes this pass sound', () => {
  assert.deepEqual(outcomes.map(row => row.id), corpus.functions.map(entry => entry.id));
  let checked = 0;
  const undeclared = [];
  for (const [index, entry] of corpus.functions.entries()) {
    if (!observations[index].semantic) continue;
    const ir = outcomes[index].result.ir;
    assert.ok(ir, `no retained IR for ${entry.id}`);
    checked += ir.values.length;
    for (const id of missingUses(ir)) undeclared.push(`${entry.id}:value_${id}`);
  }
  // MIGRATED-FROM: tests/phase8/memory/dce.test.mjs:226
  assert.ok(checked > 1000, `the premise check must actually cover the corpus (checked ${checked})`);
  // MIGRATED-FROM: tests/phase8/memory/dce.test.mjs:227
  assert.deepEqual(undeclared.slice(0, 5), [], 'a use the IR does not declare would make dead-code removal unsound');
});

test('the frozen baseline was captured against the frozen corpus', () => {
  assert.equal(baseline.corpusDigest, corpus.corpusDigest,
    'the baseline and the corpus have drifted apart; a comparison across two question sets proves nothing');
  assert.equal(baseline.observationsDigest, stableDigest(baseline.observations),
    'the frozen baseline does not match its own digest');
  assert.equal(baseline.observations.length, corpus.functions.length);
  assert.match(baseline.baseCommit, /^[0-9a-f]{40}$/);
  assert.equal(baseline.baseCommit, 'bd03d1a860863814dbdcc00559709794d460189d');
});

test('the corpus carries all mandatory architecture and toolchain identities', () => {
  assert.match(corpus.toolchain.compiler, /clang/i);
  assert.deepEqual(corpus.toolchain.targets.map((target) => target.architectureId).sort(), ['arm64', 'riscv64', 'x86_64']);
  assert.deepEqual([...new Set(corpus.functions.map((entry) => entry.architectureId))].sort(), ['arm64', 'riscv64', 'x86_64']);
  assert.deepEqual(Object.fromEntries(['arm64', 'x86_64', 'riscv64'].map((architectureId) => [architectureId,
    corpus.functions.filter((entry) => entry.architectureId === architectureId).length])), {
    arm64:45, x86_64:45, riscv64:45,
  });
  assert.ok(corpus.toolchain.optimizationLevels.length >= 3);
});

test('every corpus function decompiles without throwing', () => {
  const failed = observations.filter((observation) => observation.failure);
  assert.deepEqual(failed.map((observation) => `${observation.id}: ${observation.failure}`), []);
});

test('candidate and baseline use exactly the same denominator', () => {
  assert.deepEqual(observations.map((observation) => observation.id), baseline.observations.map((observation) => observation.id));
  for (const observation of observations) assert.ok(byId.has(observation.id), `no baseline for ${observation.id}`);
});

test('every function on the semantic path reports complete, and no legacy value invents completeness', () => {
  for (const observation of observations) {
    if (observation.semantic) assert.equal(observation.completeness, 'complete', `${observation.id} did not run to its fixed point`);
    else assert.equal(observation.completeness, null, `${observation.id} reported pipeline completeness from the legacy path`);
  }
});

test('provenance coverage is preserved independently of rendering-node telemetry', () => {
  assert.equal(counters.provenanceLossCount, 0, JSON.stringify(counters.details));
  for (const observation of observations.filter((item) => item.semantic)) {
    // sourceMappedNodes remains useful telemetry, but it is not an authority
    // boundary: a precise upstream result may render fewer rows while retaining
    // or improving the frozen source/IR provenance sets.
    assert.ok(Number.isSafeInteger(observation.sourceMappedNodes));
  }
});

test('the direct baseline comparator keeps its three hard safety counters at zero', () => {
  // safetyCounters() intentionally owns only these direct candidate-vs-baseline
  // checks. The remaining hard-zero counters are independent recomputations in
  // collectPhase8Metrics()/verify.mjs and are covered by exact-head verifier tests.
  for (const key of ['semanticMismatchCount', 'provenanceLossCount', 'unknownSafetyRegressionCount']) {
    assert.equal(counters[key], 0, `${key}: ${JSON.stringify(counters.details)}`);
  }
});

test('HEX-C4-03 render provenance never publishes loss or unbound identities', () => {
  assert.equal(counters.renderProvenanceLossCount, 0, `${counters.renderProvenanceLossCount} render provenance losses: ${JSON.stringify(counters.details)}`);
  assert.equal(counters.renderProvenanceUnboundCount, 0, `${counters.renderProvenanceUnboundCount} unbound render provenance maps: ${JSON.stringify(counters.details)}`);
  for (const observation of observations.filter((item) => item.semantic)) {
    assert.ok(observation.renderProvenance, `no render provenance published for ${observation.id}`);
    assert.equal(observation.renderProvenance.completeness, 'complete', `${observation.id} render provenance incomplete: ${JSON.stringify(observation.renderProvenance.reasons)}`);
  }
});

test('the final quality vector makes both required strict improvements without directional regressions', () => {
  const before = qualityVector(baseline.observations);
  const after = qualityVector(observations);
  assert.equal(after.functions, before.functions);
  assert.equal(after.failures, 0);
  assert.ok(after.semanticCoverage >= before.semanticCoverage, `semantic coverage ${before.semanticCoverage} -> ${after.semanticCoverage}`);
  assert.ok(after.rawAssemblyFallbacks <= before.rawAssemblyFallbacks, `raw assembly ${before.rawAssemblyFallbacks} -> ${after.rawAssemblyFallbacks}`);
  assert.ok(after.gotos <= before.gotos, `gotos ${before.gotos} -> ${after.gotos}`);
  assert.ok(after.structuredFunctions >= before.structuredFunctions, `structured ${before.structuredFunctions} -> ${after.structuredFunctions}`);
  // Aggregate layout count remains telemetry. A more exact upstream model may
  // remove a low-confidence false-positive layout; treating that count as a
  // monotonic quality floor would reward preserving invented structure.
  assert.ok(Number.isSafeInteger(after.aggregateLayouts));
  // `highVariableGroups` remains telemetry, not a monotonic quality gate. It is
  // the count of conservative SSA groups, so a more exact upstream MachineEffects
  // model can legitimately reduce it by eliminating fragmented register-backed
  // values. Phase 8 does not mutate the IR that this recovery pass consumes.
  // Explicit C-correctness narrow casts (4ca303c85) and (uintptr_t) deref casts (#9714) added after the bd03d1a8 baseline are counted by the cast-count heuristic; keep as telemetry.
  assert.ok(Number.isSafeInteger(after.redundantCasts));
  assert.ok(after.temporaries < before.temporaries, `temporaries must strictly improve: ${before.temporaries} -> ${after.temporaries}`);
});

test('the Phase 8 ledger reaches the product result for every semantic function', () => {
  for (const observation of observations.filter((item) => item.semantic)) {
    assert.ok(observation.phase8, `no Phase 8 ledger published for ${observation.id}`);
    assert.equal(observation.phase8.published, true);
    assert.equal(observation.phase8.completeness, 'complete', `${observation.id} did not reach a fixed point`);
    assert.deepEqual(observation.phase8.produced, ['aggregates', 'deadCode', 'induction', 'providerHints', 'ranges', 'structuredRegions', 'valueNumbers'],
      `${observation.id} did not publish the full middle-end fact set`);
    assert.deepEqual(observation.phase8.invalidated, [], 'publishing facts must not invalidate anything');
  }
});

test('the final projection is proof-carrying and actually cuts over on this corpus', () => {
  const transformed = observations.filter((observation) => (observation.phase8Projection?.transformCount ?? 0) > 0);
  assert.ok(transformed.length > 0, 'the P8-I product projection never consumed a proved Phase 8 fact');
});

test('the interactive path runs only the canonical-facts stage', () => {
  const entry = corpus.functions.find((item) => item.id === 'quality.loop_nested.O2');
  const interactive = decompileEntry(entry, { profile:'fast', phase8Optimize:false });
  assert.ok(interactive.result, interactive.failure);
  assert.deepEqual([...interactive.result.phase8.enabledStages], ['canonical-facts']);
  assert.equal(interactive.result.phase8.transformCount, 0);
  assert.equal(interactive.result.phase8.published, true);
});

test('serial and parallel ledger publication digests agree for every frozen function', () => {
  assert.equal(parallel.observations.length, corpus.functions.length);
  assert.equal(parallel.publicationDigests.length, corpus.functions.length);
  for (const [index, entry] of corpus.functions.entries()) {
    const serial = observations[index];
    const worker = parallel.observations[index];
    const digest = parallel.publicationDigests[index];
    assert.equal(worker.id, entry.id, `worker result out of order at index ${index}`);
    assert.equal(worker.failure, undefined, `worker observation failed for ${entry.id}`);
    assert.equal(digest.failure, undefined, `worker publication failed for ${entry.id}`);
    assert.equal(digest.publicationDigest, serial.phase8?.publicationDigest,
      `serial and parallel publication differ for ${entry.id}`);
    assert.deepEqual(worker, serial, `serial and parallel observations differ for ${entry.id}`);
  }
});

test('the frozen corpus and baseline identity are committed rather than rebuilt at test time', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'tests/phase8/corpus/functions.json')));
  assert.ok(fs.existsSync(path.join(ROOT, 'tests/phase8/corpus/pre-phase8-observations.json')));
  assert.ok(fs.existsSync(path.join(ROOT, 'tests/phase8/corpus/pre-phase8-baseline-identity.json')));
});
