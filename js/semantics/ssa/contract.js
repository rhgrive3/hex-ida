import { deepFreeze, jsonSafe, stableStringify } from '../../core/identity/index.js';
import { createOriginSet } from '../../core/identity/origin.js';
import { analyzeSemanticDominance, dominatesBlock, withCanonicalDominanceFrontier } from '../cfg/index.js';

export const SEMANTIC_SSA_CONTRACT_VERSION = '2.0.0';
export const SEMANTIC_SSA_DEFINITION_KINDS = Object.freeze([
  'definition',
  'phi',
  'entry',
  'unknown',
  'undef',
]);
export const SEMANTIC_SSA_DEFAULT_BUDGET = Object.freeze({
  maxDefinitions: 262144,
  maxUses: 1048576,
  maxLinks: 2097152,
});

const DEF_KINDS = new Set(SEMANTIC_SSA_DEFINITION_KINDS);
const VIRTUAL_ENTRY_PREDECESSOR_BASE = '@semantic-ssa-virtual-entry';
const frozenCfgIndexCache = new WeakMap();

function frozenCfgIndex(cfg) {
  if (!cfg || typeof cfg !== 'object' || !Object.isFrozen(cfg)
      || !Array.isArray(cfg.blocks) || !Object.isFrozen(cfg.blocks)) {
    return null;
  }
  let cached = frozenCfgIndexCache.get(cfg);
  if (cached) return cached;
  const blocks = new Map();
  for (const block of cfg.blocks) {
    if (!block || typeof block !== 'object' || !Object.isFrozen(block)) return null;
    if (!blocks.has(block.id)) blocks.set(block.id, block);
  }
  let virtualEntry = VIRTUAL_ENTRY_PREDECESSOR_BASE;
  let suffix = 0;
  while (blocks.has(virtualEntry)) virtualEntry = `${VIRTUAL_ENTRY_PREDECESSOR_BASE}#${++suffix}`;
  cached = { blocks, virtualEntry };
  frozenCfgIndexCache.set(cfg, cached);
  return cached;
}

export function semanticSsaVirtualEntryPredecessor(cfg) {
  const cached = frozenCfgIndex(cfg);
  if (cached) return cached.virtualEntry;
  const ids = new Set((cfg?.blocks ?? []).map((block) => block.id));
  let candidate = VIRTUAL_ENTRY_PREDECESSOR_BASE;
  let suffix = 0;
  while (ids.has(candidate)) candidate = `${VIRTUAL_ENTRY_PREDECESSOR_BASE}#${++suffix}`;
  return candidate;
}

export function isStateUnknown(node) {
  if (node.kind === 'unknown-state-write') return true;
  if (node.unknown?.categories?.includes('state')) return true;
  if (node.kind === 'call' && node.call?.unknownEffects?.categories?.includes('state')) return true;
  return false;
}
export function functionLevelStateEvidenceMissing(ir) {
  if (ir.completeness === 'complete') return false;
  const locatedStateUnknowns = new Set();
  for (const node of ir.nodes) {
    if (isStateUnknown(node)) locatedStateUnknowns.add(node.id);
  }
  // Reasons describe uncertainty, not its identity or position. Only an
  // explicit reference to a represented state clobber locates this record;
  // another record with the same reason may still describe a missing region.
  return ir.unknowns.some((entry) =>
    (entry.categories.length === 0 || entry.categories.includes('state'))
    && !locatedStateUnknowns.has(entry.detail?.nodeId));
}

// #9993: a real state write named "@function-level-state-unknown:r1"
// must not become the location of r1's synthetic clobber. Reserve both
// the entry ID and its per-node family in a single pass, including IDs
// containing ':'. See tests/semantic-v2/ssa-build.test.mjs.
export function semanticSsaUnknownStatePrefix(nodes, tick) {
  const base = '@function-level-state-unknown';
  const taken = new Set();
  for (const id of nodes.keys()) {
    tick();
    if (!id.startsWith(base)) continue;
    const split = id.indexOf(':');
    if (split === -1) taken.add(id);
    else if (nodes.has(id.slice(split + 1))) taken.add(id.slice(0, split));
  }
  let candidate = base;
  for (let i = 1; taken.has(candidate); i++) {
    tick();
    candidate = base + '#' + i;
  }
  return candidate;
}

export function semanticSsaPhiPredecessors(cfg, blockId) {
  const cached = frozenCfgIndex(cfg);
  const block = cached
    ? cached.blocks.get(blockId)
    : (cfg?.blocks ?? []).find((candidate) => candidate.id === blockId);
  if (!block) return [];
  const predecessors = block.predecessors.slice();
  if (blockId === cfg.entryBlockId && predecessors.length > 0) {
    predecessors.push(cached ? cached.virtualEntry : semanticSsaVirtualEntryPredecessor(cfg));
  }
  return predecessors.sort();
}

export function analyzeSemanticSsaDominance(cfg, options = {}) {
  const dominance = analyzeSemanticDominance(cfg, options);
  const entry = cfg.blocks.find((block) => block.id === cfg.entryBlockId);
  if (!entry || entry.predecessors.length === 0) return dominance;

  // Model the external function-entry edge as a virtual predecessor without
  // mutating the caller-visible CFG. In the augmented graph, every real
  // dominator of a reachable backedge predecessor has the real entry block in
  // its dominance frontier. This includes the entry itself for self/backedges.
  const reachable = new Set(dominance.reachable);
  const frontier = Object.fromEntries(Object.entries(dominance.dominanceFrontier)
    .map(([blockId, ids]) => [blockId, new Set(ids)]));
  for (const predecessor of entry.predecessors) {
    if (!reachable.has(predecessor)) continue;
    for (const dominator of dominance.dominators[predecessor] ?? []) {
      frontier[dominator]?.add(cfg.entryBlockId);
    }
  }
  const dominanceFrontier = Object.fromEntries(Object.entries(frontier)
    .map(([blockId, ids]) => [blockId, [...ids].sort()]));
  return withCanonicalDominanceFrontier(dominance, dominanceFrontier);
}

function fail(code) { throw new TypeError(code); }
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
function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('semantic-ssa-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}
function limit(options, key) {
  if (options?.budget?.[key] == null) return SEMANTIC_SSA_DEFAULT_BUDGET[key];
  return positiveInteger(options.budget[key], `semantic-ssa-invalid-budget-${key}`);
}
function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function preflightPhiLinkBudget(definitions, maximum, options) {
  let used = 0;
  const incomingSnapshots = new Array(definitions.length);
  for (let index = 0; index < definitions.length; index++) {
    assertNotAborted(options);
    const definition = definitions[index];
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) continue;
    const incoming = definition.incoming;
    if (!Array.isArray(incoming)) {
      incomingSnapshots[index] = incoming;
      continue;
    }
    const length = incoming.length;
    if (!Number.isSafeInteger(length) || length < 0) fail('semantic-ssa-invalid-phi-incoming');
    if (length > maximum - used) fail('semantic-ssa-budget-exceeded-maxLinks');
    // Snapshot exactly the bounded entry count charged above. Later getters on
    // the definition may mutate the caller-owned array, but normalization must
    // never observe more PHI links than maxLinks preflight accounted for.
    const snapshot = new Array(length);
    for (let itemIndex = 0; itemIndex < length; itemIndex++) {
      assertNotAborted(options);
      snapshot[itemIndex] = incoming[itemIndex];
    }
    incomingSnapshots[index] = snapshot;
    used += length;
  }
  return { used, incomingSnapshots };
}

function normalizeIncoming(value) {
  return array(value ?? [], 'semantic-ssa-invalid-phi-incoming')
    .map((item) => {
      item = object(item, 'semantic-ssa-invalid-phi-incoming');
      assertAllowedKeys(item, new Set(['predecessorBlockId', 'valueId']), 'semantic-ssa-unexpected-phi-incoming-field');
      return {
        predecessorBlockId: nonEmpty(item.predecessorBlockId, 'semantic-ssa-phi-predecessor-required'),
        valueId: nonEmpty(item.valueId, 'semantic-ssa-phi-value-required'),
      };
    })
    .sort((a, b) => compareText(a.predecessorBlockId, b.predecessorBlockId) || compareText(a.valueId, b.valueId));
}

function normalizeDefinition(input, incomingSnapshot) {
  input = object(input, 'semantic-ssa-invalid-definition');
  assertAllowedKeys(input, new Set(['definitionId','valueId','kind','blockId','variableKey','sourceEntityId','incoming','origin','proof']), 'semantic-ssa-unexpected-definition-field');
  const kind = nonEmpty(input.kind, 'semantic-ssa-definition-kind-required');
  if (!DEF_KINDS.has(kind)) fail('semantic-ssa-invalid-definition-kind');
  const incoming = normalizeIncoming(incomingSnapshot);
  if (kind === 'phi' && incoming.length === 0) fail('semantic-ssa-phi-incoming-required');
  if (kind !== 'phi' && incoming.length !== 0) fail('semantic-ssa-incoming-only-valid-for-phi');
  const out = {
    definitionId: nonEmpty(input.definitionId, 'semantic-ssa-definition-id-required'),
    valueId: nonEmpty(input.valueId, 'semantic-ssa-value-id-required'),
    kind,
    blockId: input.blockId == null ? null : nonEmpty(input.blockId, 'semantic-ssa-invalid-block-id'),
    variableKey: input.variableKey == null ? null : nonEmpty(input.variableKey, 'semantic-ssa-invalid-variable-key'),
    sourceEntityId: input.sourceEntityId == null ? null : nonEmpty(input.sourceEntityId, 'semantic-ssa-invalid-source-entity-id'),
    incoming,
    origin: requiredOrigin(input, 'semantic-ssa-definition-origin-required'),
  };
  if (input.proof != null) out.proof = jsonSafe(input.proof);
  return deepFreeze(out);
}

function normalizeUse(input) {
  input = object(input, 'semantic-ssa-invalid-use');
  assertAllowedKeys(input, new Set(['useId','valueId','blockId','sourceEntityId','origin','proof']), 'semantic-ssa-unexpected-use-field');
  const out = {
    useId: nonEmpty(input.useId, 'semantic-ssa-use-id-required'),
    valueId: nonEmpty(input.valueId, 'semantic-ssa-use-value-id-required'),
    blockId: input.blockId == null ? null : nonEmpty(input.blockId, 'semantic-ssa-invalid-use-block-id'),
    sourceEntityId: nonEmpty(input.sourceEntityId, 'semantic-ssa-use-source-entity-required'),
    origin: requiredOrigin(input, 'semantic-ssa-use-origin-required'),
  };
  if (input.proof != null) out.proof = jsonSafe(input.proof);
  return deepFreeze(out);
}

function cfgMaps(cfg) {
  if (!cfg) return null;
  return { blocks: new Map((cfg.blocks ?? []).map((block) => [block.id, block])) };
}

function dominanceFor(cfg, cache, options = {}) {
  if (!cfg) return null;
  if (!cache.has(cfg)) {
    const domOptions = {};
    if (options?.signal) domOptions.signal = options.signal;
    if (options?.budget) domOptions.budget = options.budget;
    cache.set(cfg, analyzeSemanticDominance(cfg, domOptions));
  }
  return cache.get(cfg);
}

export function createSemanticSsaContract(input, options = {}) {
  assertNotAborted(options);
  input = object(input, 'semantic-ssa-invalid-contract');
  assertAllowedKeys(input, new Set(['contractVersion','functionId','definitions','uses']), 'semantic-ssa-unexpected-contract-field');
  if (input.contractVersion != null && (
    typeof input.contractVersion !== 'string'
    || input.contractVersion !== SEMANTIC_SSA_CONTRACT_VERSION
  )) {
    fail('semantic-ssa-contract-version-mismatch');
  }

  const functionId = nonEmpty(input.functionId, 'semantic-ssa-function-id-required');
  const cfg = options.cfg;
  // Block IDs are function-local. A foreign CFG cannot authorize this contract
  // merely because its block/predecessor names happen to match.
  if (cfg != null && (typeof cfg !== 'object' || Array.isArray(cfg) || cfg.functionId !== functionId)) {
    fail('semantic-ssa-cfg-function-mismatch');
  }

  const rawDefinitions = array(input.definitions, 'semantic-ssa-definitions-required');
  const rawUses = array(input.uses, 'semantic-ssa-uses-required');
  const maxDefinitions = limit(options, 'maxDefinitions');
  const maxUses = limit(options, 'maxUses');
  const maxLinks = limit(options, 'maxLinks');
  const definitionCount = rawDefinitions.length;
  const useCount = rawUses.length;
  if (definitionCount > maxDefinitions) fail('semantic-ssa-budget-exceeded-maxDefinitions');
  if (useCount > maxUses) fail('semantic-ssa-budget-exceeded-maxUses');
  if (useCount > maxLinks) fail('semantic-ssa-budget-exceeded-maxLinks');

  // Freeze the charged root cardinalities before any caller-controlled item
  // getter runs. Preflight and normalization consume only these private arrays,
  // so post-check growth cannot escape maxDefinitions/maxUses/maxLinks.
  const definitionInputs = new Array(definitionCount);
  for (let index = 0; index < definitionCount; index++) {
    assertNotAborted(options);
    definitionInputs[index] = rawDefinitions[index];
  }
  const useInputs = new Array(useCount);
  for (let index = 0; index < useCount; index++) {
    assertNotAborted(options);
    useInputs[index] = rawUses[index];
  }

  const { used: phiLinkCount, incomingSnapshots } = preflightPhiLinkBudget(definitionInputs, maxLinks, options);
  if (useCount > maxLinks - phiLinkCount) fail('semantic-ssa-budget-exceeded-maxLinks');

  const definitions = [];
  for (let index = 0; index < definitionInputs.length; index++) {
    assertNotAborted(options);
    definitions.push(normalizeDefinition(definitionInputs[index], incomingSnapshots[index]));
  }
  definitions.sort((a, b) => compareText(a.valueId, b.valueId) || compareText(a.definitionId, b.definitionId));

  const uses = [];
  for (const use of useInputs) {
    assertNotAborted(options);
    uses.push(normalizeUse(use));
  }
  uses.sort((a, b) => compareText(a.useId, b.useId));

  const definitionByValue = new Map();
  const definitionIds = new Set();
  for (const definition of definitions) {
    assertNotAborted(options);
    if (definitionByValue.has(definition.valueId)) fail('semantic-ssa-duplicate-value-id');
    if (definitionIds.has(definition.definitionId)) fail('semantic-ssa-duplicate-definition-id');
    definitionByValue.set(definition.valueId, definition);
    definitionIds.add(definition.definitionId);
  }

  const cfgInfo = cfgMaps(cfg);
  // Canonical CFGs are deeply frozen by createSemanticCfg(). Only cache facts for
  // that immutable production form; mutable caller-supplied CFGs keep the exact
  // legacy re-read behavior below.
  const cacheCfgFacts = cfgInfo && Object.isFrozen(cfg) && Object.isFrozen(cfg.blocks);
  let cachedVirtualEntryPredecessor;
  let hasCachedVirtualEntryPredecessor = false;
  const virtualEntryPredecessor = () => {
    if (!cacheCfgFacts) return semanticSsaVirtualEntryPredecessor(cfg);
    if (!hasCachedVirtualEntryPredecessor) {
      cachedVirtualEntryPredecessor = semanticSsaVirtualEntryPredecessor(cfg);
      hasCachedVirtualEntryPredecessor = true;
    }
    return cachedVirtualEntryPredecessor;
  };
  // PHI validation can visit many definitions in the same block. Cache CFG-derived
  // facts once per contract instead of rescanning the whole CFG for every PHI.
  const phiPredecessorCache = new Map();
  const phiPredecessorInfo = (blockId, block) => {
    if (phiPredecessorCache.has(blockId)) return phiPredecessorCache.get(blockId);
    const hasVirtualEntry = blockId === cfg.entryBlockId && block.predecessors.length > 0;
    const expected = block.predecessors.slice();
    if (hasVirtualEntry) expected.push(virtualEntryPredecessor());
    expected.sort();
    const info = { hasVirtualEntry, expected, members: new Set(expected) };
    phiPredecessorCache.set(blockId, info);
    return info;
  };
  // Dominance is computed at most once per contract validation (#5413).
  const dominanceCache = new Map();
  const useIds = new Set();
  for (const use of uses) {
    assertNotAborted(options);
    if (useIds.has(use.useId)) fail('semantic-ssa-duplicate-use-id');
    useIds.add(use.useId);
    if (!definitionByValue.has(use.valueId)) fail('semantic-ssa-dangling-value-id');
    if (cfgInfo && use.blockId != null && !cfgInfo.blocks.has(use.blockId)) fail('semantic-ssa-invalid-use-block');
  }

  for (const definition of definitions) {
    assertNotAborted(options);
    if (cfgInfo && definition.blockId != null && !cfgInfo.blocks.has(definition.blockId)) {
      fail('semantic-ssa-invalid-definition-block');
    }
    for (const incoming of definition.incoming) {
      assertNotAborted(options);
      const prior = definitionByValue.get(incoming.valueId);
      if (!prior) fail('semantic-ssa-dangling-phi-value-id');
      if (definition.kind === 'phi' && prior.variableKey !== definition.variableKey) {
        fail('semantic-ssa-phi-variable-key-mismatch');
      }
    }
    if (definition.kind !== 'phi' || !cfgInfo) continue;
    if (definition.blockId == null) fail('semantic-ssa-phi-block-required');
    const block = cfgInfo.blocks.get(definition.blockId);
    if (!block) fail('semantic-ssa-invalid-definition-block');
    const incomingPreds = definition.incoming.map((item) => item.predecessorBlockId);
    if (new Set(incomingPreds).size !== incomingPreds.length) fail('semantic-ssa-duplicate-phi-predecessor');
    let hasVirtualEntry;
    let currentVirtualEntryPredecessor;
    if (!cacheCfgFacts) {
      currentVirtualEntryPredecessor = virtualEntryPredecessor();
      hasVirtualEntry = definition.blockId === cfg.entryBlockId && block.predecessors.length > 0;
      for (const pred of incomingPreds) {
        if (hasVirtualEntry && pred === currentVirtualEntryPredecessor) continue;
        if (!block.predecessors.includes(pred)) fail('semantic-ssa-phi-predecessor-not-in-cfg');
      }
      if (stableStringify(incomingPreds.slice().sort()) !== stableStringify(semanticSsaPhiPredecessors(cfg, definition.blockId))) {
        fail('semantic-ssa-phi-predecessor-set-incomplete');
      }
    } else {
      const predecessorInfo = phiPredecessorInfo(definition.blockId, block);
      ({ hasVirtualEntry } = predecessorInfo);
      currentVirtualEntryPredecessor = virtualEntryPredecessor();
      for (const pred of incomingPreds) {
        if (!predecessorInfo.members.has(pred)) fail('semantic-ssa-phi-predecessor-not-in-cfg');
      }
      const sortedIncomingPreds = incomingPreds.slice().sort();
      if (sortedIncomingPreds.length !== predecessorInfo.expected.length
        || sortedIncomingPreds.some((pred, index) => pred !== predecessorInfo.expected[index])) {
        fail('semantic-ssa-phi-predecessor-set-incomplete');
      }
    }
    // Each phi argument must be available on its own edge (#5413): the
    // argument's definition block must be the predecessor itself or dominate
    // it. A branch-local value attributed to the opposite predecessor (which
    // it does not dominate) is not canonical SSA. Definitions without a
    // block stay unpinned.
    const dominance = dominanceFor(cfg, dominanceCache, options);
    for (const incoming of definition.incoming) {
      const prior = definitionByValue.get(incoming.valueId);
      if (hasVirtualEntry && incoming.predecessorBlockId === currentVirtualEntryPredecessor) {
        if (!['entry-seed', 'implicit-undef'].includes(prior?.proof?.kind)) fail('semantic-ssa-entry-phi-seed-required');
        if (prior?.blockId !== cfg.entryBlockId) fail('semantic-ssa-entry-phi-seed-block-mismatch');
        continue;
      }
      if (!dominance) fail('semantic-ssa-dominance-unavailable');
      if (prior?.blockId == null || prior.blockId === incoming.predecessorBlockId) continue;
      if (!dominatesBlock(dominance, prior.blockId, incoming.predecessorBlockId)) {
        fail('semantic-ssa-phi-incoming-edge-mismatch');
      }
    }
  }

  const useDefLinks = uses
    .map((use) => deepFreeze({
      useId: use.useId,
      valueId: use.valueId,
      definitionId: definitionByValue.get(use.valueId).definitionId,
    }))
    .sort((a, b) => compareText(a.useId, b.useId));

  const usesByDefinition = new Map(definitions.map((definition) => [definition.definitionId, []]));
  for (const link of useDefLinks) usesByDefinition.get(link.definitionId).push(link.useId);
  const defUseLinks = definitions.map((definition) => deepFreeze({
    definitionId: definition.definitionId,
    valueId: definition.valueId,
    useIds: usesByDefinition.get(definition.definitionId).sort(),
  }));

  return deepFreeze({
    contractVersion: SEMANTIC_SSA_CONTRACT_VERSION,
    functionId,
    definitions,
    uses,
    useDefLinks,
    defUseLinks,
  });
}
