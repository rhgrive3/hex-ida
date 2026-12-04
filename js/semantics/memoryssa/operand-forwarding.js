import { stableDigest, stableStringify } from '../../core/identity/index.js';
import {
  canonicalMemorySsaProducerMatchesSemanticIr,
  isCanonicalMemorySsaProducerArtifact,
} from './build.js';
import {
  CANONICAL_ALIAS_ISSUERS,
  CANONICAL_ALIAS_ISSUER_VERSIONS,
  MEMORY_SSA_PROOF_VERSION,
  canonicalAliasProofDigest,
  canonicalIdentityDigest,
} from './proof-core.js';

/*
 * Exact identity forwarding for one narrow case that byte forwarding cannot
 * represent: a non-constant scalar value spilled to one fixed stack slot and
 * loaded back from that exact slot.
 *
 * This remains a canonical MemorySSA query.  It consumes only the branded,
 * immutable builder artifact plus the exact Semantic IR object bound into that
 * artifact.  It never walks projected v1 instructions and never treats the
 * legacy `reachingStore` compatibility pointer as proof.
 *
 * The query intentionally refuses memory-phi, partial overlap, unknown aliases,
 * volatile/atomic accesses, width/endian changes, and stale Semantic IR. A
 * cross-region `may` partition is accepted only when its current version is the
 * same exact stack store's conservative mirror. That proves it has no later
 * possible writer; the selected stack-region version still proves the load's
 * exact must-alias reaching store.
 */

const semanticIndexCache = new WeakMap();
const memorySsaIndexCache = new WeakMap();

function appendIndex(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function memorySsaIndexFor(memorySsa) {
  if (!isCanonicalMemorySsaProducerArtifact(memorySsa)) return null;
  let index = memorySsaIndexCache.get(memorySsa);
  if (index) return index;
  const usesById = new Map(), definitionsById = new Map(), metadataByEntityId = new Map();
  const coverageByUseId = Array.isArray(memorySsa.byteCoverage) ? new Map() : null;
  const regionById = new Map();
  for (const use of memorySsa.uses ?? []) appendIndex(usesById, String(use?.id ?? ''), use);
  for (const definition of memorySsa.definitions ?? []) appendIndex(definitionsById, String(definition?.id ?? ''), definition);
  for (const metadata of memorySsa.accessMetadata ?? []) appendIndex(metadataByEntityId, String(metadata?.memorySsaEntityId ?? ''), metadata);
  if (coverageByUseId) for (const coverage of memorySsa.byteCoverage) appendIndex(coverageByUseId, String(coverage?.useId ?? ''), coverage);
  for (const region of memorySsa.regions ?? []) {
    const id = String(region?.id ?? '');
    if (!regionById.has(id)) regionById.set(id, region);
  }
  index = { usesById, definitionsById, metadataByEntityId, coverageByUseId, regionById };
  memorySsaIndexCache.set(memorySsa, index);
  return index;
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function rangeKey(range) {
  if (!record(range) || range.domain == null || range.start == null || range.end == null) return null;
  try {
    const start = BigInt(range.start);
    const end = BigInt(range.end);
    if (end <= start) return null;
    return `${String(range.domain)}\u0000${start.toString()}\u0000${end.toString()}`;
  } catch {
    return null;
  }
}

function ordinaryMemory(memory) {
  const widthBits = Number(memory?.widthBits);
  return record(memory)
    && memory.addressSpace === 'memory'
    && Number.isSafeInteger(widthBits)
    && widthBits > 0
    && widthBits % 8 === 0
    && (memory.endian === 'little' || memory.endian === 'big')
    && memory.volatility === false
    && memory.atomic === false
    && (memory.ordering == null || memory.ordering === 'unknown');
}

function normalizedUnknownOrdering(value) {
  return value == null || value === 'unknown' ? 'unknown' : value;
}

function producerNormalizedBooleanMatches(original, canonical) {
  return original === canonical || (original === 'unknown' && canonical === false);
}

/*
 * The MemorySSA producer is allowed to close ordinary fixed-stack qualifiers
 * from decoder-level `unknown` to canonical `false`.  That normalization must
 * not be confused with a different access.  Everything that identifies the
 * individual Semantic IR access remains exact, including its address expression.
 */
function metadataMatchesSemanticAccess(nodeMemory, metadataMemory) {
  if (!record(nodeMemory) || !record(metadataMemory)) return false;
  return nodeMemory.addressSpace === metadataMemory.addressSpace
    && Number(nodeMemory.widthBits) === Number(metadataMemory.widthBits)
    && nodeMemory.endian === metadataMemory.endian
    && stableStringify(nodeMemory.addressExpr ?? nodeMemory.addressValueId ?? null)
      === stableStringify(metadataMemory.addressExpr ?? metadataMemory.addressValueId ?? null)
    && stableStringify(nodeMemory.alignment ?? null) === stableStringify(metadataMemory.alignment ?? null)
    && producerNormalizedBooleanMatches(nodeMemory.volatility, metadataMemory.volatility)
    && producerNormalizedBooleanMatches(nodeMemory.atomic, metadataMemory.atomic)
    && normalizedUnknownOrdering(nodeMemory.ordering) === normalizedUnknownOrdering(metadataMemory.ordering);
}

/*
 * Two accesses need not carry the same address-expression value id to denote the
 * same bytes: an -O0 spill and reload normally recompute/read the stack address.
 * Canonical region/range/coverage proofs establish address identity; here we
 * compare only the byte interpretation that must be preserved by forwarding.
 */
function sameOrdinaryMemoryView(left, right) {
  return ordinaryMemory(left)
    && ordinaryMemory(right)
    && left.addressSpace === right.addressSpace
    && Number(left.widthBits) === Number(right.widthBits)
    && left.endian === right.endian;
}

function semanticIrMatches(memorySsa, ir) {
  if (!record(ir)
      || String(ir.functionId ?? '') !== String(memorySsa.functionId ?? '')
      || typeof memorySsa.identity?.semanticIrDigest !== 'string'
      || !memorySsa.identity.semanticIrDigest
      || (!canonicalMemorySsaProducerMatchesSemanticIr(memorySsa, ir)
        && stableDigest(ir) !== memorySsa.identity.semanticIrDigest)) return false;
  const canonical = memorySsa.canonicalIrIdentity;
  return record(canonical)
    && String(canonical.functionId ?? '') === String(ir.functionId ?? '')
    && String(canonical.semanticIrId ?? '') === String(memorySsa.identity?.semanticIrId ?? '')
    && String(canonical.semanticIrContractVersion ?? '') === String(ir.contractVersion ?? '')
    && String(canonical.semanticIrDigest ?? '') === memorySsa.identity.semanticIrDigest;
}

function semanticIndexFor(memorySsa, ir) {
  if (!record(memorySsa) || !record(ir)) return null;
  let byIr = semanticIndexCache.get(memorySsa);
  if (!byIr) {
    byIr = new WeakMap();
    semanticIndexCache.set(memorySsa, byIr);
  }
  if (byIr.has(ir)) return byIr.get(ir);

  let index = null;
  if (semanticIrMatches(memorySsa, ir) && Array.isArray(ir.nodes) && Array.isArray(ir.values)) {
    const nodes = new Map(ir.nodes.map((node) => [String(node?.id ?? ''), node]));
    const values = new Map(ir.values.map((value) => [String(value?.id ?? ''), value]));
    if (!nodes.has('') && !values.has('')) {
      const useCounts = new Map();
      const explicitIncomingTargets = new Set();
      const callBlocks = new Set();
      for (const node of ir.nodes) {
        const blockId = String(node?.blockId ?? '');
        if (blockId && node?.kind === 'call') callBlocks.add(blockId);
        for (const input of node?.inputs ?? []) {
          const inputId = String(input ?? '');
          if (inputId) useCounts.set(inputId, (useCounts.get(inputId) ?? 0) + 1);
        }
        for (const successor of node?.targets ?? []) {
          const target = String(successor ?? '');
          if (target) explicitIncomingTargets.add(target);
        }
      }
      index = Object.freeze({ nodes, values, useCounts, explicitIncomingTargets, callBlocks });
    }
  }
  byIr.set(ir, index);
  return index;
}

function uniqueBy(items, keyOf) {
  const seen = new Set();
  for (const item of items) {
    const key = keyOf(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function metadataFor(index, id) {
  const rows = index.metadataByEntityId.get(String(id)) ?? [];
  return rows.length === 1 ? rows[0] : null;
}

function aliasProofMatches(memorySsa, proof, relation, use, regionId, depth = 0) {
  if (!record(proof) || depth > 8) return false;
  if (Array.isArray(proof.alternatives)) {
    const relations = proof.alternatives.map(alternative => String(alternative?.relation ?? ''));
    const combined = relations.length > 0 && relations.every(item => item === 'must') ? 'must'
      : relations.length > 0 && relations.every(item => item === 'no') ? 'no'
        : relations.length > 0 && relations.every(item => ['must', 'no', 'may'].includes(item)) ? 'may' : 'unknown';
    return combined === relation
      && proof.alternatives.every(alternative => record(alternative)
        && aliasProofMatches(memorySsa, alternative.proof, String(alternative.relation), use, regionId, depth + 1));
  }
  if (proof.kind !== 'canonical-memory-alias-proof'
      || String(proof.version ?? '') !== MEMORY_SSA_PROOF_VERSION
      || String(proof.relation ?? '') !== relation) return false;
  const issuer = proof.issuer;
  if (!record(issuer)
      || issuer.type !== 'canonical-alias-analyzer'
      || !CANONICAL_ALIAS_ISSUERS.has(String(issuer.id ?? ''))
      || issuer.version !== CANONICAL_ALIAS_ISSUER_VERSIONS[String(issuer.id)]) return false;
  const identity = proof.identity;
  const provenance = proof.provenance;
  const expectedRegions = new Set([String(use.regionId), String(regionId)]);
  const actualRegions = new Set([String(provenance?.leftRegionId ?? ''), String(provenance?.rightRegionId ?? '')]);
  const sources = provenance?.sourceEntityIds;
  if (!record(identity)
      || String(identity.functionId ?? '') !== String(memorySsa.functionId ?? '')
      || String(identity.digest ?? '') !== canonicalIdentityDigest(memorySsa.identity)
      || !record(provenance)
      || String(provenance.functionId ?? '') !== String(memorySsa.functionId ?? '')
      || !String(provenance.purpose ?? '').trim()
      || expectedRegions.size !== actualRegions.size
      || [...expectedRegions].some(id => !actualRegions.has(id))
      || !Array.isArray(sources)
      || !sources.map(String).includes(String(use.sourceEntityId))) return false;
  const evidence = proof.evidence;
  const provider = evidence?.provider;
  return record(evidence)
    && record(provider)
    && String(provider.analyzerId ?? '') === String(issuer.id)
    && String(provider.analyzerVersion ?? '') === String(issuer.version)
    && provider.completeness === 'complete'
    && provider.stopReason == null
    && (provider.relation == null || String(provider.relation) === relation)
    && String(proof.proofDigest ?? '') === canonicalAliasProofDigest(proof);
}

function coverageFor(memorySsa, index, use, exactStore, exactStoreMetadata) {
  if (!index.coverageByUseId) return null;
  const rows = index.coverageByUseId.get(String(use.id)) ?? [];
  if (rows.length !== 1) return null;
  const coverage = rows[0];
  if (!record(coverage)
      || coverage.coverageState !== 'complete'
      || String(coverage.nodeId ?? '') !== String(use.sourceEntityId ?? '')
      || String(coverage.regionId ?? '') !== String(use.regionId ?? '')) return null;

  const aliases = coverage.regionAliasStates;
  if (!Array.isArray(memorySsa.regions)
      || !Array.isArray(aliases)
      || aliases.length !== memorySsa.regions.length
      || !uniqueBy(aliases, (item) => String(item?.regionId ?? ''))) return null;
  const regionIds = index.regionById;
  if (regionIds.has('') || aliases.some((item) => !regionIds.has(String(item?.regionId ?? ''))
      || !['must', 'no', 'may'].includes(String(item?.aliasRelation ?? '')))) return null;
  const relevant = aliases.filter((item) => item.aliasRelation !== 'no');
  const selected = relevant.find(item => String(item.regionId) === String(use.regionId));
  if (selected?.aliasRelation !== 'must'
      || relevant.filter(item => item.aliasRelation === 'must').length !== 1
      || relevant.some(item => item.aliasRelation === 'may'
        && !aliasProofMatches(memorySsa, item.aliasProof, 'may', use, item.regionId))) return null;

  const states = coverage.regionStates;
  if (!Array.isArray(states) || states.length !== relevant.length
      || !uniqueBy(states, state => String(state?.regionId ?? ''))) return null;
  const aliasesByRegion = new Map(relevant.map(item => [String(item.regionId), item]));
  const noAliasRegions = new Set(aliases.filter(item => item.aliasRelation === 'no').map(item => String(item.regionId)));
  const isProvablyDisjointStoreMirror = (def) => {
    if (!def || def.kind !== 'may-alias-clobber' || def.aliasRelation !== 'may') return false;
    const meta = metadataFor(index, def.id);
    if (!meta || meta.entityKind !== 'definition' || meta.sourceKind !== 'store' || meta.role !== 'write' || meta.broad === true) return false;
    // The intervening store must have a canonical exact ('must') primary write
    // to a region proven 'no'-alias with the load's region.
    const primary = (memorySsa.definitions ?? []).find(candidate =>
      candidate.kind === 'memory-def'
      && candidate.aliasRelation === 'must'
      && String(candidate.sourceEntityId ?? '') === String(def.sourceEntityId ?? '')
      && noAliasRegions.has(String(candidate.regionId ?? '')));
    if (!primary) return false;
    const primaryMeta = metadataFor(index, primary.id);
    return Boolean(primaryMeta
      && primaryMeta.entityKind === 'definition'
      && primaryMeta.sourceKind === 'store'
      && primaryMeta.role === 'write'
      && primaryMeta.broad !== true
      && String(primaryMeta.accessIndex ?? '') === String(meta.accessIndex ?? ''));
  };
  for (const state of states) {
    const stateRegionId = String(state?.regionId ?? '');
    const alias = aliasesByRegion.get(stateRegionId);
    if (!alias || state.aliasRelation !== alias.aliasRelation || state.definitionId == null) return null;
    if (stateRegionId === String(use.regionId)) {
      if (String(state.definitionId) !== String(use.reachingDefinitionId ?? '')
          || state.aliasRelation !== 'must') return null;
      continue;
    }
    if (state.aliasRelation !== 'may') return null;
    let curDefId = String(state.definitionId);
    let mirroredDefinition = null;
    const seenDefIds = new Set();
    for (let hop = 0; hop < 16; hop++) {
      if (seenDefIds.has(curDefId)) break;
      seenDefIds.add(curDefId);
      const defs = index.definitionsById.get(curDefId) ?? [];
      if (defs.length !== 1) break;
      const cand = defs[0];
      if (String(cand.sourceEntityId ?? '') === String(exactStore.sourceEntityId ?? '')) {
        mirroredDefinition = cand;
        break;
      }
      if (String(cand.regionId ?? '') !== stateRegionId
          || !isProvablyDisjointStoreMirror(cand)
          || !Array.isArray(cand.previousDefinitionIds)
          || cand.previousDefinitionIds.length !== 1) break;
      curDefId = String(cand.previousDefinitionIds[0]);
    }
    const mirroredMetadata = mirroredDefinition == null ? null : metadataFor(index, mirroredDefinition.id);
    if (!mirroredDefinition
        || mirroredDefinition.kind !== 'may-alias-clobber'
        || mirroredDefinition.aliasRelation !== 'may'
        || String(mirroredDefinition.regionId ?? '') !== stateRegionId
        || String(mirroredDefinition.sourceEntityId ?? '') !== String(exactStore.sourceEntityId ?? '')
        || !mirroredMetadata
        || mirroredMetadata.entityKind !== 'definition'
        || mirroredMetadata.sourceKind !== 'store'
        || mirroredMetadata.role !== 'write'
        || mirroredMetadata.aliasRelation !== 'may'
        || String(mirroredMetadata.sourceEntityId ?? '') !== String(exactStore.sourceEntityId ?? '')
        || String(mirroredMetadata.accessIndex ?? '') !== String(exactStoreMetadata.accessIndex ?? '')
        || stableStringify(mirroredMetadata.memory) !== stableStringify(exactStoreMetadata.memory)
        || !record(mirroredDefinition.proof)
        || mirroredDefinition.proof.kind !== 'conservative-memory-clobber'
        || mirroredDefinition.proof.aliasRelation !== 'may'
        || !aliasProofMatches(memorySsa, mirroredDefinition.proof.providerProof, 'may',
          { ...use, sourceEntityId:exactStore.sourceEntityId }, stateRegionId)) return null;
  }
  return coverage;
}

function semanticValueUseCount(index, valueId) {
  const target = String(valueId ?? '');
  return target ? index?.useCounts?.get(target) ?? 0 : 0;
}

function semanticBlockMayBeJoin(index, blockId) {
  const target = String(blockId ?? '');
  if (!target || !index) return true;
  // Semantic IR intentionally does not encode every fallthrough edge in
  // node.targets. Therefore even one explicit incoming edge cannot prove a
  // single-predecessor block: the layout predecessor may also fall through.
  // Without a complete predecessor relation, exact operand identity must fail
  // closed. A block with no explicit incoming edge can have at most the one
  // omitted layout fallthrough predecessor and is not a join on this evidence.
  return index.explicitIncomingTargets.has(target);
}

function semanticPublicationHasCallRisk(ir, storeNode, loadNode, index) {
  if (!index) return true;
  const storeBlockId = String(storeNode?.blockId ?? '');
  const loadBlockId = String(loadNode?.blockId ?? '');
  if (!storeBlockId || !loadBlockId) return true;

  if (storeBlockId !== loadBlockId) {
    if (storeBlockId !== String(ir.entryBlockId ?? '')) return true;
    if (index.explicitIncomingTargets.has(storeBlockId)) return true;
    if (index.callBlocks.size > 0) {
      // Check if any call can intervene after storeNode in entry, before loadNode in loadBlock, or in any other block.
      for (const callBlockId of index.callBlocks) {
        if (callBlockId !== storeBlockId && callBlockId !== loadBlockId) return true;
      }
      if (index.callBlocks.has(storeBlockId)) {
        const entryBlock = Array.isArray(ir?.blocks) ? ir.blocks.find((item) => String(item?.id ?? '') === storeBlockId) : null;
        const nodeIds = Array.isArray(entryBlock?.nodeIds) ? entryBlock.nodeIds : null;
        if (!nodeIds) return true;
        const storePos = nodeIds.findIndex((id) => String(id) === String(storeNode.id));
        if (storePos < 0) return true;
        for (let i = storePos + 1; i < nodeIds.length; i++) {
          if (index.nodes.get(String(nodeIds[i]))?.kind === 'call') return true;
        }
      }
      if (index.callBlocks.has(loadBlockId)) {
        const loadBlock = Array.isArray(ir?.blocks) ? ir.blocks.find((item) => String(item?.id ?? '') === loadBlockId) : null;
        const nodeIds = Array.isArray(loadBlock?.nodeIds) ? loadBlock.nodeIds : null;
        if (!nodeIds) return true;
        const loadPos = nodeIds.findIndex((id) => String(id) === String(loadNode.id));
        if (loadPos < 0) return true;
        for (let i = 0; i < loadPos; i++) {
          if (index.nodes.get(String(nodeIds[i]))?.kind === 'call') return true;
        }
      }
    }
    return false;
  }

  if (!index.callBlocks.has(storeBlockId)) return false;
  // When the block publishes an explicit ordered nodeIds list, prove whether
  // any call intervenes between storeNode and loadNode; otherwise fail closed.
  const block = Array.isArray(ir?.blocks)
    ? ir.blocks.find((item) => String(item?.id ?? '') === storeBlockId)
    : null;
  if (!Array.isArray(block?.nodeIds)) return true;
  const storeIdx = block.nodeIds.findIndex((id) => String(id) === String(storeNode.id));
  const loadIdx = block.nodeIds.findIndex((id) => String(id) === String(loadNode.id));
  if (storeIdx < 0 || loadIdx <= storeIdx) return true;
  for (let i = storeIdx + 1; i < loadIdx; i++) {
    const mid = index.nodes.get(String(block.nodeIds[i]));
    if (!mid || mid.kind === 'call') return true;
  }
  return false;
}

export function forwardExactStackOperandIdentity(memorySsa, useOrId, ir) {
  if (!isCanonicalMemorySsaProducerArtifact(memorySsa)
      || !Array.isArray(memorySsa.uses)
      || !Array.isArray(memorySsa.definitions)
      || !Array.isArray(memorySsa.accessMetadata)) return null;
  const semanticIndex = semanticIndexFor(memorySsa, ir);
  const artifactIndex = memorySsaIndexFor(memorySsa);
  if (!semanticIndex || !artifactIndex) return null;

  const useId = typeof useOrId === 'object' ? useOrId?.id : useOrId;
  const uses = artifactIndex.usesById.get(String(useId ?? '')) ?? [];
  if (uses.length !== 1) return null;
  const use = uses[0];
  if (use.aliasRelation !== 'must' || use.sourceEntityId == null || use.regionId == null) return null;

  const definitions = artifactIndex.definitionsById.get(String(use.reachingDefinitionId ?? '')) ?? [];
  if (definitions.length !== 1) return null;
  const definition = definitions[0];
  if (definition.kind !== 'memory-def'
      || definition.aliasRelation !== 'must'
      || String(definition.regionId ?? '') !== String(use.regionId)) return null;

  const region = artifactIndex.regionById.get(String(use.regionId)) ?? null;
  if (!region || region.kind !== 'stack-fixed') return null;

  const loadMetadata = metadataFor(artifactIndex, use.id);
  const storeMetadata = metadataFor(artifactIndex, definition.id);
  if (!loadMetadata || !storeMetadata
      || loadMetadata.entityKind !== 'use'
      || loadMetadata.sourceKind !== 'load'
      || loadMetadata.role !== 'read'
      || loadMetadata.broad === true
      || loadMetadata.aliasRelation !== 'must'
      || String(loadMetadata.sourceEntityId ?? '') !== String(use.sourceEntityId)
      || String(loadMetadata.nodeId ?? '') !== String(use.sourceEntityId)
      || String(loadMetadata.regionId ?? '') !== String(use.regionId)
      || storeMetadata.entityKind !== 'definition'
      || storeMetadata.sourceKind !== 'store'
      || storeMetadata.role !== 'write'
      || storeMetadata.broad === true
      || storeMetadata.aliasRelation !== 'must'
      || String(storeMetadata.sourceEntityId ?? '') !== String(definition.sourceEntityId ?? '')
      || String(storeMetadata.nodeId ?? '') !== String(definition.sourceEntityId ?? '')
      || String(storeMetadata.regionId ?? '') !== String(definition.regionId ?? '')
      || !sameOrdinaryMemoryView(loadMetadata.memory, storeMetadata.memory)) return null;

  const loadRange = rangeKey(loadMetadata.byteRange);
  const storeRange = rangeKey(storeMetadata.byteRange);
  if (!loadRange || loadRange !== storeRange) return null;
  const coverage = coverageFor(memorySsa, artifactIndex, use, definition, storeMetadata);
  if (!coverage || rangeKey(coverage.loadRange) !== loadRange) return null;

  const loadNode = semanticIndex.nodes.get(String(use.sourceEntityId));
  const storeNode = semanticIndex.nodes.get(String(definition.sourceEntityId));
  if (!loadNode || loadNode.kind !== 'load' || loadNode.completeness !== 'complete'
      || !storeNode || storeNode.kind !== 'store' || storeNode.completeness !== 'complete'
      || !Array.isArray(loadNode.inputs) || loadNode.inputs.length !== 1
      || !Array.isArray(loadNode.outputs) || loadNode.outputs.length !== 1
      || !Array.isArray(storeNode.inputs) || storeNode.inputs.length !== 2
      || !metadataMatchesSemanticAccess(loadNode.memory, loadMetadata.memory)
      || !metadataMatchesSemanticAccess(storeNode.memory, storeMetadata.memory)) return null;

  const loadAddressValueId = String(loadNode.memory?.addressExpr?.valueId ?? loadNode.memory?.addressValueId ?? '');
  const storeAddressValueId = String(storeNode.memory?.addressExpr?.valueId ?? storeNode.memory?.addressValueId ?? '');
  if (!loadAddressValueId || !storeAddressValueId
      || String(loadNode.inputs[0] ?? '') !== loadAddressValueId
      || String(storeNode.inputs[0] ?? '') !== storeAddressValueId) return null;

  const storedValueId = String(storeNode.inputs[1] ?? '');
  const outputValueId = String(loadNode.outputs[0] ?? '');
  const storedValue = semanticIndex.values.get(storedValueId);
  const outputValue = semanticIndex.values.get(outputValueId);
  const widthBits = Number(loadMetadata.memory.widthBits);
  if (!storedValueId || !outputValueId || !storedValue || !outputValue
      || storedValue.machineType?.kind !== 'bitvector'
      || outputValue.machineType?.kind !== 'bitvector'
      || Number(storedValue.machineType?.widthBits) !== widthBits
      || Number(outputValue.machineType?.widthBits) !== widthBits) return null;

  // Do not rewrite a dead compatibility LOAD merely because its value can be
  // proven. Public v1 callers still inspect structural reachingStore metadata,
  // while forwarding a value with no semantic consumer cannot improve truth.
  if (semanticValueUseCount(semanticIndex, outputValueId) === 0) return null;

  // A spill emitted directly in a CFG join can carry a scalar-SSA PHI chosen by
  // the compatibility projector. Replacing the later LOAD with that raw value
  // too early exposes the synthetic local_phi instead of allowing the existing
  // committed-field projection to recover the source-level lvalue. Stay
  // conservative at joins; the canonical MemorySSA/reachingStore remains intact.
  if (semanticBlockMayBeJoin(semanticIndex, storeNode.blockId)) return null;

  // Calls are publication boundaries. Without canonical in-block execution
  // order, any same-block call makes the interval unprovable; cross-block
  // forwarding is restricted above to exact canonical entry spills.
  if (semanticPublicationHasCallRisk(ir, storeNode, loadNode, semanticIndex)) return null;

  return Object.freeze({
    status: 'exact',
    exact: true,
    proofKind: 'canonical-memoryssa-direct-stack-operand-identity',
    completeness: 'complete',
    artifactDigest: memorySsa.canonicalDigest,
    useId: String(use.id),
    definitionId: String(definition.id),
    loadSourceEntityId: String(use.sourceEntityId),
    storedSourceEntityId: String(definition.sourceEntityId),
    storedValueId,
    outputValueId,
    regionId: String(use.regionId),
    widthBits,
    endian: loadMetadata.memory.endian,
    range: loadMetadata.byteRange,
    semanticIrDigest: memorySsa.identity.semanticIrDigest,
  });
}
