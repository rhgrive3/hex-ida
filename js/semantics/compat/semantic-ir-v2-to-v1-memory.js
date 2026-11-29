import {
  V1_OP, V1_VK, V1_MK, safeBigInt, bytesForBits, firstAddress,
  sourceInstructionIds, unique, asArray, makeArg, addUse, legacyPublicStateIdentity,
} from './semantic-ir-v2-to-v1-core.js';
import {
  CANONICAL_MEMORY_FORWARDING_CONSUMER,
  CANONICAL_MEMORY_FORWARDING_PURPOSE,
  canonicalMemoryForwardingContext,
  forwardMemoryValue,
} from '../memoryssa/queries.js';
import { isCanonicalMemorySsaProducerArtifact } from '../memoryssa/build.js';
import { forwardExactStackOperandIdentity } from '../memoryssa/operand-forwarding.js';
import { stableDigest } from '../../core/identity/index.js';
import { propagateScalarConstants } from './semantic-ir-v2-to-v1-finalize.js';
import { canonicalGlobalAddress } from '../../architecture/compat/ir-core-arm64-aapcs64-v1.js';

// Projection-issued access capabilities: normalized qualifier evidence is not
// a reaching-store / MustAlias proof. It only describes this original access.
const projectedAccesses = new WeakMap();
const projectedAccessContexts = new WeakMap();
const projectedNormalMemoryFragments = new WeakMap();
function attachAccessCapabilities(projected, artifact, canonicalIr, instructionBySemanticId) {
  if (!isCanonicalMemorySsaProducerArtifact(artifact) || !canonicalIr
      || artifact.functionId !== canonicalIr.functionId || projected.functionId !== canonicalIr.functionId) return;
  const identity = artifact.identity;
  const context = Object.freeze({ binaryId:identity?.binaryId, functionId:artifact.functionId,
    snapshotId:artifact.snapshotId, architecture:identity?.architectureId,
    semanticsVersion:identity?.architectureSemanticVersion ?? identity?.analyzerVersion });
  if (Object.values(context).some(value => typeof value !== 'string' || !value)) return;
  const nodes = new Map(canonicalIr.nodes.map(node => [node.id, node]));
  const groups = new Map();
  for (const metadata of artifact.accessMetadata ?? []) {
    if (!['load','store'].includes(metadata.sourceKind)) continue;
    const id = metadata.sourceEntityId;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(metadata);
  }
  for (const [id, records] of groups) {
    const node = nodes.get(id), inst = instructionBySemanticId.get(id);
    const memory = node?.memory;
    if (!memory || !inst || inst.extra?.memoryAccess !== memory
        || inst.op !== (node.kind === 'load' ? V1_OP.LOAD : V1_OP.STORE)) continue;
    // The original immutable Semantic IR and the privately branded builder
    // artifact must agree on every field other than the normalized qualifiers.
    // Never infer ordinary storage from region names, addresses or mnemonics.
    const normalized = { ...memory, volatility:false, atomic:false };
    const digest = stableDigest(normalized);
    if (!records.every(record => record.sourceKind === node.kind && record.memory
        && record.memory.volatility === false && record.memory.atomic === false
        && record.memory.ordering === 'unknown' && stableDigest(record.memory) === digest
        && record.accessProof?.sourceEntityId === id && record.accessProof.volatility === false
        && record.accessProof.atomic === false && record.accessProof.ordering === 'unknown')) continue;
    if (![false, 'unknown'].includes(memory.volatility) || ![false, 'unknown'].includes(memory.atomic)
        || memory.ordering !== 'unknown') continue;
    const published = Object.freeze({ schemaVersion:'hex-projected-memory-access/v1',
      context, sourceEntityId:id, artifactDigest:artifact.canonicalDigest,
      memory:records[0].memory, possibleFaults:memory.faults,
      scope:'normal-completion-only' });
    projectedAccesses.set(inst, { projected, artifact, canonicalIr, node, original:memory,
      op:inst.op, published });
  }
  // A bundle fault is also copied to its address/value projections. Preserve
  // the existing, explicitly conditional analysis route without making those
  // fragments pure or allowing any caller-authored fragment to borrow a load.
  const byInstruction = new Map();
  for (const inst of instructionBySemanticId.values()) {
    const access = projectedAccesses.get(inst);
    const machine = access?.node?.attributes?.machineEffects;
    if (access && typeof machine?.instructionId === 'string') {
      byInstruction.set(machine.instructionId, { access:inst, machine });
    }
  }
  for (const [id, inst] of instructionBySemanticId) {
    const node = nodes.get(id), machine = node?.attributes?.machineEffects;
    const owner = byInstruction.get(machine?.instructionId);
    if (!owner || ![V1_OP.CONST,V1_OP.MOV,V1_OP.BIN,V1_OP.UN,V1_OP.LOAD,V1_OP.STORE].includes(inst.op)
        || machine.bundleCompleteness !== 'exact' || inst.extra?.attributes !== node.attributes
        || machine.architectureId !== owner.machine.architectureId || machine.mode !== owner.machine.mode
        || stableDigest(machine?.possibleFaults ?? []) !== stableDigest(owner.machine?.possibleFaults ?? [])) continue;
    projectedNormalMemoryFragments.set(inst, { projected, node, op:inst.op, owner:owner.access });
  }
  projectedAccessContexts.set(projected, { context, canonicalIr, artifact });
}
/** Return canonical identity, not a caller-supplied same-shaped attestation. */
export function projectedMemoryAccessContext(projected) {
  const record = projectedAccessContexts.get(projected);
  return record && projected.functionId === record.context.functionId ? record.context : null;
}
export function projectedMemoryAccessForInstruction(inst, projected, identity) {
  const record = projectedAccesses.get(inst);
  if (!record || record.projected !== projected || projected.functionId !== record.published.context.functionId
      || inst.op !== record.op || inst.semanticNodeId !== record.node.id
      || inst.extra?.semanticNodeId !== record.node.id || inst.extra?.memoryAccess !== record.original
      || inst.extra?.completeness !== 'complete' || !isCanonicalMemorySsaProducerArtifact(record.artifact)) return null;
  const context = record.published.context;
  if (!identity || !Object.keys(context).every(key => identity[key] === context[key])) return null;
  return record.published;
}

/** Conditional normal-completion analysis only; never transformation authority. */
export function projectedNormalMemoryFragmentForInstruction(inst, projected, identity) {
  const record = projectedNormalMemoryFragments.get(inst);
  if (!record || record.projected !== projected || inst.op !== record.op
      || inst.semanticNodeId !== record.node.id || inst.extra?.semanticNodeId !== record.node.id
      || inst.extra?.attributes !== record.node.attributes || inst.extra?.completeness !== 'complete') return null;
  return projectedMemoryAccessForInstruction(record.owner, projected, identity);
}

const MEMORY_CLOBBER_KINDS = new Set(['may-alias-clobber', 'unknown-clobber', 'call-clobber', 'intrinsic-clobber']);

function mergeForwardingFacts(previous, next) {
  if (!previous) return next;
  if (previous.status !== 'exact') return previous;
  if (next.status !== 'exact') return next;
  if (previous.value === next.value
      && JSON.stringify(previous.bytes ?? []) === JSON.stringify(next.bytes ?? [])
      && previous.identity?.digest === next.identity?.digest) return previous;
  return Object.freeze({
    status: 'unknown',
    exact: false,
    reason: 'memory-forwarding-conflicting-use-facts',
    completeness: 'partial',
  });
}

function preciseProjectedAddress(address) {
  return address?.precise === true && address.index == null ? address : null;
}

function legacyLocation(region, valuesById, projectedAddress = null) {
  const size = region.widthBits == null ? null : bytesForBits(region.widthBits);
  const address = preciseProjectedAddress(projectedAddress);
  if (region.kind === 'stack-fixed') {
    const regionOffset = safeBigInt(region.offset) ?? 0n;
    const disp = safeBigInt(address?.disp) ?? regionOffset;
    return { key: `stack:${regionOffset.toString()}`, kind: V1_MK.STACK, disp, size, regionId: region.id, origin: region.origin ?? null };
  }
  if (region.kind === 'global-absolute') {
    const absolute = safeBigInt(region.address);
    if (absolute != null) return { key: `global:${absolute.toString(16)}`, kind: V1_MK.GLOBAL, address: absolute, size, regionId: region.id, origin: region.origin ?? null };
  }
  if (region.kind === 'rooted-offset') {
    const regionOffset = safeBigInt(region.offset) ?? 0n;
    const disp = safeBigInt(address?.disp) ?? regionOffset;
    const base = address?.base ?? valuesById.get(region.rootEntityId) ?? null;
    return {
      key: `field:${region.rootEntityId}+${regionOffset.toString()}`,
      kind: V1_MK.FIELD,
      base,
      baseEntityId: region.rootEntityId,
      disp,
      size,
      regionId: region.id,
      origin: region.origin ?? address?.origin ?? null,
      addressMetadataSource: address ? 'semantic-ir-address-projection' : 'memory-region',
    };
  }
  return { key: `unknown:${region.id}`, kind: V1_MK.UNKNOWN, size, regionId: region.id, uncertaintyIdentity: region.uncertaintyIdentity ?? region.rootIdentity ?? region.addressSpace ?? region.id, origin: region.origin ?? null };
}

function fallbackLocation(inst) {
  if (!inst?.addr) return { key: 'unknown', kind: V1_MK.UNKNOWN, size: inst?.extra?.size ?? null };
  const base = inst.addr.base;
  if (base?.const != null && inst.addr.index == null) {
    const address = canonicalGlobalAddress(base.const, inst.addr.disp ?? 0n);
    return { key: `global:${address.toString(16)}`, kind: V1_MK.GLOBAL, address, size: inst.addr.size ?? null };
  }
  return { key: `unknown:${inst.semanticNodeId ?? inst.id ?? 'memory'}`, kind: V1_MK.UNKNOWN, size: inst.addr.size ?? null };
}

function representativeProjectedAddresses(memorySsa, instructionBySemanticId) {
  // The legacy projection prefers the first precise definition address for a
  // region, then the first precise use only when no definition supplied one.
  // Compute that same choice in two artifact-wide passes instead of rescanning
  // definitions and uses once per region.
  const byRegion = new Map();
  for (const definition of memorySsa.definitions) {
    if (byRegion.has(definition.regionId) || definition.sourceEntityId == null) continue;
    const address = instructionBySemanticId.get(definition.sourceEntityId)?.addr ?? null;
    if (preciseProjectedAddress(address)) byRegion.set(definition.regionId, address);
  }
  for (const use of memorySsa.uses) {
    if (byRegion.has(use.regionId)) continue;
    const address = instructionBySemanticId.get(use.sourceEntityId)?.addr ?? null;
    if (preciseProjectedAddress(address)) byRegion.set(use.regionId, address);
  }
  return byRegion;
}

function accessLocation(regionId, source, regionById, locationByRegion, valuesById) {
  const canonical = locationByRegion.get(regionId) ?? null;
  const region = regionById.get(regionId) ?? null;
  if (!region || !source) return canonical;
  const address = preciseProjectedAddress(source.addr);
  return address ? legacyLocation(region, valuesById, address) : canonical;
}

function canonicalRangeKey(range) {
  if (!range || typeof range !== 'object') return null;
  if (range.domain == null || range.start == null || range.end == null) return null;
  try {
    const start = BigInt(range.start);
    const end = BigInt(range.end);
    if (end <= start) return null;
    return `${String(range.domain)}\u0000${start.toString()}\u0000${end.toString()}`;
  } catch {
    return null;
  }
}

/*
 * `reachingStore` is an old public compatibility pointer, not a value-proof
 * surface.  Preserve it only when the exact canonical producer object issued
 * a one-store, same-range MemorySSA link.  This keeps reopened legacy owner
 * contracts (for example #359) intact without recreating the removed private
 * stack-flow engine or allowing a serialized clone to mint a pointer.
 */
function canonicalCompatibilityStore(memorySsa, use, memoryNodeById, definitionByCanonicalId, metadataById) {
  if (!isCanonicalMemorySsaProducerArtifact(memorySsa)
      || use?.aliasRelation !== 'must') return null;
  const memoryNode = memoryNodeById.get(String(use.reachingDefinitionId)) ?? null;
  const definition = definitionByCanonicalId.get(String(use.reachingDefinitionId)) ?? null;
  const loadMetadata = metadataById.get(String(use.id)) ?? null;
  const storeMetadata = metadataById.get(String(use.reachingDefinitionId)) ?? null;
  if (!memoryNode || memoryNode.kind !== 'store' || !definition
      || definition.kind !== 'memory-def' || definition.aliasRelation !== 'must'
      || !loadMetadata || !storeMetadata
      || loadMetadata.entityKind !== 'use' || loadMetadata.sourceKind !== 'load'
      || loadMetadata.role !== 'read' || loadMetadata.broad === true
      || storeMetadata.entityKind !== 'definition' || storeMetadata.sourceKind !== 'store'
      || storeMetadata.role !== 'write' || storeMetadata.broad === true
      || loadMetadata.aliasRelation !== 'must' || storeMetadata.aliasRelation !== 'must') return null;
  const loadRange = canonicalRangeKey(loadMetadata.byteRange);
  const storeRange = canonicalRangeKey(storeMetadata.byteRange);
  if (!loadRange || loadRange !== storeRange) return null;
  const loadWidth = Number(loadMetadata.memory?.widthBits);
  const storeWidth = Number(storeMetadata.memory?.widthBits);
  if (!Number.isSafeInteger(loadWidth) || loadWidth <= 0 || loadWidth !== storeWidth
      || loadMetadata.memory?.endian !== storeMetadata.memory?.endian) return null;
  return memoryNode.inst?.op === V1_OP.STORE ? memoryNode.inst : null;
}

function hasProjectedConsumerBeyondLoad(source) {
  if (!source?.dst) return false;
  const pending = [source.dst];
  const seen = new Set();
  while (pending.length) {
    const value = pending.pop();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    for (const use of value.uses ?? []) {
      if (!use || use === source) continue;
      if (use.block !== source.block || use.row !== source.row) return true;
      if (use.op !== V1_OP.MOV || !use.dst || (use.args?.length ?? 0) !== 1) return true;
      pending.push(use.dst);
    }
  }
  return false;
}

function valueDependsOnProjectedPhi(root) {
  if (!root) return false;
  const visited = new Set();
  const stack = [root];
  while (stack.length) {
    const value = stack.pop();
    if (!value || visited.has(value)) continue;
    if (value.kind === V1_VK.PHI || value.def?.op === V1_OP.PHI) return true;
    visited.add(value);
    const args = value.def?.args;
    if (args) {
      for (let i = 0; i < args.length; i++) {
        const next = args[i]?.value;
        if (next && !visited.has(next)) stack.push(next);
      }
    }
  }
  return false;
}

function storedValueComesFromCfgJoin(projected, operandProof, instructionBySemanticId) {
  if (!operandProof?.storedSourceEntityId) return true;
  const store = instructionBySemanticId.get(String(operandProof.storedSourceEntityId)) ?? null;
  if (!store || !Number.isSafeInteger(store.block)) return true;
  const predecessors = projected.blocks?.[store.block]?.pred;
  // graphFacts() populates pred from the validated canonical CFG whenever one
  // is supplied by the semantic pipeline. A missing/malformed predecessor set
  // cannot authorize symbolic identity publication, so fail closed here.
  return !Array.isArray(predecessors) || predecessors.length > 1;
}

function replaceLoadWithForwardedValue(source, forwardedValue, proof) {
  for (const arg of source.args ?? []) {
    const prior = arg?.value;
    if (prior && Array.isArray(prior.uses)) prior.uses = prior.uses.filter((use) => use !== source);
  }
  source.op = V1_OP.MOV;
  source.sub = 'memory-forward';
  source.args = [makeArg(forwardedValue)];
  addUse(forwardedValue, source);
  source.memoryOperandForwarding = proof;
  source.extra = {
    ...source.extra,
    memoryOperandForwarding: proof,
    originalMemoryOp: V1_OP.LOAD,
  };
}

function batchForwardingScope(options) {
  const scope = {};
  if (options == null || typeof options !== "object") return scope;
  if (options.deadline != null) scope.deadline = options.deadline;
  else if (options.deadlineAt != null) scope.deadline = options.deadlineAt;
  else if (options.budget != null && typeof options.budget === "object" && options.budget.deadline != null) scope.deadline = options.budget.deadline;
  else if (options.budget != null && typeof options.budget === "object" && options.budget.deadlineAt != null) scope.deadline = options.budget.deadlineAt;
  if (options.signal != null && typeof options.signal === "object") scope.signal = options.signal;
  return scope;
}

export function attachMemorySsa(projected, memorySsa, valuesById, instructionBySemanticId, blockIndexById, canonicalIr = null, constantObserver = null, forwardingScopeOptions = null) {
  const batchForwarding = batchForwardingScope(forwardingScopeOptions);
  const operandTransitions = [];
  propagateScalarConstants(projected, constantObserver);
  const regionById = new Map(memorySsa.regions.map((region) => [region.id, region]));
  const representativeAddressByRegion = representativeProjectedAddresses(memorySsa, instructionBySemanticId);
  const locationByRegion = new Map();
  for (const region of memorySsa.regions) {
    const loc = legacyLocation(region, valuesById, representativeAddressByRegion.get(region.id) ?? null);
    locationByRegion.set(region.id, loc);
    projected.locations.set(loc.key, loc);
  }

  const memoryNodeById = new Map();
  for (const definition of memorySsa.definitions) {
    const loc = locationByRegion.get(definition.regionId);
    const inst = definition.sourceEntityId == null ? null : instructionBySemanticId.get(definition.sourceEntityId) ?? null;
    let kind = 'clobber';
    if (definition.kind === 'entry') kind = 'entry';
    else if (definition.kind === 'memory-def') kind = 'store';
    else if (definition.kind === 'memory-phi') kind = 'phi';
    const memoryNode = {
      kind,
      key: loc?.key ?? `unknown:${definition.regionId}`,
      definitionId: definition.id,
      regionId: definition.regionId,
      block: definition.blockId == null ? null : blockIndexById.get(definition.blockId) ?? null,
      inst,
      prev: null,
      incoming: [],
      reason: MEMORY_CLOBBER_KINDS.has(definition.kind) ? definition.kind : null,
      unknownAlias: definition.kind === 'unknown-clobber' || definition.aliasRelation === 'unknown' || definition.kind === 'may-alias-clobber',
      aliasRelation: definition.aliasRelation,
      effectSummary: definition.effectSummary ?? null,
      proof: definition.proof ?? null,
      origin: definition.origin,
    };
    memoryNodeById.set(definition.id, memoryNode);
  }

  const metadataById = new Map(
    (memorySsa.accessMetadata ?? []).map((metadata) => [String(metadata.memorySsaEntityId), metadata]),
  );

  const definitionById = new Map(memorySsa.definitions.map((definition) => [definition.id, definition]));
  // Compatibility reaching-store checks use string identity by contract. Keep
  // the old first-match semantics while indexing that identity once per artifact.
  const definitionByCanonicalId = new Map();
  for (const definition of memorySsa.definitions) {
    const key = String(definition.id);
    if (!definitionByCanonicalId.has(key)) definitionByCanonicalId.set(key, definition);
  }
  for (const definition of memorySsa.definitions) {
    const memoryNode = memoryNodeById.get(definition.id);
    if (definition.previousDefinitionIds.length) {
      const previous = definition.previousDefinitionIds.map((id) => memoryNodeById.get(id)).filter(Boolean);
      memoryNode.previous = previous;
      memoryNode.prev = previous.length === 1 ? previous[0] : null;
    }
    if (definition.kind === 'memory-phi') {
      memoryNode.incoming = definition.incoming.map((item) => ({
        from: blockIndexById.get(item.predecessorBlockId) ?? null,
        semanticPredecessorBlockId: item.predecessorBlockId,
        node: memoryNodeById.get(item.definitionId) ?? null,
      }));
      const block = projected.blocks[memoryNode.block];
      if (block) block.memPhis.push(memoryNode);
    }
    const source = definition.sourceEntityId == null ? null : instructionBySemanticId.get(definition.sourceEntityId);
    if (!source) continue;
    if (definition.kind === 'memory-def' && source.op === V1_OP.STORE) {
      const loc = accessLocation(definition.regionId, source, regionById, locationByRegion, valuesById);
      if (loc) source.loc = loc;
      if (!source.memDefs) source.memDefs = [];
      source.memDefs.push(memoryNode);
      if (!source.memDef) source.memDef = memoryNode;
    } else if (MEMORY_CLOBBER_KINDS.has(definition.kind)) {
      if (!source.memKills) source.memKills = [];
      const loc = locationByRegion.get(definition.regionId);
      if (loc && !source.memKills.includes(loc)) source.memKills.push(loc);
      source.memoryBarrier = true;
    }
  }

  for (const use of memorySsa.uses) {
    const source = instructionBySemanticId.get(use.sourceEntityId);
    if (!source) continue;
    const loc = accessLocation(use.regionId, source, regionById, locationByRegion, valuesById);
    if (loc && (source.op === V1_OP.LOAD || source.op === V1_OP.STORE)) source.loc = loc;
    const reaching = memoryNodeById.get(use.reachingDefinitionId) ?? null;
    source.memUse = reaching;
    source.memoryAliasRelation = use.aliasRelation;
    if (source.op === V1_OP.LOAD && reaching?.kind === 'clobber') {
      source.unknownAliasBarrier = reaching.inst ?? null;
    }
  }

  // Exact value recovery is a canonical MemorySSA query.  Only artifacts that
  // carry the builder's proof indexes enter this path.  No projection path
  // retains a structural reaching-store pointer as a substitute for the
  // canonical byte proof.
  const forwardingEligible = Array.isArray(memorySsa.accessMetadata)
    || Array.isArray(memorySsa.byteCoverage)
    || memorySsa.buildVersion != null;
  if (forwardingEligible) {
    const queriedLoads = new Set();
    const loadUseCounts = new Map();
    const deferredStackOperandRewrites = new Map();
    for (const use of memorySsa.uses) {
      const source = instructionBySemanticId.get(use.sourceEntityId);
      if (source?.op === V1_OP.LOAD) {
        loadUseCounts.set(source, (loadUseCounts.get(source) ?? 0) + 1);
      }
    }
    for (const use of memorySsa.uses) {
      const source = instructionBySemanticId.get(use.sourceEntityId);
      if (!source || source.op !== V1_OP.LOAD) continue;
      queriedLoads.add(source);
      const fact = forwardMemoryValue(memorySsa, use, {
        functionId: projected.functionId,
        ...(memorySsa.buildVersion == null ? {} : { memorySsaBuildVersion: memorySsa.buildVersion }),
        consumerId: CANONICAL_MEMORY_FORWARDING_CONSUMER,
        purpose: CANONICAL_MEMORY_FORWARDING_PURPOSE,
        ...(canonicalIr == null ? {} : { ir: canonicalIr }),
        ...batchForwarding,
      });
      const useMetadata = metadataById.get(String(use.id)) ?? null;
      const currentContext = canonicalMemoryForwardingContext(fact, {
        artifact: memorySsa,
        artifactDigest: memorySsa.canonicalDigest ?? null,
        snapshotId: memorySsa.snapshotId ?? null,
        useId: use.id,
        sourceEntityId: use.sourceEntityId,
        nodeId: useMetadata?.nodeId ?? use.sourceEntityId,
        entityId: useMetadata?.memorySsaEntityId ?? use.id,
        regionId: use.regionId,
        range: useMetadata?.byteRange ?? null,
        consumerId: CANONICAL_MEMORY_FORWARDING_CONSUMER,
        purpose: CANONICAL_MEMORY_FORWARDING_PURPOSE,
      });
      const previousFact = source.memoryForwarding;
      const mergedFact = mergeForwardingFacts(previousFact, fact);
      const mergedContext = (mergedFact === previousFact && source.memoryForwardingContext)
        ? source.memoryForwardingContext
        : currentContext;
      source.memoryForwarding = mergedFact;
      source.memoryForwardingContext = mergedContext;
      source.extra = {
        ...source.extra,
        memoryForwarding: mergedFact,
        memoryForwardingContext: mergedContext,
      };

      let forwardedStackOperand = false;
      if (mergedFact.status !== 'exact' && canonicalIr != null && source.loc?.kind === V1_MK.STACK) {
        const operandProof = forwardExactStackOperandIdentity(memorySsa, use, canonicalIr);
        const forwardedValue = operandProof?.exact === true
          ? valuesById.get(String(operandProof.storedValueId ?? '')) ?? null
          : null;
        const preservesCompatibilityLoad = valueDependsOnProjectedPhi(forwardedValue)
          || storedValueComesFromCfgJoin(projected, operandProof, instructionBySemanticId)
          || !hasProjectedConsumerBeyondLoad(source);
        if (loadUseCounts.get(source) === 1
            && forwardedValue && !preservesCompatibilityLoad
            && String(source.dst?.semanticValueId ?? source.dst?.sourceSemanticValueId ?? '') !== '') {
          // Do not mutate the projected LOAD while MemorySSA uses are still
          // being folded. Multiple region rows can share one sourceEntityId;
          // changing the opcode here would make later rows disappear from the
          // merged fact. A multi-use LOAD stays explicit because one legacy
          // instruction cannot publish distinct per-region operand proofs.
          deferredStackOperandRewrites.set(source, { forwardedValue, operandProof });
          forwardedStackOperand = true;
        }
      }

      const compatibilityStore = source.op === V1_OP.LOAD
        ? canonicalCompatibilityStore(memorySsa, use, memoryNodeById, definitionByCanonicalId, metadataById)
        : null;
      if (compatibilityStore) source.reachingStore = compatibilityStore;
      if (mergedFact.status !== 'exact' && !forwardedStackOperand) {
        delete source.compatStackCallPreservation;
        // A non-exact value must stay unknown, but a same-range canonical
        // MemorySSA store may still be retained as legacy structural metadata
        // for compatibility.  All exact consumers independently reject this
        // pointer and require the branded forwarding fact.
        if (!compatibilityStore) {
          delete source.reachingStore;
          source.memoryAliasRelation = 'unknown';
          source.unknownAliasBarrier = source.unknownAliasBarrier ?? source.memUse ?? null;
        }
      }
    }
    for (const [source, { forwardedValue, operandProof }] of deferredStackOperandRewrites) {
      // This is a description of an operation actually performed below, not a
      // public provenance issuer. Only the owning projector can seal it after
      // final IDs and def-use links have been assigned.
      if (operandTransitions.length < 1024) operandTransitions.push(Object.freeze({
        source, input:forwardedValue, store:instructionBySemanticId.get(operandProof.storedSourceEntityId),
        proof:operandProof, memory:source.extra?.memoryAccess,
        beforeInputs:Object.freeze([...new Set([...(source.args || []).map(arg => arg.value),
          source.addr?.base, source.addr?.index, source.loc?.base].filter(Boolean))]),
      }));
      // Deferral allowed the structural compatibility link to be populated in
      // the loop. The MOV publishes only the canonical operand proof.
      delete source.reachingStore;
      replaceLoadWithForwardedValue(source, forwardedValue, operandProof);
    }
    if (deferredStackOperandRewrites.size > 0) {
      const resolveForwardedArgBase = (value) => {
        let cur = value;
        const seen = new Set();
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id);
          if (cur.kind === 'arg') return cur;
          const def = cur.def;
          if (def?.op === V1_OP.MOV && def.args?.length === 1
              && (def.extra?.stateRead || def.extra?.stateWrite || def.sub == null || def.sub === 'copy' || def.sub === 'memory-forward')) {
            cur = def.args[0]?.value ?? null;
            continue;
          }
          return null;
        }
        return null;
      };
      for (const inst of projected.instructions) {
        if (inst.op !== V1_OP.LOAD && inst.op !== V1_OP.STORE) continue;
        if (inst.loc?.kind !== V1_MK.UNKNOWN || inst.addr?.precise !== true || inst.addr.index != null) continue;
        const argBase = resolveForwardedArgBase(inst.addr.base);
        if (!argBase) continue;
        const disp = BigInt(inst.addr.disp ?? 0n);
        const size = inst.addr.size ?? inst.extra?.size ?? null;
        const key = `field:arg:${argBase.reg ?? argBase.id}+${disp.toString()}:s${size ?? '?'}`;
        const loc = {
          key,
          kind: V1_MK.FIELD,
          base: argBase,
          disp,
          size,
          regionId: inst.loc?.regionId ?? null,
          origin: inst.loc?.origin ?? inst.addr?.origin ?? null,
          aliasUncertain: true,
          compatibilityShapeOnly: true,
        };
        projected.locations.set(key, loc);
        inst.loc = loc;
        inst.extra = { ...(inst.extra ?? {}), compatibilityShapeOnly: true };
      }
    }
    // A proof-bearing artifact with no canonical use for a projected load is a
    // malformed/incomplete handoff, not permission to revive the old
    // reachingStore or stack-flow fallback.
    for (const source of projected.instructions) {
      if (source.op !== V1_OP.LOAD || queriedLoads.has(source) || Object.hasOwn(source, 'memoryForwarding')) continue;
      const fact = Object.freeze({
        status: 'unknown',
        exact: false,
        reason: 'memory-forwarding-use-missing',
        completeness: 'partial',
      });
      source.memoryForwarding = fact;
      source.extra = { ...source.extra, memoryForwarding: fact };
      delete source.reachingStore;
      source.memoryAliasRelation = 'unknown';
    }
  }

  for (const inst of projected.instructions) {
    if ((inst.op === V1_OP.LOAD || inst.op === V1_OP.STORE) && !inst.loc) {
      inst.loc = fallbackLocation(inst);
      projected.locations.set(inst.loc.key, inst.loc);
    }
  }

  attachAccessCapabilities(projected, memorySsa, canonicalIr, instructionBySemanticId);

  projected.compat.memoryDefinitionById = Object.fromEntries([...memoryNodeById.entries()].map(([id, node]) => [id, {
    kind: node.kind,
    regionId: node.regionId,
    sourceSemanticNodeId: node.inst?.sourceEntityId ?? null,
    previousDefinitionIds: definitionById.get(id)?.previousDefinitionIds?.slice() ?? [],
  }]));
  return Object.freeze(operandTransitions);
}

export function attachFallbackMemory(projected) {
  for (const inst of projected.instructions) {
    if (inst.op !== V1_OP.LOAD && inst.op !== V1_OP.STORE) continue;
    inst.loc = fallbackLocation(inst);
    projected.locations.set(inst.loc.key, inst.loc);
  }
}

export function addScalarSsaPhis(projected, ssa, valuesById, blockIndexById, instructionBySemanticId) {
  if (!ssa) return;
  const phiDefinitions = ssa.definitions.filter((definition) => definition.kind === 'phi');
  const phiInstructions = [];
  for (const definition of phiDefinitions) {
    const value = valuesById.get(definition.valueId);
    if (!value) continue;
    const block = blockIndexById.get(definition.blockId);
    if (block == null) continue;
    const publicIdentity = legacyPublicStateIdentity(definition.proof?.variableIdentity) ?? value.reg ?? definition.variableKey;
    const inst = {
      id: -1,
      op: V1_OP.PHI,
      sub: null,
      block,
      row: projected.blocks[block]?.startRow ?? block,
      address: firstAddress(definition.origin),
      text: `phi ${publicIdentity ?? definition.valueId}`,
      args: [],
      dst: value,
      incoming: [],
      reg: publicIdentity,
      semanticSsaValueId: definition.valueId,
      semanticNodeId: definition.sourceEntityId,
      sourceEntityId: definition.sourceEntityId,
      sourceInstructionIds: sourceInstructionIds(definition.origin),
      instructionId: sourceInstructionIds(definition.origin)[0] ?? null,
      origin: definition.origin,
      extra: {
        semanticSsaDefinitionId: definition.definitionId,
        semanticVariableKey: definition.variableKey,
        publicStateIdentity: publicIdentity,
        proof: definition.proof ?? null,
      },
    };
    for (const incoming of definition.incoming) {
      const incomingValue = valuesById.get(incoming.valueId);
      if (!incomingValue) continue;
      inst.incoming.push({
        from: blockIndexById.get(incoming.predecessorBlockId) ?? null,
        semanticPredecessorBlockId: incoming.predecessorBlockId,
        semanticSsaValueId: incoming.valueId,
        value: incomingValue,
      });
      inst.args.push(makeArg(incomingValue));
      addUse(incomingValue, inst);
    }
    value.kind = V1_VK.PHI;
    value.reg = publicIdentity;
    value.def = inst;
    projected.blocks[block].phis.push(inst);
    phiInstructions.push(inst);
  }
  if (phiInstructions.length) {
    const offset = phiInstructions.length;
    const oldLength = projected.instructions.length;
    projected.instructions.length = oldLength + offset;
    for (let index = oldLength - 1; index >= 0; index -= 1) {
      projected.instructions[index + offset] = projected.instructions[index];
    }
    for (let index = 0; index < offset; index += 1) {
      projected.instructions[index] = phiInstructions[offset - 1 - index];
    }
  }

  for (const definition of ssa.definitions) {
    if (definition.kind === 'phi') continue;
    const value = valuesById.get(definition.valueId);
    if (!value) continue;
    const source = definition.sourceEntityId == null ? null : instructionBySemanticId.get(definition.sourceEntityId);
    if (source && value.def == null) value.def = source;
  }
  for (const use of ssa.uses) {
    const value = valuesById.get(use.valueId);
    const source = instructionBySemanticId.get(use.sourceEntityId);
    if (value && source) addUse(value, source);
  }
}

function representedCallContextUnknown(projected, unknown) {
  if (unknown?.reason !== 'call-context-effects-not-enriched') return false;
  const calls = projected.instructions.filter((inst) => inst.op === V1_OP.CALL);
  if (!calls.length) return false;
  return calls.every((call) => {
    const controlRepresented = call.extra?.target != null || call.extra?.indirect === true;
    const stateRepresented = call.extra?.abiAdapterStatus === 'used' && Array.isArray(call.clobbers) && call.clobbers.length > 0;
    const memoryRepresented = call.memoryBarrier === true && call.extra?.memoryWrite?.scope !== 'none';
    return controlRepresented && stateRepresented && memoryRepresented;
  });
}

export function appendFunctionUnknowns(projected, ir) {
  if (!ir.unknowns.length) return;
  const block = projected.blocks[projected.entry];
  if (!block) return;
  const instructionIds = sourceInstructionIds(ir.origin);
  const row = block.endRow;
  ir.unknowns.forEach((unknown, index) => {
    // `call-context-effects-not-enriched` is a function-level marker emitted
    // before an ABI adapter is available. If every projected CALL already
    // carries the exact control target plus ABI clobbers and a conservative
    // memory barrier, emitting another UNKNOWN duplicates the same uncertainty
    // and incorrectly forces legacy fallback. The CALL remains conservative;
    // no memory/state/control uncertainty is discarded.
    if (representedCallContextUnknown(projected, unknown)) return;
    const categories = unique(asArray(unknown.categories).map(String)).sort();
    const semanticNodeId = `${ir.functionId}:function-unknown:${index}`;
    const inst = {
      id: -1,
      op: V1_OP.UNKNOWN,
      sub: null,
      block: block.index,
      row,
      address: firstAddress(ir.origin),
      text: `semantic-v2 function unknown: ${unknown.reason}`,
      args: [],
      dst: null,
      semanticNodeId,
      sourceEntityId: ir.functionId,
      sourceEffectIds: [],
      instructionId: instructionIds[0] ?? null,
      sourceInstructionIds: instructionIds.slice(),
      origin: ir.origin,
      extra: {
        semanticNodeId,
        reason: unknown.reason,
        unknownCategories: categories.length ? categories : ['other'],
        functionUnknown: true,
        detail: unknown.detail ?? null,
      },
    };
    if (categories.includes('memory')) inst.memoryBarrier = true;
    projected.instructions.push(inst);
    block.insts.push(inst);
  });
}

export function assignInstructionIds(projected) {
  projected.instructions.forEach((inst, index) => { inst.id = index; });
  projected.byRow.clear();
  const blockInstSets = projected.blocks.map((block) => {
    block.insts = block.insts.filter((inst) => inst.op !== V1_OP.PHI);
    return new Set(block.insts);
  });
  for (const inst of projected.instructions) {
    if (inst.op !== V1_OP.PHI) {
      const block = projected.blocks[inst.block];
      const seen = blockInstSets[inst.block];
      if (block && seen && !seen.has(inst)) {
        seen.add(inst);
        block.insts.push(inst);
      }
    }
    let list = projected.byRow.get(inst.row);
    if (!list) { list = []; projected.byRow.set(inst.row, list); }
    list.push(inst);
  }
}

export function memorySafetySummary(projected) {
  const unknownStores = projected.instructions.filter((inst) => inst.op === V1_OP.STORE && (!inst.loc || inst.loc.kind === V1_MK.UNKNOWN)).length;
  const blockedLoads = projected.instructions.filter((inst) => inst.op === V1_OP.LOAD && !inst.reachingStore && inst.memUse?.kind === 'clobber').length;
  return { unknownStores, blockedLoads };
}
