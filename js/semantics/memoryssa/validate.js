import { deepFreeze, stableStringify } from '../../core/identity/index.js';
import { createMemorySsaContract, MemorySsaBudgetError } from './contract.js';
import {
  isCanonicalMemorySsaProducerArtifact,
  MEMORY_SSA_BUILD_VERSION,
} from './build.js';
import { isCanonicalSemanticCfg } from '../cfg/index.js';

const validatedMemorySsa = new WeakSet();
const validatedMemorySsaByCfg = new WeakMap();

function fail(code) { throw new TypeError(code); }
function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('memory-ssa-validate-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}
function resolveDeadline(options) {
  const rawDeadline = options?.deadline ?? options?.deadlineAt
    ?? options?.budget?.deadline ?? options?.budget?.deadlineAt ?? null;
  if (rawDeadline == null) return null;
  if (typeof rawDeadline !== 'number' || !Number.isSafeInteger(rawDeadline)) {
    fail('memory-ssa-invalid-budget-deadline');
  }
  return rawDeadline;
}
function assertWithinLimits(options, deadline) {
  assertNotAborted(options);
  if (deadline != null && Date.now() >= deadline) {
    throw new MemorySsaBudgetError('memory-ssa-validation-deadline-exhausted');
  }
}
function hasTransformProvenance(entity) {
  return Array.isArray(entity?.origin?.transforms)
    && entity.origin.transforms.some((transform) => transform.passId === 'semantic-memoryssa');
}

export function validateMemorySsa(memorySsa, options = {}) {
  assertNotAborted(options);
  if (!memorySsa || typeof memorySsa !== 'object') fail('memory-ssa-validate-analysis-required');
  const isTrustedFrozen = Object.isFrozen(memorySsa)
    && (isCanonicalMemorySsaProducerArtifact(memorySsa) || validatedMemorySsa.has(memorySsa));
  if (isTrustedFrozen && options.budget == null && options.deadline == null && options.deadlineAt == null) {
    if (options.cfg == null) return memorySsa;
    if (isCanonicalSemanticCfg(options.cfg)
        && validatedMemorySsaByCfg.get(memorySsa)?.has(options.cfg)) {
      return memorySsa;
    }
  }
  const deadline = resolveDeadline(options);
  assertWithinLimits(options, deadline);
  const contract = createMemorySsaContract({
    contractVersion: memorySsa.contractVersion,
    functionId: memorySsa.functionId,
    regions: memorySsa.regions,
    definitions: memorySsa.definitions,
    uses: memorySsa.uses,
  }, {
    signal: options.signal,
    budget: options.budget,
    cfg: options.cfg,
    ...(options.deadline !== undefined ? { deadline: options.deadline } : {}),
    ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
  });
  assertWithinLimits(options, deadline);

  if (memorySsa.buildVersion != null && memorySsa.buildVersion !== MEMORY_SSA_BUILD_VERSION) {
    fail('memory-ssa-validate-build-version-mismatch');
  }
  const built = memorySsa.buildVersion === MEMORY_SSA_BUILD_VERSION;
  if (built && !Array.isArray(memorySsa.accessMetadata)) fail('memory-ssa-validate-access-metadata-required');
  if (built) {
    for (const definition of contract.definitions) {
      assertWithinLimits(options, deadline);
      if (!hasTransformProvenance(definition)) fail('memory-ssa-validate-definition-provenance-missing');
    }
    for (const use of contract.uses) {
      assertWithinLimits(options, deadline);
      if (!hasTransformProvenance(use)) fail('memory-ssa-validate-use-provenance-missing');
    }
  }

  const definitionIds = new Set(contract.definitions.map((definition) => definition.id));
  const definitionById = new Map(contract.definitions.map((definition) => [definition.id, definition]));
  const useIds = new Set(contract.uses.map((use) => use.id));
  const useById = new Map(contract.uses.map((use) => [use.id, use]));
  const regionIds = new Set(contract.regions.map((region) => region.id));
  const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  if (memorySsa.useDefLinks != null) {
    assertWithinLimits(options, deadline);
    if (!Array.isArray(memorySsa.useDefLinks)) fail('memory-ssa-validate-use-def-index-mismatch');
    const expected = contract.reachingDefinitionLinks
      .map((link) => {
        assertWithinLimits(options, deadline);
        return { ...link };
      })
      .sort((a, b) => compareText(a.useId, b.useId));
    const actual = memorySsa.useDefLinks
      .map((link) => {
        assertWithinLimits(options, deadline);
        if (!link || typeof link !== 'object' || Array.isArray(link) || typeof link.useId !== 'string') {
          fail('memory-ssa-validate-use-def-index-mismatch');
        }
        return { ...link };
      })
      .sort((a, b) => compareText(a.useId, b.useId));
    assertWithinLimits(options, deadline);
    if (stableStringify(actual) !== stableStringify(expected)) fail('memory-ssa-validate-use-def-index-mismatch');
  }
  if (memorySsa.defUseLinks != null) {
    assertWithinLimits(options, deadline);
    if (!Array.isArray(memorySsa.defUseLinks)) fail('memory-ssa-validate-invalid-def-use-index');
    const expected = new Map(contract.definitions.map((definition) => [definition.id, []]));
    for (const link of contract.reachingDefinitionLinks) {
      assertWithinLimits(options, deadline);
      expected.get(link.definitionId).push(link.useId);
    }
    const expectedArray = [...expected.entries()]
      .map(([definitionId, ids]) => {
        assertWithinLimits(options, deadline);
        return { definitionId, useIds: ids.sort() };
      })
      .sort((a, b) => compareText(a.definitionId, b.definitionId));
    const actual = memorySsa.defUseLinks
      .map((link) => {
        assertWithinLimits(options, deadline);
        if (!link || typeof link !== 'object' || Array.isArray(link) || typeof link.definitionId !== 'string' || !link.definitionId.trim() || !Array.isArray(link.useIds)) {
          fail('memory-ssa-validate-invalid-def-use-index');
        }
        const useIds = link.useIds.map((id) => {
          if (typeof id !== 'string' || !id.trim()) fail('memory-ssa-validate-invalid-def-use-index');
          return id;
        }).sort();
        return { definitionId:link.definitionId, useIds };
      })
      .sort((a, b) => compareText(a.definitionId, b.definitionId));
    assertWithinLimits(options, deadline);
    if (stableStringify(actual) !== stableStringify(expectedArray)) fail('memory-ssa-validate-def-use-index-mismatch');
  }

  if (memorySsa.accessMetadata != null) {
    assertWithinLimits(options, deadline);
    if (!Array.isArray(memorySsa.accessMetadata)) fail('memory-ssa-validate-invalid-access-metadata');
    const metadataIds = new Set();
    const metadataEntityIdsByKind = new Map();
    for (const item of memorySsa.accessMetadata) {
      assertWithinLimits(options, deadline);
      if (!item || typeof item !== 'object') fail('memory-ssa-validate-invalid-access-metadata');
      if (typeof item.memorySsaEntityId !== 'string' || !item.memorySsaEntityId.trim()) fail('memory-ssa-validate-access-metadata-id-required');
      if (typeof item.regionId !== 'string' || !item.regionId.trim()) fail('memory-ssa-validate-access-metadata-region-mismatch');
      const id = item.memorySsaEntityId;
      if (metadataIds.has(`${id}\u0000${item.regionId}`)) fail('memory-ssa-validate-duplicate-access-metadata');
      metadataIds.add(`${id}\u0000${item.regionId}`);
      if (!definitionIds.has(id) && !useIds.has(id)) fail('memory-ssa-validate-dangling-access-metadata');
      if (!regionIds.has(item.regionId)) fail('memory-ssa-validate-access-metadata-region-mismatch');
      // The downstream canonical forwarding path accepts only the closed
      // use|definition vocabulary; an unknown (or missing) kind must fail
      // closed here instead of surfacing as a downstream reject (#5419).
      if (item.entityKind !== 'use' && item.entityKind !== 'definition') {
        fail('memory-ssa-validate-access-metadata-kind-mismatch');
      }
      if (item.entityKind === 'use' && !useIds.has(id)) fail('memory-ssa-validate-access-metadata-kind-mismatch');
      if (item.entityKind === 'definition' && !definitionIds.has(id)) fail('memory-ssa-validate-access-metadata-kind-mismatch');
      const entity = item.entityKind === 'use' ? useById.get(id) : definitionById.get(id);
      if (!entity || entity.regionId !== item.regionId) fail('memory-ssa-validate-access-metadata-region-mismatch');

      // Keep the original strict-identity membership semantics while building
      // the coverage index during the validation pass. The previous validator
      // rescanned the entire metadata array with Array.some() for every use and
      // definition, turning large functions into an O(N²) validation hot path.
      let idsForKind = metadataEntityIdsByKind.get(item.entityKind);
      if (!idsForKind) {
        idsForKind = new Set();
        metadataEntityIdsByKind.set(item.entityKind, idsForKind);
      }
      idsForKind.add(item.memorySsaEntityId);
    }
    if (built) {
      const metadataUseIds = metadataEntityIdsByKind.get('use') ?? new Set();
      const metadataDefinitionIds = metadataEntityIdsByKind.get('definition') ?? new Set();
      for (const use of contract.uses) {
        assertWithinLimits(options, deadline);
        if (!metadataUseIds.has(use.id)) fail('memory-ssa-validate-use-access-metadata-missing');
      }
      for (const definition of contract.definitions) {
        assertWithinLimits(options, deadline);
        if (definition.kind === 'entry' || definition.kind === 'memory-phi') continue;
        if (!metadataDefinitionIds.has(definition.id)) fail('memory-ssa-validate-definition-access-metadata-missing');
      }
    }
  }

  if (memorySsa.blockStates != null) {
    assertWithinLimits(options, deadline);
    if (!Array.isArray(memorySsa.blockStates)) fail('memory-ssa-validate-invalid-block-state');
    for (const state of memorySsa.blockStates) {
      assertWithinLimits(options, deadline);
      if (!state || typeof state !== 'object' || Array.isArray(state)) fail('memory-ssa-validate-invalid-block-state');
    }
    const blockIds = new Set(options.cfg?.blocks?.map((block) => block.id) ?? memorySsa.blockStates.map((state) => state.blockId));
    const seenBlockIds = new Set();
    for (const state of memorySsa.blockStates) {
      assertWithinLimits(options, deadline);
      if (!blockIds.has(state.blockId)) fail('memory-ssa-validate-invalid-block-state');
      if (seenBlockIds.has(state.blockId)) fail('memory-ssa-validate-duplicate-block-state');
      seenBlockIds.add(state.blockId);
      for (const side of ['entry', 'exit']) {
        if (!Array.isArray(state[side])) fail('memory-ssa-validate-invalid-block-state');
        const seenRegions = new Set();
        for (const item of state[side]) {
          assertWithinLimits(options, deadline);
          if (!item || typeof item !== 'object' || Array.isArray(item)) fail('memory-ssa-validate-invalid-block-state');
          if (!regionIds.has(item.regionId)) fail('memory-ssa-validate-block-state-region-mismatch');
          if (!definitionIds.has(item.definitionId)) fail('memory-ssa-validate-block-state-definition-mismatch');
          if (definitionById.get(item.definitionId).regionId !== item.regionId) fail('memory-ssa-validate-block-state-region-mismatch');
          if (seenRegions.has(item.regionId)) fail('memory-ssa-validate-duplicate-block-state-region');
          seenRegions.add(item.regionId);
        }
        if (seenRegions.size !== regionIds.size) fail('memory-ssa-validate-incomplete-block-state');
      }
    }
    if (memorySsa.blockStates.length === 0 && (blockIds.size > 0 || contract.definitions.length > 0 || contract.uses.length > 0)) {
      fail('memory-ssa-validate-incomplete-block-state');
    }
  }

  assertWithinLimits(options, deadline);
  const validated = deepFreeze({
    ...memorySsa,
    contractVersion: contract.contractVersion,
    functionId: contract.functionId,
    regions: contract.regions,
    definitions: contract.definitions,
    uses: contract.uses,
    reachingDefinitionLinks: contract.reachingDefinitionLinks,
  });
  if (options.budget == null) {
    if (options.cfg == null) {
      validatedMemorySsa.add(validated);
    } else if (isCanonicalSemanticCfg(options.cfg)) {
      let byCfg = validatedMemorySsaByCfg.get(validated);
      if (!byCfg) { byCfg = new WeakSet(); validatedMemorySsaByCfg.set(validated, byCfg); }
      byCfg.add(options.cfg);
      if (isTrustedFrozen) {
        let srcByCfg = validatedMemorySsaByCfg.get(memorySsa);
        if (!srcByCfg) { srcByCfg = new WeakSet(); validatedMemorySsaByCfg.set(memorySsa, srcByCfg); }
        srcByCfg.add(options.cfg);
      }
    }
  }
  return validated;
}
