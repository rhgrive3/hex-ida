import { canonicalAddress, deepFreeze, jsonSafe, normalizeIdentity, stableStringify } from '../../core/identity/index.js';
import { createOriginSet } from '../../core/identity/origin.js';
import { analyzeSemanticDominance, dominatesBlock } from '../cfg/index.js';

export const MEMORY_SSA_CONTRACT_VERSION = '2.0.0';
export const MEMORY_SSA_ALIAS_RELATIONS = Object.freeze(['must', 'may', 'no', 'unknown']);
export const MEMORY_REGION_KINDS = Object.freeze([
  'stack-fixed',
  'global-absolute',
  'rooted-offset',
  'tls',
  'io',
  'physical-space',
  'unknown',
]);
export const MEMORY_SSA_DEFINITION_KINDS = Object.freeze([
  'entry',
  'memory-def',
  'memory-phi',
  'may-alias-clobber',
  'unknown-clobber',
  'call-clobber',
  'intrinsic-clobber',
]);
export const MEMORY_SSA_DEFAULT_BUDGET = Object.freeze({
  maxRegions: 65536,
  maxDefinitions: 262144,
  maxUses: 1048576,
  maxWorkItems: 4194304,
});

const ALIAS_SET = new Set(MEMORY_SSA_ALIAS_RELATIONS);
const REGION_SET = new Set(MEMORY_REGION_KINDS);
const DEF_SET = new Set(MEMORY_SSA_DEFINITION_KINDS);

function fail(code) { throw new TypeError(code); }

export class MemorySsaBudgetError extends TypeError {
  constructor(code) {
    super(code);
    this.name = 'MemorySsaBudgetError';
    this.code = code;
    this.status = 'budget-limited';
  }
}

function budgetFail(code) { throw new MemorySsaBudgetError(code); }
function object(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code);
  return value;
}
function nonEmpty(value, code) {
  if (typeof value !== 'string') fail(code);
  const text = value.trim();
  if (!text) fail(code);
  return text;
}
function positiveInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) fail(code);
  return value;
}

function deadlineInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(code);
  return value;
}
function array(value, code) {
  if (!Array.isArray(value)) fail(code);
  return value;
}
function assertAllowedKeys(input, allowed, code) {
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail(`${code}:${key}`);
}
function requiredOrigin(input, code) {
  if (!Object.hasOwn(input, 'origin')) fail(code);
  return createOriginSet(input.origin);
}
function signedIntegerString(value, code) {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail(code);
    return BigInt(value).toString();
  }
  if (typeof value === 'string') {
    let canonical;
    try { canonical = BigInt(value).toString(); }
    catch { fail(code); }
    if (canonical !== value) fail(code);
    return canonical;
  }
  fail(code);
}
// Canonical ordering must not depend on the host locale (#5756): default
// localeCompare collation flips for non-ASCII ids across ICU locales. IDs are
// arbitrary trimmed strings, so fixed code-unit comparison is the canonical
// total order.
function compareId(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function aliasRelation(value, code) {
  const relation = nonEmpty(value, code);
  if (!ALIAS_SET.has(relation)) fail(code);
  return relation;
}
function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('memory-ssa-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}

export export function validationWorkGuard(options) {
  const rawMaximum = options?.budget?.maxWorkItems;
  const maximum = rawMaximum == null
    ? MEMORY_SSA_DEFAULT_BUDGET.maxWorkItems
    : positiveInteger(rawMaximum, 'memory-ssa-invalid-budget-maxWorkItems');
  const rawDeadline = options?.deadline ?? options?.deadlineAt
    ?? options?.budget?.deadline ?? options?.budget?.deadlineAt ?? null;
  const deadline = rawDeadline == null
    ? null
    : deadlineInteger(rawDeadline, 'memory-ssa-invalid-budget-deadline');
  let used = 0;
  return () => {
    assertNotAborted(options);
    if (deadline != null && Date.now() >= deadline) budgetFail('memory-ssa-validation-deadline-exhausted');
    used += 1;
    if (used > maximum) budgetFail('memory-ssa-budget-exceeded-maxWorkItems');
  };
}
function limit(options, key) {
  if (options?.budget?.[key] == null) return MEMORY_SSA_DEFAULT_BUDGET[key];
  return positiveInteger(options.budget[key], `memory-ssa-invalid-budget-${key}`);
}

/**
 * Snapshot provenance is an ownership and staleness boundary, not display text:
 * it decides `memoryssa-stale-snapshot`, cache identity and exact-forwarding
 * capability binding. It therefore keeps the same primitive token domain as every
 * other canonical id (#4473 hardened the compat identity fields around it, and
 * `createAnalysisStatus` already requires a primitive non-empty string).
 *
 * `String()` is a conversion API: `String(['S-1'])`, `String({toString(){...}})`,
 * `String(1)` and `String(true)` all produce a canonical-looking id, so coercing
 * at the producer and again at each consumer let structured snapshots alias a
 * real snapshot and executed caller-controlled `toString()` hooks inside
 * provenance validation (#8804). Anything that is not already a primitive
 * non-empty string is rejected, and no coercion is ever invoked.
 */
export function canonicalSnapshotId(value, code = 'memory-ssa-snapshot-id-invalid') {
  return nonEmpty(value, code);
}

/**
 * Consumer-side view of the same policy. `null` is reserved for a genuinely
 * absent snapshot; malformed non-null values return `NaN`, which is deliberately
 * self-unequal. That distinction is important at comparison-only boundaries:
 * two arrays/objects/blank strings must never authenticate each other merely
 * because both failed normalization (#8804). No coercion hook is invoked.
 */
export function snapshotIdIdentity(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return Number.NaN;
  const text = value.trim();
  return text || Number.NaN;
}

export function createMemoryRegionRef(input) {
  input = object(input, 'memory-ssa-invalid-region');
  assertAllowedKeys(input, new Set(['id','kind','functionId','binaryId','offset','address','rootEntityId','addressSpace','rootIdentity','uncertaintyIdentity','widthBits','origin','metadata']), 'memory-ssa-unexpected-region-field');
  const kind = nonEmpty(input.kind, 'memory-ssa-region-kind-required');
  if (!REGION_SET.has(kind)) fail('memory-ssa-invalid-region-kind');
  const out = {
    id: nonEmpty(input.id, 'memory-ssa-region-id-required'),
    kind,
    functionId: input.functionId == null ? null : nonEmpty(input.functionId, 'memory-ssa-invalid-region-function-id'),
    binaryId: input.binaryId == null ? null : nonEmpty(input.binaryId, 'memory-ssa-invalid-region-binary-id'),
  };
  if (out.functionId == null && out.binaryId == null) fail('memory-ssa-region-scope-required');

  if (kind === 'stack-fixed') {
    if (out.functionId == null) fail('memory-ssa-stack-region-function-required');
    out.offset = signedIntegerString(input.offset, 'memory-ssa-invalid-region-offset');
  } else if (kind === 'global-absolute') {
    if (out.binaryId == null) fail('memory-ssa-global-region-binary-required');
    out.address = canonicalAddress(input.address);
  } else if (kind === 'rooted-offset') {
    out.rootEntityId = nonEmpty(input.rootEntityId, 'memory-ssa-region-root-required');
    out.offset = signedIntegerString(input.offset ?? 0, 'memory-ssa-invalid-region-offset');
    // A rooted-offset region may carry the storage domain its canonical proof
    // proved (tls/io-rooted descriptors, #5901). Flat-memory rooted-offsets
    // omit the field, matching the historical shape.
    if (input.addressSpace != null) out.addressSpace = nonEmpty(input.addressSpace, 'memory-ssa-region-address-space-required');
  } else if (kind === 'tls' || kind === 'io' || kind === 'physical-space') {
    out.addressSpace = nonEmpty(input.addressSpace, 'memory-ssa-region-address-space-required');
    if (input.rootIdentity != null) {
      try { out.rootIdentity = normalizeIdentity(input.rootIdentity, 'memory-ssa-invalid-region-root-identity'); }
      catch { fail('memory-ssa-invalid-region-root-identity'); }
    }
  } else if (kind === 'unknown') {
    if (input.uncertaintyIdentity == null
      || (typeof input.uncertaintyIdentity === 'string' && !input.uncertaintyIdentity.trim())) {
      fail('memory-ssa-unknown-region-identity-required');
    }
    out.uncertaintyIdentity = jsonSafe(input.uncertaintyIdentity);
  }
  if (input.widthBits != null) out.widthBits = positiveInteger(input.widthBits, 'memory-ssa-invalid-region-width');
  if (Object.hasOwn(input, 'origin')) out.origin = createOriginSet(input.origin);
  if (input.metadata != null) out.metadata = jsonSafe(input.metadata);
  return deepFreeze(out);
}

function normalizeIncoming(value) {
  return array(value ?? [], 'memory-ssa-invalid-phi-incoming')
    .map((item) => {
      item = object(item, 'memory-ssa-invalid-phi-incoming');
      assertAllowedKeys(item, new Set(['predecessorBlockId', 'definitionId']), 'memory-ssa-unexpected-phi-incoming-field');
      return {
        predecessorBlockId: nonEmpty(item.predecessorBlockId, 'memory-ssa-phi-predecessor-required'),
        definitionId: nonEmpty(item.definitionId, 'memory-ssa-phi-definition-required'),
      };
    })
    .sort((a, b) => compareId(a.predecessorBlockId, b.predecessorBlockId) || compareId(a.definitionId, b.definitionId));
}

function normalizeDefinition(input) {
  input = object(input, 'memory-ssa-invalid-definition');
  assertAllowedKeys(input, new Set(['id','kind','regionId','blockId','previousDefinitionIds','incoming','aliasRelation','sourceEntityId','origin','effectSummary','proof']), 'memory-ssa-unexpected-definition-field');
  const kind = nonEmpty(input.kind, 'memory-ssa-definition-kind-required');
  if (!DEF_SET.has(kind)) fail('memory-ssa-invalid-definition-kind');
  const previousDefinitionIds = [...new Set(
    array(input.previousDefinitionIds ?? [], 'memory-ssa-invalid-previous-definitions')
      .map((id) => nonEmpty(id, 'memory-ssa-invalid-previous-definition')),
  )].sort();
  const incoming = normalizeIncoming(input.incoming);
  if (kind === 'memory-phi' && incoming.length === 0) fail('memory-ssa-phi-incoming-required');
  if (kind !== 'memory-phi' && incoming.length !== 0) fail('memory-ssa-incoming-only-valid-for-phi');

  let relation = input.aliasRelation == null ? null : aliasRelation(input.aliasRelation, 'memory-ssa-invalid-alias-relation');
  if (kind === 'unknown-clobber') {
    relation ??= 'unknown';
    if (relation !== 'unknown') fail('memory-ssa-unknown-clobber-must-be-unknown-alias');
  }
  if (kind === 'may-alias-clobber') {
    relation ??= 'may';
    if (!['may', 'unknown'].includes(relation)) fail('memory-ssa-may-clobber-invalid-alias-relation');
  }
  if ((kind === 'call-clobber' || kind === 'intrinsic-clobber') && relation === 'no') {
    fail('memory-ssa-clobber-cannot-be-no-alias');
  }

  const out = {
    id: nonEmpty(input.id, 'memory-ssa-definition-id-required'),
    kind,
    regionId: nonEmpty(input.regionId, 'memory-ssa-definition-region-required'),
    blockId: input.blockId == null ? null : nonEmpty(input.blockId, 'memory-ssa-invalid-definition-block'),
    previousDefinitionIds,
    incoming,
    aliasRelation: relation,
    sourceEntityId: input.sourceEntityId == null ? null : nonEmpty(input.sourceEntityId, 'memory-ssa-invalid-source-entity-id'),
    origin: requiredOrigin(input, 'memory-ssa-definition-origin-required'),
  };
  if (input.effectSummary != null) out.effectSummary = jsonSafe(input.effectSummary);
  if (input.proof != null) out.proof = jsonSafe(input.proof);
  return deepFreeze(out);
}

function normalizeUse(input) {
  input = object(input, 'memory-ssa-invalid-use');
  assertAllowedKeys(input, new Set(['id','regionId','reachingDefinitionId','aliasRelation','blockId','sourceEntityId','origin']), 'memory-ssa-unexpected-use-field');
  const relation = input.aliasRelation == null ? 'must' : aliasRelation(input.aliasRelation, 'memory-ssa-invalid-alias-relation');
  if (relation === 'no') fail('memory-ssa-reaching-definition-cannot-be-no-alias');
  return deepFreeze({
    id: nonEmpty(input.id, 'memory-ssa-use-id-required'),
    regionId: nonEmpty(input.regionId, 'memory-ssa-use-region-required'),
    reachingDefinitionId: nonEmpty(input.reachingDefinitionId, 'memory-ssa-reaching-definition-required'),
    aliasRelation: relation,
    blockId: input.blockId == null ? null : nonEmpty(input.blockId, 'memory-ssa-invalid-use-block'),
    sourceEntityId: nonEmpty(input.sourceEntityId, 'memory-ssa-use-source-entity-required'),
    origin: requiredOrigin(input, 'memory-ssa-use-origin-required'),
  });
}

function cfgMap(cfg) {
  return cfg ? new Map((cfg.blocks ?? []).map((block) => [block.id, block])) : null;
}

function dominanceFor(cfg, cache) {
  if (!cfg) return null;
  if (!cache.has(cfg)) {
    try {
      cache.set(cfg, analyzeSemanticDominance(cfg));
    } catch {
      // A CFG that cannot answer dominance keeps phi-edge validation at the
      // predecessor-membership level; everything else still fails closed.
      cache.set(cfg, null);
    }
  }
  return cache.get(cfg);
}

export function createMemorySsaContract(input, options = {}) {
  assertNotAborted(options);
  const work = validationWorkGuard(options);
  work();
  input = object(input, 'memory-ssa-invalid-contract');
  assertAllowedKeys(input, new Set(['contractVersion','functionId','regions','definitions','uses']), 'memory-ssa-unexpected-contract-field');
  if (input.contractVersion != null && String(input.contractVersion) !== MEMORY_SSA_CONTRACT_VERSION) {
    fail('memory-ssa-contract-version-mismatch');
  }

  const functionId = nonEmpty(input.functionId, 'memory-ssa-function-id-required');
  const cfg = options.cfg;
  // Block IDs are function-local. A foreign CFG cannot authorize this contract
  // merely because its block/predecessor names happen to match.
  if (cfg != null && (typeof cfg !== 'object' || Array.isArray(cfg) || cfg.functionId !== functionId)) {
    fail('memory-ssa-cfg-function-mismatch');
  }

  const rawRegions = array(input.regions, 'memory-ssa-regions-required');
  const rawDefinitions = array(input.definitions, 'memory-ssa-definitions-required');
  const rawUses = array(input.uses, 'memory-ssa-uses-required');
  if (rawRegions.length > limit(options, 'maxRegions')) budgetFail('memory-ssa-budget-exceeded-maxRegions');
  if (rawDefinitions.length > limit(options, 'maxDefinitions')) budgetFail('memory-ssa-budget-exceeded-maxDefinitions');
  if (rawUses.length > limit(options, 'maxUses')) budgetFail('memory-ssa-budget-exceeded-maxUses');

  const regions = rawRegions
    .map((region) => { work(); return createMemoryRegionRef(region); })
    .sort((a, b) => compareId(a.id, b.id));
  const definitions = rawDefinitions
    .map((definition) => { work(); return normalizeDefinition(definition); })
    .sort((a, b) => compareId(a.id, b.id));
  const uses = rawUses
    .map((use) => { work(); return normalizeUse(use); })
    .sort((a, b) => compareId(a.id, b.id));

  const regionById = new Map();
  for (const region of regions) {
    work();
    if (regionById.has(region.id)) fail('memory-ssa-duplicate-region-id');
    // A function-local region owned by a different function must never enter
    // this contract (#5359): stack-fixed regions are function-scoped, so a
    // foreign functionId would break the function-local stack invariant.
    // Function-unscoped regions (global/tls/io/unknown) carry functionId null.
    if (region.functionId != null && region.functionId !== functionId) {
      fail('memory-ssa-region-function-mismatch');
    }
    regionById.set(region.id, region);
  }
  const definitionById = new Map();
  for (const definition of definitions) {
    assertNotAborted(options);
    work();
    if (definitionById.has(definition.id)) fail('memory-ssa-duplicate-definition-id');
    if (!regionById.has(definition.regionId)) fail('memory-ssa-invalid-definition-region');
    definitionById.set(definition.id, definition);
  }

  const blocks = cfgMap(cfg);
  // Canonical Semantic CFGs are immutable. Reuse per-block predecessor and
  // dominator membership facts across MemorySSA PHIs; mutable/foreign CFGs keep
  // the legacy live-array reads below.
  const cacheCfgFacts = blocks && Object.isFrozen(cfg) && Object.isFrozen(cfg.blocks);
  const phiPredecessorCache = new Map();
  const predecessorInfo = (blockId, block) => {
    let info = phiPredecessorCache.get(blockId);
    if (info) return info;
    const expected = block.predecessors.slice().sort();
    info = { expected, members:new Set(expected) };
    phiPredecessorCache.set(blockId, info);
    return info;
  };
  // Dominance is computed at most once per contract validation (#5411).
  const dominanceCache = new Map();
  for (const definition of definitions) {
    work();
    if (blocks && definition.blockId != null && !blocks.has(definition.blockId)) fail('memory-ssa-invalid-definition-block');
    for (const previousId of definition.previousDefinitionIds) {
      work();
      if (previousId === definition.id) fail('memory-ssa-cyclic-definition');
      const previous = definitionById.get(previousId);
      if (!previous) fail('memory-ssa-dangling-previous-definition');
      if (previous.regionId !== definition.regionId) fail('memory-ssa-cross-region-definition-link');
    }
    for (const incoming of definition.incoming) {
      work();
      const prior = definitionById.get(incoming.definitionId);
      if (!prior) fail('memory-ssa-dangling-phi-definition');
      if (prior.regionId !== definition.regionId) fail('memory-ssa-cross-region-definition-link');
    }
    if (definition.kind !== 'memory-phi') continue;
    // Predecessor uniqueness is structural, independent of optional CFG proof.
    const incomingPreds = definition.incoming.map((item) => item.predecessorBlockId);
    if (new Set(incomingPreds).size !== incomingPreds.length) fail('memory-ssa-duplicate-phi-predecessor');
    if (!blocks) continue;
    if (definition.blockId == null) fail('memory-ssa-phi-block-required');
    const block = blocks.get(definition.blockId);
    if (!block) fail('memory-ssa-invalid-definition-block');
    if (!cacheCfgFacts) {
      for (const pred of incomingPreds) {
        work();
        if (!block.predecessors.includes(pred)) fail('memory-ssa-phi-predecessor-not-in-cfg');
      }
      if (stableStringify(incomingPreds.slice().sort()) !== stableStringify(block.predecessors.slice().sort())) {
        fail('memory-ssa-phi-predecessor-set-incomplete');
      }
    } else {
      const info = predecessorInfo(definition.blockId, block);
      for (const pred of incomingPreds) {
        work();
        if (!info.members.has(pred)) fail('memory-ssa-phi-predecessor-not-in-cfg');
      }
      const incoming = incomingPreds.slice().sort();
      if (incoming.length !== info.expected.length || incoming.some((pred, index) => pred !== info.expected[index])) {
        fail('memory-ssa-phi-predecessor-set-incomplete');
      }
    }
    // Each phi argument must be available on its own edge (#5411): the
    // argument's definition block must be the predecessor itself or dominate
    // it. A block-local definition attributed to the opposite predecessor
    // (which it does not dominate) is not canonical MemorySSA. Definitions
    // without a block stay unpinned.
    const dominance = dominanceFor(cfg, dominanceCache);
    const reachableBlocks = dominance ? new Set(dominance.reachable ?? []) : null;
    if (dominance) for (const incoming of definition.incoming) {
      const prior = definitionById.get(incoming.definitionId);
      if (prior?.blockId == null || prior.blockId === incoming.predecessorBlockId) continue;
      if (reachableBlocks && !reachableBlocks.has(incoming.predecessorBlockId)) continue;
      if (!dominatesBlock(dominance, prior.blockId, incoming.predecessorBlockId)) {
        fail('memory-ssa-phi-incoming-edge-mismatch');
      }
    }
  }

  // Reject self-cyclic and multi-step cyclic non-phi definition chains (HEX-590).
  const nonPhiVisit = new Map();
  const checkNonPhiAcyclic = (def) => {
    if (!def || def.kind === 'memory-phi') return;
    const state = nonPhiVisit.get(def.id);
    if (state === 1) fail('memory-ssa-cyclic-definition');
    if (state === 2) return;
    nonPhiVisit.set(def.id, 1);
    for (const prevId of def.previousDefinitionIds) {
      work();
      if (prevId === def.id) fail('memory-ssa-cyclic-definition');
      const prev = definitionById.get(prevId);
      if (prev && prev.kind !== 'memory-phi') checkNonPhiAcyclic(prev);
    }
    nonPhiVisit.set(def.id, 2);
  };
  for (const definition of definitions) checkNonPhiAcyclic(definition);

  const dominanceForUses = dominanceFor(cfg, dominanceCache);
  const reachableForUses = dominanceForUses ? new Set(dominanceForUses.reachable ?? []) : null;
  const useIds = new Set();
  const reachingDefinitionLinks = [];
  for (const use of uses) {
    assertNotAborted(options);
    work();
    if (useIds.has(use.id)) fail('memory-ssa-duplicate-use-id');
    useIds.add(use.id);
    if (!regionById.has(use.regionId)) fail('memory-ssa-invalid-use-region');
    const definition = definitionById.get(use.reachingDefinitionId);
    if (!definition) fail('memory-ssa-dangling-reaching-definition');
    if (definition.regionId !== use.regionId) fail('memory-ssa-cross-region-reaching-definition');
    if (blocks && use.blockId != null && !blocks.has(use.blockId)) fail('memory-ssa-invalid-use-block');
    if (dominanceForUses && use.blockId != null && definition.blockId != null
        && definition.blockId !== use.blockId
        && reachableForUses.has(use.blockId)
        && !dominatesBlock(dominanceForUses, definition.blockId, use.blockId)) {
      fail('memory-ssa-definition-does-not-dominate-use');
    }
    reachingDefinitionLinks.push(deepFreeze({
      useId: use.id,
      definitionId: definition.id,
      regionId: use.regionId,
      aliasRelation: use.aliasRelation,
    }));
    work();
  }
  reachingDefinitionLinks.sort((a, b) => compareId(a.useId, b.useId));

  return deepFreeze({
    contractVersion: MEMORY_SSA_CONTRACT_VERSION,
    functionId,
    regions,
    definitions,
    uses,
    reachingDefinitionLinks,
  });
}
