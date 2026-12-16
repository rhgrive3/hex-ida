import { createValueId, deepFreeze, stableDigest, stableStringify } from '../../core/identity/index.js';
import { appendTransform, createOriginSet, createTransformRecord, mergeOriginSets } from '../../core/identity/origin.js';
import { analyzeSemanticDominance, createSemanticCfg, deterministicTraversal, dominatesBlock } from '../cfg/index.js';
import { createSemanticIrFunction, isCanonicalSemanticIrProducerArtifact } from '../ir/function.js';
import {
  analyzeSemanticSsaDominance,
  createSemanticSsaContract,
  semanticSsaPhiPredecessors,
  semanticSsaVirtualEntryPredecessor,
  SEMANTIC_SSA_DEFAULT_BUDGET,
} from './contract.js';

export const SEMANTIC_SSA_BUILD_VERSION = '1.1.0';
export const SEMANTIC_SSA_BUILD_DEFAULT_BUDGET = Object.freeze({
  ...SEMANTIC_SSA_DEFAULT_BUDGET,
  maxWorkItems: 4194304,
});

const PASS_ID = 'semantic-ssa';
const SYNTHETIC_UNKNOWN_STATE_KEY = '@unknown-state';
const FUNCTION_LEVEL_STATE_UNKNOWN_NODE_ID = '@function-level-state-unknown';

function fail(code) { throw new TypeError(code); }
function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function positiveInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) fail(code);
  return value;
}
function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('semantic-ssa-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}
function limit(options, key) {
  if (options?.budget?.[key] == null) return SEMANTIC_SSA_BUILD_DEFAULT_BUDGET[key];
  return positiveInteger(options.budget[key], `semantic-ssa-invalid-budget-${key}`);
}
function makeWorkCounter(options) {
  let used = 0;
  const maximum = limit(options, 'maxWorkItems');
  return () => {
    assertNotAborted(options);
    if (++used > maximum) fail('semantic-ssa-budget-exceeded-maxWorkItems');
  };
}
function checkCount(length, options, key) {
  if (length > limit(options, key)) fail(`semantic-ssa-budget-exceeded-${key}`);
}
function originHasContent(origin) {
  return origin.byteRanges.length || origin.virtualRanges.length || origin.instructionIds.length
    || origin.operationIds.length || origin.sourceLocations.length || origin.parentEntityIds.length || origin.transforms.length;
}
function safeOrigin(...origins) {
  const merged = mergeOriginSets(...origins.filter(Boolean));
  return originHasContent(merged) ? merged : createOriginSet({ parentEntityIds: ['semantic-ssa-synthetic-origin'] });
}
function refIdentity(variable) {
  if (!variable) return null;
  return {
    key: String(variable.key),
    kind: String(variable.kind),
    scope: String(variable.scope),
    ...(variable.physicalIdentity == null ? {} : { physicalIdentity: variable.physicalIdentity }),
  };
}
function typeKey(machineType) {
  return machineType == null ? 'unknown' : stableStringify(machineType);
}
function transformOrigin(origin, { ruleId, proofKind, consumedEntityIds = [], producedEntityIds = [], preconditions = [] }) {
  return appendTransform(origin, createTransformRecord({
    passId: PASS_ID,
    passVersion: SEMANTIC_SSA_BUILD_VERSION,
    ruleId,
    proofKind,
    consumedEntityIds,
    producedEntityIds,
    preconditions,
  }));
}
function valueIdentity(functionId, kind, variableKey, blockId, sourceEntityId, role = null) {
  return createValueId({
    functionId,
    canonicalDefinitionIdentity: {
      passId: PASS_ID,
      passVersion: SEMANTIC_SSA_BUILD_VERSION,
      kind,
      variableKey,
      blockId,
      sourceEntityId,
      ...(role == null ? {} : { role }),
    },
  });
}
function definitionId(functionId, valueId) {
  return `ssa_def_${stableDigest({ functionId, valueId })}`;
}
function useId(functionId, sourceEntityId, variableKey, sourceSemanticValueId, ordinal) {
  return `ssa_use_${stableDigest({
    functionId,
    sourceEntityId,
    variableKey,
    sourceSemanticValueId: sourceSemanticValueId ?? null,
    ordinal,
  })}`;
}
function semanticValueSsaId(functionId, semanticValueId) {
  return createValueId({
    functionId,
    canonicalDefinitionIdentity: {
      passId: PASS_ID,
      passVersion: SEMANTIC_SSA_BUILD_VERSION,
      kind: 'semantic-value',
      semanticValueId,
    },
  });
}
function semanticUseId(functionId, sourceEntityId, semanticValueId) {
  return `ssa_use_${stableDigest({
    functionId,
    kind: 'semantic-value-use',
    sourceEntityId,
    semanticValueId,
  })}`;
}
function unreachableSemanticUndefId(functionId, blockId, semanticValueId) {
  return createValueId({
    functionId,
    canonicalDefinitionIdentity: {
      passId: PASS_ID,
      passVersion: SEMANTIC_SSA_BUILD_VERSION,
      kind: 'unreachable-semantic-undef',
      blockId,
      semanticValueId,
    },
  });
}
function normalizedRefSignature(ref) {
  return stableStringify(refIdentity(ref));
}
function semanticValueById(ir) {
  return new Map(ir.values.map((value) => [value.id, value]));
}
function nodeById(ir) {
  return new Map(ir.nodes.map((node) => [node.id, node]));
}
function blockById(ir) {
  return new Map(ir.blocks.map((block) => [block.id, block]));
}
function cfgBlockById(cfg) {
  return new Map(cfg.blocks.map((block) => [block.id, block]));
}
function variableProof(variant, extra = {}) {
  return {
    passId: PASS_ID,
    passVersion: SEMANTIC_SSA_BUILD_VERSION,
    variableIdentity: variant.refIdentity,
    machineType: variant.machineType,
    ...extra,
  };
}
function isStateUnknown(node) {
  if (node.kind === 'unknown-state-write') return true;
  if (node.unknown?.categories?.includes('state')) return true;
  if (node.kind === 'call' && node.call?.unknownEffects?.categories?.includes('state')) return true;
  return false;
}
function functionLevelStateEvidenceMissing(ir) {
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
function scalarReferences(node, tick) {
  const roles = new Map();
  const add = (valueId, role) => {
    tick();
    if (valueId == null) return;
    const id = String(valueId);
    const set = roles.get(id) ?? new Set();
    set.add(role);
    roles.set(id, set);
  };
  for (const valueId of node.inputs) add(valueId, 'input');
  if (node.metadata?.returnControlTarget?.state === 'resolved') {
    add(node.metadata.returnControlTarget.valueId, 'return-target');
  }
  if (node.memory) add(node.memory.addressExpr.valueId, 'memory-address');
  if (node.call) {
    for (const valueId of node.call.targetValueIds) add(valueId, 'call-target');
    for (const valueId of node.call.arguments) add(valueId, 'call-argument');
    for (const access of node.call.memoryRead.accesses ?? []) add(access.addressExpr.valueId, 'call-memory-read-address');
    for (const access of node.call.memoryWrite.accesses ?? []) add(access.addressExpr.valueId, 'call-memory-write-address');
  }
  if (node.intrinsic) {
    for (const valueId of node.intrinsic.inputs) add(valueId, 'intrinsic-input');
    for (const access of node.intrinsic.memoryRead.accesses ?? []) add(access.addressExpr.valueId, 'intrinsic-memory-read-address');
    for (const access of node.intrinsic.memoryWrite.accesses ?? []) add(access.addressExpr.valueId, 'intrinsic-memory-write-address');
  }
  return [...roles.entries()].map(([valueId, roleSet]) => ({ valueId, roles: [...roleSet].sort() }))
    .sort((a, b) => compareText(a.valueId, b.valueId));
}
function collectModel(ir, options, tick) {
  const values = semanticValueById(ir);
  const nodes = nodeById(ir);
  const refsByKey = new Map();
  const typesByKey = new Map();
  const seedCandidates = [];
  const rawEventsByBlock = new Map(ir.blocks.map((block) => [block.id, []]));
  const broadUnknownByBlock = new Map(ir.blocks.map((block) => [block.id, []]));
  const unlocatedStateUnknown = functionLevelStateEvidenceMissing(ir);

  const rememberRef = (ref) => {
    if (!ref) return;
    const key = String(ref.key);
    const signature = normalizedRefSignature(ref);
    const prior = refsByKey.get(key);
    if (prior && prior.signature !== signature) fail('semantic-ssa-variable-identity-conflict');
    if (!prior) refsByKey.set(key, { ref, signature });
  };
  const rememberType = (key, machineType) => {
    if (machineType == null) return;
    const byType = typesByKey.get(key) ?? new Map();
    byType.set(typeKey(machineType), machineType);
    typesByKey.set(key, byType);
  };
  const addRawEvent = (blockId, event) => {
    rawEventsByBlock.get(blockId).push(event);
  };

  for (const value of ir.values) {
    tick();
    if (value.variableKey == null) continue;
    const key = String(value.variableKey);
    rememberType(key, value.machineType);
    if (value.kind === 'entry' || value.kind === 'unknown' || value.kind === 'undef') {
      seedCandidates.push({ key, machineType: value.machineType, value });
    }
  }

  for (const block of ir.blocks) {
    for (let nodeOrdinal = 0; nodeOrdinal < block.nodeIds.length; nodeOrdinal++) {
      tick();
      const node = nodes.get(block.nodeIds[nodeOrdinal]);
      if (!node) fail('semantic-ssa-dangling-block-node');
      const base = { blockId: block.id, node, nodeOrdinal };
      if (node.variable) rememberRef(node.variable);
      if (node.kind === 'state-read') {
        if (!node.outputs.length) {
          addRawEvent(block.id, { ...base, phase: 0, kind: 'read', key: node.variable.key, machineType: null, sourceSemanticValueId: null, ref: node.variable });
        } else {
          for (let i = 0; i < node.outputs.length; i++) {
            const value = values.get(node.outputs[i]);
            if (!value) fail('semantic-ssa-dangling-state-read-output');
            rememberType(node.variable.key, value.machineType);
            addRawEvent(block.id, { ...base, phase: 0, kind: 'read', key: node.variable.key, machineType: value.machineType, sourceSemanticValueId: value.id, ref: node.variable, localOrdinal: i });
          }
        }
      } else if (node.kind === 'state-write') {
        if (node.inputs.length !== 1) fail('semantic-ssa-state-write-single-input-required');
        for (let i = 0; i < node.inputs.length; i++) {
          const value = values.get(node.inputs[i]);
          if (!value) fail('semantic-ssa-dangling-state-write-input');
          rememberType(node.variable.key, value.machineType);
          addRawEvent(block.id, { ...base, phase: 2, kind: 'write', key: node.variable.key, machineType: value.machineType, sourceSemanticValueId: value.id, ref: node.variable, localOrdinal: i, definitionKind: node.completeness === 'complete' ? 'definition' : 'unknown' });
        }
      }

      if (node.kind === 'call' || node.kind === 'intrinsic') {
        const summary = node.kind === 'call' ? node.call : node.intrinsic;
        for (const ref of summary?.stateReads ?? []) {
          rememberRef(ref);
          addRawEvent(block.id, { ...base, phase: 0, kind: 'read', key: ref.key, machineType: null, sourceSemanticValueId: null, ref, summaryKind: node.kind });
        }
        for (const ref of summary?.stateWrites ?? []) {
          rememberRef(ref);
          addRawEvent(block.id, { ...base, phase: 2, kind: 'write', key: ref.key, machineType: null, sourceSemanticValueId: null, ref, summaryKind: node.kind, definitionKind: 'unknown' });
        }
      }
      if (isStateUnknown(node)) broadUnknownByBlock.get(block.id).push(base);
    }
  }

  const functionLevelUnknownNode = unlocatedStateUnknown ? deepFreeze({
    id: FUNCTION_LEVEL_STATE_UNKNOWN_NODE_ID,
    kind: 'unknown-state-write',
    blockId: ir.entryBlockId,
    inputs: [],
    outputs: [],
    unknown: { reason: 'function-level-unknowns-may-omit-state-effects', categories: ['state'] },
    completeness: 'unknown',
    origin: safeOrigin(ir.origin),
  }) : null;
  if (functionLevelUnknownNode) {
    broadUnknownByBlock.get(ir.entryBlockId).push({
      blockId: ir.entryBlockId,
      nodeOrdinal: -1,
      node: functionLevelUnknownNode,
    });
  }

  const knownKeys = new Set([...refsByKey.keys(), ...typesByKey.keys(), ...seedCandidates.map((seed) => seed.key)]);
  const broadUnknownCount = [...broadUnknownByBlock.values()].reduce((sum, items) => sum + items.length, 0);
  if (broadUnknownCount && knownKeys.size === 0) knownKeys.add(SYNTHETIC_UNKNOWN_STATE_KEY);
  for (const key of knownKeys) {
    if (!refsByKey.has(key)) {
      refsByKey.set(key, {
        ref: { key, kind: key === SYNTHETIC_UNKNOWN_STATE_KEY ? 'unknown-state' : 'logical-state', scope: 'function' },
        signature: stableStringify({ key, kind: key === SYNTHETIC_UNKNOWN_STATE_KEY ? 'unknown-state' : 'logical-state', scope: 'function' }),
      });
    }
  }

  const variants = [];
  const variantsByKey = new Map();
  for (const key of [...knownKeys].sort()) {
    tick();
    const knownTypes = [...(typesByKey.get(key)?.values() ?? [])]
      .sort((a, b) => compareText(typeKey(a), typeKey(b)));
    const types = knownTypes.length ? knownTypes : [null];
    const collision = types.length > 1;
    const ref = refsByKey.get(key).ref;
    for (const machineType of types) {
      const semanticKey = collision ? `${key}::${stableDigest({ machineType }).slice(0, 16)}` : key;
      const variant = deepFreeze({
        key: semanticKey,
        sourceKey: key,
        machineType,
        typeKey: typeKey(machineType),
        refIdentity: refIdentity(ref),
      });
      variants.push(variant);
      const list = variantsByKey.get(key) ?? [];
      list.push(variant);
      variantsByKey.set(key, list);
    }
  }

  const registerKeysByUpperId = new Map();
  const flagEntries = [];
  for (const key of [...knownKeys].sort()) {
    tick();
    const physical = refsByKey.get(key)?.ref?.physicalIdentity;
    if (!physical || typeof physical !== 'object') continue;
    if (physical.kind === 'register' && typeof physical.registerId === 'string' && physical.registerId.length > 0) {
      const upperId = physical.registerId.toUpperCase();
      const list = registerKeysByUpperId.get(upperId) ?? [];
      list.push(key);
      registerKeysByUpperId.set(upperId, list);
    } else if (physical.kind === 'flag' && typeof physical.flagId === 'string' && physical.flagId.length > 0) {
      flagEntries.push({ key, upperId: physical.flagId.toUpperCase() });
    }
  }

  const childFlagKeysByParentKey = new Map();
  const parentRegisterKeysByChildKey = new Map();
  if (registerKeysByUpperId.size > 0 && flagEntries.length > 0) {
    for (const flagEntry of flagEntries) {
      tick();
      let dotIndex = flagEntry.upperId.indexOf('.');
      while (dotIndex > 0) {
        tick();
        const parentUpper = flagEntry.upperId.slice(0, dotIndex);
        const parentKeys = registerKeysByUpperId.get(parentUpper);
        if (parentKeys) {
          for (const parentKey of parentKeys) {
            tick();
            const children = childFlagKeysByParentKey.get(parentKey) ?? [];
            children.push(flagEntry.key);
            childFlagKeysByParentKey.set(parentKey, children);
            const parents = parentRegisterKeysByChildKey.get(flagEntry.key) ?? [];
            parents.push(parentKey);
            parentRegisterKeysByChildKey.set(flagEntry.key, parents);
          }
        }
        dotIndex = flagEntry.upperId.indexOf('.', dotIndex + 1);
      }
    }
    for (const [parentKey, children] of childFlagKeysByParentKey) {
      childFlagKeysByParentKey.set(parentKey, [...new Set(children)].sort());
    }
    for (const [childKey, parents] of parentRegisterKeysByChildKey) {
      parentRegisterKeysByChildKey.set(childKey, [...new Set(parents)].sort());
    }
  }

  const variantFor = (key, machineType) => {
    const candidates = variantsByKey.get(String(key)) ?? [];
    if (!candidates.length) fail('semantic-ssa-variable-variant-missing');
    if (machineType == null) return candidates;
    const wanted = typeKey(machineType);
    const exact = candidates.find((candidate) => candidate.typeKey === wanted);
    if (!exact) fail('semantic-ssa-variable-type-variant-missing');
    return [exact];
  };

  const eventsByBlock = new Map(ir.blocks.map((block) => [block.id, []]));
  for (const block of ir.blocks) {
    const rawEvents = rawEventsByBlock.get(block.id);
    const explicitDefWriteKeysByInstruction = new Map();
    for (const raw of rawEvents) {
      tick();
      if (raw.kind !== 'write' || raw.definitionKind !== 'definition') continue;
      const instIds = raw.node.origin?.instructionIds;
      if (!instIds || instIds.length === 0) continue;
      const key = String(raw.key);
      for (const instId of instIds) {
        let keys = explicitDefWriteKeysByInstruction.get(instId);
        if (!keys) {
          keys = new Set();
          explicitDefWriteKeysByInstruction.set(instId, keys);
        }
        keys.add(key);
      }
    }
    const hasSameInstructionExplicitDefWrite = (node, targetKey) => {
      const instIds = node.origin?.instructionIds;
      if (!instIds || instIds.length === 0) return false;
      for (const instId of instIds) {
        if (explicitDefWriteKeysByInstruction.get(instId)?.has(targetKey)) return true;
      }
      return false;
    };
    const expanded = [];
    for (const raw of rawEvents) {
      tick();
      // Without position evidence, the missing region may follow any write or
      // lie between successive reads. Give each state observation its own
      // conservative definition, including call/intrinsic summary reads.
      const readClobber = functionLevelUnknownNode && raw.kind === 'read' ? {
        ...functionLevelUnknownNode,
        id: `${FUNCTION_LEVEL_STATE_UNKNOWN_NODE_ID}:${raw.node.id}`,
        blockId: block.id,
        origin: safeOrigin(ir.origin, raw.node.origin),
      } : null;
      for (const variant of variantFor(raw.key, raw.machineType)) {
        tick();
        if (readClobber) expanded.push({
          ...raw, variant, node: readClobber, phase: -1, kind: 'write',
          sourceSemanticValueId: null, definitionKind: 'unknown', broadUnknown: true,
        });
        expanded.push({ ...raw, variant });
      }
      if (raw.kind === 'write' && raw.machineType != null) {
        const allVariants = variantsByKey.get(String(raw.key)) ?? [];
        if (allVariants.length > 1) {
          const wanted = typeKey(raw.machineType);
          for (const sibling of allVariants) {
            if (sibling.typeKey === wanted) continue;
            tick();
            expanded.push({
              ...raw,
              variant: sibling,
              machineType: sibling.machineType,
              sourceSemanticValueId: null,
              definitionKind: 'unknown',
            });
          }
        }
      }
      const childFlagKeys = childFlagKeysByParentKey.get(String(raw.key));
      if (childFlagKeys) {
        for (const childKey of childFlagKeys) {
          if (raw.kind === 'write' && hasSameInstructionExplicitDefWrite(raw.node, childKey)) continue;
          const childRef = refsByKey.get(childKey).ref;
          for (const childVariant of variantsByKey.get(childKey) ?? []) {
            tick();
            if (raw.kind === 'write') {
              expanded.push({
                ...raw,
                key: childKey,
                ref: childRef,
                variant: childVariant,
                machineType: childVariant.machineType,
                sourceSemanticValueId: null,
                definitionKind: 'unknown',
              });
            } else if (raw.kind === 'read') {
              if (readClobber) {
                expanded.push({
                  ...raw,
                  key: childKey,
                  ref: childRef,
                  variant: childVariant,
                  machineType: childVariant.machineType,
                  node: readClobber,
                  phase: -1,
                  kind: 'write',
                  sourceSemanticValueId: null,
                  definitionKind: 'unknown',
                  broadUnknown: true,
                });
              }
              expanded.push({
                ...raw,
                key: childKey,
                ref: childRef,
                variant: childVariant,
                machineType: childVariant.machineType,
                sourceSemanticValueId: null,
              });
            }
          }
        }
      }
      if (raw.kind === 'write') {
        const parentKeys = parentRegisterKeysByChildKey.get(String(raw.key));
        if (parentKeys) {
          for (const parentKey of parentKeys) {
            if (hasSameInstructionExplicitDefWrite(raw.node, parentKey)) continue;
            const parentRef = refsByKey.get(parentKey).ref;
            for (const parentVariant of variantsByKey.get(parentKey) ?? []) {
              tick();
              expanded.push({
                ...raw,
                key: parentKey,
                ref: parentRef,
                variant: parentVariant,
                machineType: parentVariant.machineType,
                sourceSemanticValueId: null,
                definitionKind: 'unknown',
              });
            }
          }
        }
      }
    }
    for (const broad of broadUnknownByBlock.get(block.id)) {
      tick();
      for (const variant of variants) {
        tick();
        expanded.push({ ...broad, phase: 2, kind: 'write', key: variant.sourceKey, machineType: variant.machineType, sourceSemanticValueId: null, ref: refsByKey.get(variant.sourceKey).ref, variant, definitionKind: 'unknown', broadUnknown: true });
      }
    }
    const dedup = new Map();
    for (const event of expanded) {
      tick();
      const ssv = event.kind === 'read' && event.sourceSemanticValueId != null
        ? `s:${event.sourceSemanticValueId}`
        : 'n';
      const eventKey = `${event.node.id}\u0000${event.phase}\u0000${event.kind}\u0000${event.variant.key}\u0000${ssv}`;
      const prior = dedup.get(eventKey);
      if (!prior) dedup.set(eventKey, event);
      else if (event.broadUnknown && event.kind === 'write') dedup.set(eventKey, { ...prior, broadUnknown: true, definitionKind: 'unknown' });
    }
    eventsByBlock.set(block.id, [...dedup.values()].sort((a, b) =>
      a.nodeOrdinal - b.nodeOrdinal
      || a.phase - b.phase
      || compareText(a.variant.key, b.variant.key)
      || compareText(String(a.sourceSemanticValueId ?? ''), String(b.sourceSemanticValueId ?? ''))));
  }

  const seedsByVariant = new Map(variants.map((variant) => [variant.key, []]));
  for (const seed of seedCandidates) {
    for (const variant of variantFor(seed.key, seed.machineType)) seedsByVariant.get(variant.key).push(seed.value);
  }
  for (const list of seedsByVariant.values()) {
    list.sort((a, b) => compareText(a.id, b.id));
    if (list.length > 1) fail('semantic-ssa-multiple-entry-values');
  }

  const sortedVariants = variants.sort((a, b) => compareText(a.key, b.key));
  return { values, nodes, variants: sortedVariants, variantBySemanticKey: new Map(sortedVariants.map((variant) => [variant.key, variant])), variantsByKey, eventsByBlock, seedsByVariant };
}

function createLexicalMinPriorityQueue(initialItems = []) {
  const heap = [];
  const push = (item) => {
    heap.push(item);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (heap[index] >= heap[parent]) break;
      const tmp = heap[index];
      heap[index] = heap[parent];
      heap[parent] = tmp;
      index = parent;
    }
  };
  for (let i = 0; i < initialItems.length; i++) {
    push(initialItems[i]);
  }
  const pop = () => {
    if (heap.length === 0) return undefined;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < heap.length && heap[left] < heap[smallest]) smallest = left;
        if (right < heap.length && heap[right] < heap[smallest]) smallest = right;
        if (smallest === index) break;
        const tmp = heap[index];
        heap[index] = heap[smallest];
        heap[smallest] = tmp;
        index = smallest;
      }
    }
    return top;
  };
  return {
    push,
    pop,
    get size() { return heap.length; },
  };
}

function computePhiBlocks(model, dominance, reachable, options, tick) {
  const phiBlocks = new Map(model.variants.map((variant) => [variant.key, new Set()]));
  const definitionBlocks = new Map(model.variants.map((variant) => [variant.key, new Set()]));
  for (const [blockId, events] of model.eventsByBlock) {
    tick();
    if (!reachable.has(blockId)) continue;
    for (const event of events) {
      tick();
      if (event.kind === 'write') definitionBlocks.get(event.variant.key).add(blockId);
    }
  }
  for (const variant of model.variants) {
    tick();
    const defs = [...definitionBlocks.get(variant.key)].sort();
    const queued = new Set(defs);
    const pending = createLexicalMinPriorityQueue(defs);
    while (pending.size) {
      tick();
      const blockId = pending.pop();
      for (const frontierId of dominance.dominanceFrontier[blockId] ?? []) {
        tick();
        if (!reachable.has(frontierId)) continue;
        const phis = phiBlocks.get(variant.key);
        if (phis.has(frontierId)) continue;
        phis.add(frontierId);
        if (!definitionBlocks.get(variant.key).has(frontierId) && !queued.has(frontierId)) {
          queued.add(frontierId);
          pending.push(frontierId);
        }
      }
    }
  }
  let count = 0;
  for (const blocks of phiBlocks.values()) count += blocks.size;
  checkCount(count + model.variants.length, options, 'maxDefinitions');
  return phiBlocks;
}

function seedDefinition(ir, cfg, variant, semanticValue) {
  const kind = semanticValue?.kind ?? 'undef';
  const sourceEntityId = semanticValue?.id ?? cfg.entryBlockId;
  // #9993 [436]: an unknown seed can share an id with a later unknown
  // write; an explicit undef may use the entry block id. Disambiguate only
  // these seed kinds (tests/semantic-v2/ssa-build.test.mjs), not all ids.
  const role = semanticValue && kind !== 'entry' ? 'entry-seed' : null;
  const valueId = valueIdentity(ir.functionId, kind, variant.key, cfg.entryBlockId, sourceEntityId, role);
  const baseOrigin = semanticValue?.origin ?? safeOrigin(ir.origin, createOriginSet({ parentEntityIds: [cfg.entryBlockId] }));
  const origin = transformOrigin(baseOrigin, {
    ruleId: semanticValue ? 'entry-seed' : 'implicit-undef',
    proofKind: semanticValue ? 'semantic-entry-state' : 'explicit-undefined',
    consumedEntityIds: semanticValue ? [semanticValue.id] : [cfg.entryBlockId],
    producedEntityIds: [valueId],
    preconditions: [{ variableKey: variant.key, machineType: variant.machineType }],
  });
  return {
    definitionId: definitionId(ir.functionId, valueId),
    valueId,
    kind,
    blockId: cfg.entryBlockId,
    variableKey: variant.key,
    sourceEntityId,
    origin,
    proof: variableProof(variant, {
      kind: semanticValue ? 'entry-seed' : 'implicit-undef',
      sourceSemanticValueId: semanticValue?.id ?? null,
      sourceSemanticEntityId: semanticValue?.sourceEntityId ?? null,
      transform: { ruleId: semanticValue ? 'entry-seed' : 'implicit-undef', proofKind: semanticValue ? 'semantic-entry-state' : 'explicit-undefined' },
    }),
  };
}

function unreachableUndefDefinition(ir, block, variant) {
  const sourceEntityId = block.id;
  const valueId = valueIdentity(ir.functionId, 'undef', variant.key, block.id, sourceEntityId);
  const baseOrigin = safeOrigin(block.origin, createOriginSet({ parentEntityIds: [block.id] }));
  const origin = transformOrigin(baseOrigin, {
    ruleId: 'unreachable-undef',
    proofKind: 'unreachable-explicit-undefined',
    consumedEntityIds: [block.id],
    producedEntityIds: [valueId],
    preconditions: [{ variableKey: variant.key, machineType: variant.machineType }],
  });
  return {
    definitionId: definitionId(ir.functionId, valueId), valueId, kind: 'undef', blockId: block.id,
    variableKey: variant.key, sourceEntityId, origin,
    proof: variableProof(variant, { kind: 'unreachable-undef', sourceSemanticValueId: null, transform: { ruleId: 'unreachable-undef', proofKind: 'unreachable-explicit-undefined' } }),
  };
}

function semanticValueDefinition(ir, cfg, value, nodes) {
  const definitionNode = value.definitionNodeId == null ? null : nodes.get(value.definitionNodeId);
  const blockId = definitionNode?.blockId ?? cfg.entryBlockId;
  const valueId = semanticValueSsaId(ir.functionId, value.id);
  const baseOrigin = safeOrigin(value.origin, definitionNode?.origin);
  const origin = transformOrigin(baseOrigin, {
    ruleId: 'semantic-value-definition',
    proofKind: 'semantic-value-identity',
    consumedEntityIds: [value.id, ...(definitionNode ? [definitionNode.id] : [])],
    producedEntityIds: [valueId],
    preconditions: [{ machineType: value.machineType, sourceVariableKey: value.variableKey ?? null }],
  });
  return {
    definitionId: definitionId(ir.functionId, valueId),
    valueId,
    kind: value.kind,
    blockId,
    variableKey: null,
    sourceEntityId: value.id,
    origin,
    proof: {
      passId: PASS_ID,
      passVersion: SEMANTIC_SSA_BUILD_VERSION,
      kind: 'semantic-value-definition',
      variableIdentity: null,
      machineType: value.machineType,
      sourceSemanticValueId: value.id,
      sourceSemanticEntityId: value.sourceEntityId ?? null,
      sourceDefinitionNodeId: value.definitionNodeId ?? null,
      sourceVariableKey: value.variableKey ?? null,
      transform: { ruleId: 'semantic-value-definition', proofKind: 'semantic-value-identity' },
    },
  };
}

function unreachableSemanticUndefDefinition(ir, block, semanticValue) {
  const valueId = unreachableSemanticUndefId(ir.functionId, block.id, semanticValue.id);
  const origin = transformOrigin(safeOrigin(block.origin, semanticValue.origin, createOriginSet({ parentEntityIds: [block.id] })), {
    ruleId: 'unreachable-semantic-undef',
    proofKind: 'unreachable-explicit-undefined',
    consumedEntityIds: [block.id, semanticValue.id],
    producedEntityIds: [valueId],
    preconditions: [{ machineType: semanticValue.machineType }],
  });
  return {
    definitionId: definitionId(ir.functionId, valueId),
    valueId,
    kind: 'undef',
    blockId: block.id,
    variableKey: null,
    sourceEntityId: semanticValue.id,
    origin,
    proof: {
      passId: PASS_ID,
      passVersion: SEMANTIC_SSA_BUILD_VERSION,
      kind: 'unreachable-semantic-undef',
      variableIdentity: null,
      machineType: semanticValue.machineType,
      sourceSemanticValueId: semanticValue.id,
      sourceSemanticEntityId: semanticValue.sourceEntityId ?? null,
      sourceDefinitionNodeId: semanticValue.definitionNodeId ?? null,
      sourceVariableKey: semanticValue.variableKey ?? null,
      transform: { ruleId: 'unreachable-semantic-undef', proofKind: 'unreachable-explicit-undefined' },
    },
  };
}

function semanticValueUse(ir, node, semanticValue, reachingValueId, roles) {
  const id = semanticUseId(ir.functionId, node.id, semanticValue.id);
  const origin = transformOrigin(safeOrigin(node.origin, semanticValue.origin), {
    ruleId: 'semantic-value-use',
    proofKind: 'semantic-value-use-def',
    consumedEntityIds: [node.id, semanticValue.id],
    producedEntityIds: [id],
    preconditions: [{ reachingValueId, roles }],
  });
  return {
    useId: id,
    valueId: reachingValueId,
    blockId: node.blockId,
    sourceEntityId: node.id,
    origin,
    proof: {
      passId: PASS_ID,
      passVersion: SEMANTIC_SSA_BUILD_VERSION,
      kind: 'semantic-value-use',
      variableIdentity: null,
      machineType: semanticValue.machineType,
      sourceSemanticValueId: semanticValue.id,
      sourceSemanticEntityId: node.id,
      sourceVariableKey: semanticValue.variableKey ?? null,
      roles,
      transform: { ruleId: 'semantic-value-use', proofKind: 'semantic-value-use-def' },
    },
  };
}

function writeDefinition(ir, event, values) {
  const sourceEntityId = event.node.id;
  const valueId = valueIdentity(ir.functionId, event.definitionKind, event.variant.key, event.blockId, sourceEntityId);
  const sourceValue = event.sourceSemanticValueId == null ? null : values.get(event.sourceSemanticValueId);
  const baseOrigin = safeOrigin(event.node.origin, sourceValue?.origin);
  const origin = transformOrigin(baseOrigin, {
    ruleId: event.definitionKind === 'unknown' ? 'unknown-state-definition' : 'rename-definition',
    proofKind: event.definitionKind === 'unknown' ? 'conservative-state-clobber' : 'dominance-renaming',
    consumedEntityIds: [event.node.id, ...(event.sourceSemanticValueId ? [event.sourceSemanticValueId] : [])],
    producedEntityIds: [valueId],
    preconditions: [{ variableKey: event.variant.key, machineType: event.variant.machineType }],
  });
  return {
    definitionId: definitionId(ir.functionId, valueId), valueId, kind: event.definitionKind,
    blockId: event.blockId, variableKey: event.variant.key, sourceEntityId, origin,
    proof: variableProof(event.variant, {
      kind: event.definitionKind === 'unknown' ? 'unknown-state-definition' : 'renamed-definition',
      sourceSemanticValueId: event.sourceSemanticValueId,
      sourceSemanticEntityId: event.node.id,
      summaryKind: event.summaryKind ?? null,
      broadUnknown: Boolean(event.broadUnknown),
      transform: { ruleId: event.definitionKind === 'unknown' ? 'unknown-state-definition' : 'rename-definition', proofKind: event.definitionKind === 'unknown' ? 'conservative-state-clobber' : 'dominance-renaming' },
    }),
  };
}

function phiSkeleton(ir, block, variant) {
  const valueId = valueIdentity(ir.functionId, 'phi', variant.key, block.id, block.id);
  return {
    definitionId: definitionId(ir.functionId, valueId), valueId, kind: 'phi', blockId: block.id,
    variableKey: variant.key, sourceEntityId: block.id, incoming: [], origin: null,
    proof: variableProof(variant, { kind: 'dominance-frontier', mergeBlockId: block.id, transform: { ruleId: 'phi-insertion', proofKind: 'dominance-frontier' } }),
  };
}

const PHI_ORIGIN_BITSET_MAX_WORDS = 65536;
function resolvePhiOrigins(phiDefinitions, definitionByValue, irBlocks, tick) {
  const sorted = phiDefinitions.slice().sort((a, b) => compareText(a.valueId, b.valueId));
  const phiCount = sorted.length;
  if (phiCount === 0) return new Map();
  const phiIndexById = new Map();
  for (let i = 0; i < phiCount; i += 1) phiIndexById.set(sorted[i].valueId, i);
  const origins = [];
  const originByKey = new Map();
  const initialOrigins = new Array(phiCount);
  const dependents = Array.from({ length: phiCount }, () => new Set());
  const parent = new Int32Array(phiCount);
  for (let i = 0; i < phiCount; i += 1) parent[i] = i;
  const findRoot = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) { const next = parent[x]; parent[x] = r; x = next; }
    return r;
  };
  const unionNodes = (a, b) => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const addOrigin = (key, origin) => {
    if (originByKey.has(key)) return originByKey.get(key);
    const index = origins.length;
    origins.push(origin);
    originByKey.set(key, index);
    return index;
  };
  for (let i = 0; i < phiCount; i += 1) {
    const phi = sorted[i];
    tick();
    const initSet = new Set([addOrigin('base:' + phi.valueId, safeOrigin(irBlocks.get(phi.blockId)?.origin, createOriginSet({ parentEntityIds: [phi.blockId] })))]);
    const incoming = phi.incoming.slice().sort((a, b) => compareText(a.predecessorBlockId, b.predecessorBlockId) || compareText(a.valueId, b.valueId));
    for (const item of incoming) {
      tick();
      const definition = definitionByValue.get(item.valueId);
      if (!definition) fail('semantic-ssa-dangling-phi-value-id');
      if (definition.kind === 'phi') {
        const depIdx = phiIndexById.get(definition.valueId);
        if (depIdx === undefined) fail('semantic-ssa-dangling-phi-value-id');
        dependents[depIdx].add(i);
        unionNodes(depIdx, i);
      } else {
        initSet.add(addOrigin('definition:' + definition.valueId, definition.origin));
      }
    }
    initialOrigins[i] = [...initSet].sort((a, b) => a - b);
  }
  const sortedDependentIndices = new Array(phiCount);
  for (let i = 0; i < phiCount; i += 1) {
    const depSet = dependents[i];
    if (depSet.size === 0) {
      sortedDependentIndices[i] = [];
    } else if (depSet.size === 1) {
      sortedDependentIndices[i] = [...depSet];
    } else {
      sortedDependentIndices[i] = [...depSet].sort((a, b) => {
        const left = sorted[a].valueId;
        const right = sorted[b].valueId;
        return left < right ? -1 : left > right ? 1 : 0;
      });
    }
  }
  const components = new Map();
  for (let i = 0; i < phiCount; i += 1) {
    const root = findRoot(i);
    let members = components.get(root);
    if (!members) { members = []; components.set(root, members); }
    members.push(i);
  }
  const finalSortedIndices = new Array(phiCount);
  for (const members of components.values()) {
    const compSize = members.length;
    if (compSize === 1 && sortedDependentIndices[members[0]].length === 0) {
      tick();
      finalSortedIndices[members[0]] = initialOrigins[members[0]];
      continue;
    }
    const compOriginsSet = new Set();
    for (let m = 0; m < compSize; m += 1) {
      const list = initialOrigins[members[m]];
      for (let k = 0; k < list.length; k += 1) compOriginsSet.add(list[k]);
    }
    const localToGlobal = [...compOriginsSet].sort((a, b) => a - b);
    const words = (localToGlobal.length + 31) >>> 5;
    if (compSize * words <= PHI_ORIGIN_BITSET_MAX_WORDS) {
      const localPosByGlobalPhi = new Map();
      for (let m = 0; m < compSize; m += 1) localPosByGlobalPhi.set(members[m], m);
      const globalToLocalOrigin = new Map();
      for (let o = 0; o < localToGlobal.length; o += 1) globalToLocalOrigin.set(localToGlobal[o], o);
      const bits = new Uint32Array(compSize * words);
      for (let m = 0; m < compSize; m += 1) {
        const off = m * words;
        const list = initialOrigins[members[m]];
        for (let k = 0; k < list.length; k += 1) {
          const bit = globalToLocalOrigin.get(list[k]);
          bits[off + (bit >>> 5)] |= (1 << (bit & 31));
        }
      }
      const queue = new Array(compSize);
      const queued = new Uint8Array(compSize);
      for (let m = 0; m < compSize; m += 1) { queue[m] = m; queued[m] = 1; }
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        tick();
        const sLocal = queue[cursor];
        queued[sLocal] = 0;
        const sOff = sLocal * words;
        const deps = sortedDependentIndices[members[sLocal]];
        for (let d = 0; d < deps.length; d += 1) {
          tick();
          const tLocal = localPosByGlobalPhi.get(deps[d]);
          const tOff = tLocal * words;
          let changed = 0;
          for (let w = 0; w < words; w += 1) {
            const prev = bits[tOff + w];
            const next = prev | bits[sOff + w];
            if (next !== prev) {
              bits[tOff + w] = next;
              changed = 1;
            }
          }
          if (changed && !queued[tLocal]) {
            queue.push(tLocal);
            queued[tLocal] = 1;
          }
        }
      }
      for (let m = 0; m < compSize; m += 1) {
        const off = m * words;
        const indices = [];
        for (let w = 0; w < words; w += 1) {
          let word = bits[off + w];
          const base = w << 5;
          while (word !== 0) {
            const low = word & -word;
            const bit = 31 - Math.clz32(low);
            indices.push(localToGlobal[base | bit]);
            word ^= low;
          }
        }
        finalSortedIndices[members[m]] = indices;
      }
    } else {
      const compRoots = new Map();
      const queue = members.slice();
      const queued = new Set(queue);
      for (let m = 0; m < compSize; m += 1) compRoots.set(members[m], new Set(initialOrigins[members[m]]));
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        tick();
        const sIdx = queue[cursor];
        queued.delete(sIdx);
        const source = compRoots.get(sIdx);
        const deps = sortedDependentIndices[sIdx];
        for (let d = 0; d < deps.length; d += 1) {
          tick();
          const tIdx = deps[d];
          const target = compRoots.get(tIdx);
          const before = target.size;
          for (const index of source) target.add(index);
          if (target.size !== before && !queued.has(tIdx)) {
            queue.push(tIdx);
            queued.add(tIdx);
          }
        }
      }
      for (let m = 0; m < compSize; m += 1) {
        finalSortedIndices[members[m]] = [...compRoots.get(members[m])].sort((a, b) => a - b);
      }
    }
  }
  const resolved = new Map();
  const mergedByRootKey = new Map();
  for (let i = 0; i < phiCount; i += 1) {
    const phi = sorted[i];
    tick();
    const sortedIndices = finalSortedIndices[i];
    const rootKey = sortedIndices.join(',');
    let merged = mergedByRootKey.get(rootKey);
    if (merged === undefined) {
      merged = safeOrigin(...sortedIndices.map((index) => origins[index]));
      mergedByRootKey.set(rootKey, merged);
    }
    resolved.set(phi.valueId, merged);
  }
  return resolved;
}
function finalizePhi(phi, resolvedOrigin) {
  const incoming = phi.incoming.slice().sort((a, b) => compareText(a.predecessorBlockId, b.predecessorBlockId) || compareText(a.valueId, b.valueId));
  const origin = transformOrigin(resolvedOrigin, {
    ruleId: 'phi-insertion',
    proofKind: 'dominance-frontier',
    consumedEntityIds: [phi.blockId, ...incoming.map((item) => item.valueId)],
    producedEntityIds: [phi.valueId],
    preconditions: [{ predecessorBlockIds: incoming.map((item) => item.predecessorBlockId), variableKey: phi.variableKey }],
  });
  return {
    ...phi,
    incoming,
    origin,
    proof: {
      ...phi.proof,
      contributingValueIds: incoming.map((item) => item.valueId),
      predecessorBlockIds: incoming.map((item) => item.predecessorBlockId),
    },
  };
}

export function buildSemanticSsa(irInput, cfgInput, options = {}) {
  assertNotAborted(options);
  const tick = makeWorkCounter(options);
  const ir = isCanonicalSemanticIrProducerArtifact(irInput) && options.irOptions == null
    ? irInput
    : createSemanticIrFunction(irInput, { signal: options.signal, ...(options.irOptions ?? {}) });
  const cfg = createSemanticCfg(cfgInput, { signal: options.signal, ...(options.cfgOptions ?? {}) });
  if (ir.functionId !== cfg.functionId) fail('semantic-ssa-function-mismatch');
  if (ir.entryBlockId !== cfg.entryBlockId) fail('semantic-ssa-entry-block-mismatch');
  const irIds = ir.blocks.map((block) => block.id).sort();
  const cfgIds = cfg.blocks.map((block) => block.id).sort();
  if (stableStringify(irIds) !== stableStringify(cfgIds)) fail('semantic-ssa-block-set-mismatch');
  const dominance = analyzeSemanticSsaDominance(cfg, { signal: options.signal, budget: { maxWorkItems: limit(options, 'maxWorkItems') } });
  const reachable = new Set(dominance.reachable);
  const model = collectModel(ir, options, tick);
  const phiBlocks = computePhiBlocks(model, dominance, reachable, options, tick);
  const irBlocks = blockById(ir);
  const cfgBlocks = cfgBlockById(cfg);
  const definitions = [];
  const uses = [];
  const definitionByValue = new Map();
  const phiByBlock = new Map(cfg.blocks.map((block) => [block.id, new Map()]));
  const stacks = new Map(model.variants.map((variant) => [variant.key, []]));

  const addDefinition = (definition) => {
    tick();
    if (definitionByValue.has(definition.valueId)) fail('semantic-ssa-duplicate-value-id');
    definitions.push(definition);
    checkCount(definitions.length, options, 'maxDefinitions');
    definitionByValue.set(definition.valueId, definition);
  };
  const addUse = (use) => {
    tick();
    uses.push(use);
    checkCount(uses.length, options, 'maxUses');
    if (uses.length > limit(options, 'maxLinks')) fail('semantic-ssa-budget-exceeded-maxLinks');
  };

  const scalarValueIdBySemantic = new Map();
  for (const semanticValue of ir.values) {
    tick();
    const definition = semanticValueDefinition(ir, cfg, semanticValue, model.nodes);
    addDefinition(definition);
    scalarValueIdBySemantic.set(semanticValue.id, definition.valueId);
  }

  const dominatesReachable = (ancestorId, descendantId) => dominatesBlock(dominance, ancestorId, descendantId);

  const nodePositions = new Map();
  for (const block of ir.blocks) {
    for (let index = 0; index < block.nodeIds.length; index++) { tick(); nodePositions.set(block.nodeIds[index], { blockId: block.id, index }); }
  }
  const unreachableScalarUndefs = new Map();
  for (const block of ir.blocks) {
    const blockReachable = reachable.has(block.id);
    for (const nodeId of block.nodeIds) {
      tick();
      const node = model.nodes.get(nodeId);
      for (const reference of scalarReferences(node, tick)) {
        tick();
        const semanticValue = model.values.get(reference.valueId);
        if (!semanticValue) fail('semantic-ssa-dangling-semantic-value-use');
        const directValueId = scalarValueIdBySemantic.get(semanticValue.id);
        const directDefinition = definitionByValue.get(directValueId);
        let reachingValueId = directValueId;
        const sourcePosition = semanticValue.definitionNodeId == null ? null : nodePositions.get(semanticValue.definitionNodeId);
        const usePosition = nodePositions.get(node.id);
        const sameBlockBeforeUse = directDefinition.blockId === block.id
          && (sourcePosition == null || sourcePosition.index < usePosition.index);
        if (blockReachable) {
          if (!dominatesReachable(directDefinition.blockId, block.id)) fail('semantic-ssa-semantic-value-not-dominating-use');
          if (directDefinition.blockId === block.id && sourcePosition != null && sourcePosition.index >= usePosition.index) {
            fail('semantic-ssa-semantic-value-defined-after-use');
          }
        } else if (!sameBlockBeforeUse) {
          const key = `${block.id}::${semanticValue.id}`;
          let local = unreachableScalarUndefs.get(key);
          if (!local) {
            local = unreachableSemanticUndefDefinition(ir, irBlocks.get(block.id), semanticValue);
            addDefinition(local);
            unreachableScalarUndefs.set(key, local);
          }
          reachingValueId = local.valueId;
        }
        addUse(semanticValueUse(ir, node, semanticValue, reachingValueId, reference.roles));
      }
    }
  }

  const seedValueByVariant = new Map();
  for (const variant of model.variants) {
    const seed = seedDefinition(ir, cfg, variant, model.seedsByVariant.get(variant.key)[0] ?? null);
    addDefinition(seed);
    stacks.get(variant.key).push(seed.valueId);
    seedValueByVariant.set(variant.key, seed.valueId);
  }

  for (const variant of model.variants) {
    for (const blockId of [...phiBlocks.get(variant.key)].sort()) {
      const phi = phiSkeleton(ir, irBlocks.get(blockId), variant);
      addDefinition(phi);
      phiByBlock.get(blockId).set(variant.key, phi);
    }
  }

  const sortedPhiEntriesByBlock = new Map();
  for (const [blockId, blockPhis] of phiByBlock) {
    if (blockPhis.size === 0) {
      sortedPhiEntriesByBlock.set(blockId, []);
    } else {
      sortedPhiEntriesByBlock.set(blockId, [...blockPhis.keys()].sort().map((variantKey) => [variantKey, blockPhis.get(variantKey)]));
    }
  }
  const uniqueSuccessorsByBlock = new Map();
  for (const block of cfg.blocks) {
    const succs = block.successors;
    if (succs.length === 0) {
      uniqueSuccessorsByBlock.set(block.id, []);
    } else if (succs.length === 1) {
      uniqueSuccessorsByBlock.set(block.id, [succs[0].to]);
    } else {
      const seen = new Set();
      const list = [];
      let needsSort = false;
      let prev = '';
      for (let i = 0; i < succs.length; i += 1) {
        const to = succs[i].to;
        if (seen.has(to)) continue;
        seen.add(to);
        if (list.length > 0 && to < prev) needsSort = true;
        prev = to;
        list.push(to);
      }
      if (needsSort) list.sort();
      uniqueSuccessorsByBlock.set(block.id, list);
    }
  }

  const children = new Map(cfg.blocks.map((block) => [block.id, []]));
  for (const block of cfg.blocks) {
    const idom = dominance.immediateDominators[block.id];
    if (idom != null) children.get(idom).push(block.id);
  }

  let useOrdinal = 0;
  let phiLinkCount = 0;
  const addPhiIncoming = (phi, predecessorBlockId, valueId) => {
    if (++phiLinkCount + uses.length > limit(options, 'maxLinks')) fail('semantic-ssa-budget-exceeded-maxLinks');
    phi.incoming.push({ predecessorBlockId, valueId });
  };

  const entryBlock = cfgBlocks.get(cfg.entryBlockId);
  if (entryBlock && entryBlock.predecessors.length > 0) {
    const virtualEntryPredecessor = semanticSsaVirtualEntryPredecessor(cfg);
    for (const [variantKey, phi] of sortedPhiEntriesByBlock.get(cfg.entryBlockId)) {
      const seedValueId = seedValueByVariant.get(variantKey);
      if (!seedValueId) fail('semantic-ssa-missing-entry-phi-seed');
      addPhiIncoming(phi, virtualEntryPredecessor, seedValueId);
    }
  }

  const renameReachable = (rootId) => {
    const frames = [{ blockId: rootId, entered: false, childIndex: 0, pushed: [] }];
    while (frames.length) {
      tick();
      const frame = frames[frames.length - 1];
      if (!frame.entered) {
        frame.entered = true;
        const blockId = frame.blockId;
        for (const [variantKey, phi] of sortedPhiEntriesByBlock.get(blockId)) {
          stacks.get(variantKey).push(phi.valueId);
          frame.pushed.push(variantKey);
        }
        for (const event of model.eventsByBlock.get(blockId)) {
          tick();
          const stack = stacks.get(event.variant.key);
          if (event.kind === 'read') {
            const current = stack[stack.length - 1];
            if (!current) fail('semantic-ssa-missing-reaching-definition');
            const id = useId(ir.functionId, event.node.id, event.variant.key, event.sourceSemanticValueId, useOrdinal++);
            const sourceValue = event.sourceSemanticValueId == null ? null : model.values.get(event.sourceSemanticValueId);
            const origin = transformOrigin(safeOrigin(event.node.origin, sourceValue?.origin), {
              ruleId: 'rename-use', proofKind: 'dominance-renaming',
              consumedEntityIds: [event.node.id, ...(event.sourceSemanticValueId ? [event.sourceSemanticValueId] : [])],
              producedEntityIds: [id],
              preconditions: [{ variableKey: event.variant.key, reachingValueId: current }],
            });
            addUse({
              useId: id, valueId: current, blockId, sourceEntityId: event.node.id, origin,
              proof: variableProof(event.variant, {
                kind: 'renamed-use', sourceSemanticValueId: event.sourceSemanticValueId,
                sourceSemanticEntityId: event.node.id, summaryKind: event.summaryKind ?? null,
                transform: { ruleId: 'rename-use', proofKind: 'dominance-renaming' },
              }),
            });
          } else {
            const definition = writeDefinition(ir, event, model.values);
            addDefinition(definition);
            stack.push(definition.valueId);
            frame.pushed.push(event.variant.key);
          }
        }
        for (const successorId of uniqueSuccessorsByBlock.get(blockId)) {
          for (const [variantKey, phi] of sortedPhiEntriesByBlock.get(successorId)) {
            const stack = stacks.get(variantKey);
            const current = stack[stack.length - 1];
            if (!current) fail('semantic-ssa-missing-phi-input-definition');
            addPhiIncoming(phi, blockId, current);
          }
        }
      }
      const blockChildren = children.get(frame.blockId);
      if (frame.childIndex < blockChildren.length) {
        frames.push({ blockId: blockChildren[frame.childIndex++], entered: false, childIndex: 0, pushed: [] });
        continue;
      }
      for (let i = frame.pushed.length - 1; i >= 0; i--) stacks.get(frame.pushed[i]).pop();
      frames.pop();
    }
  };
  renameReachable(cfg.entryBlockId);

  const unreachable = deterministicTraversal(cfg, { signal: options.signal, budget: { maxWorkItems: limit(options, 'maxWorkItems') } }).filter((blockId) => !reachable.has(blockId));
  for (const blockId of unreachable) {
    tick();
    const local = new Map();
    const neededVariantKeys = new Set(model.eventsByBlock.get(blockId).map((event) => event.variant.key));
    for (const successorId of uniqueSuccessorsByBlock.get(blockId)) {
      for (const [variantKey] of sortedPhiEntriesByBlock.get(successorId)) neededVariantKeys.add(variantKey);
    }
    for (const variantKey of [...neededVariantKeys].sort()) {
      const variant = model.variantBySemanticKey.get(variantKey);
      const undef = unreachableUndefDefinition(ir, irBlocks.get(blockId), variant);
      addDefinition(undef);
      local.set(variant.key, undef.valueId);
    }
    for (const event of model.eventsByBlock.get(blockId)) {
      tick();
      if (event.kind === 'read') {
        const current = local.get(event.variant.key);
        const id = useId(ir.functionId, event.node.id, event.variant.key, event.sourceSemanticValueId, useOrdinal++);
        const sourceValue = event.sourceSemanticValueId == null ? null : model.values.get(event.sourceSemanticValueId);
        const origin = transformOrigin(safeOrigin(event.node.origin, sourceValue?.origin), {
          ruleId: 'rename-use', proofKind: 'unreachable-local-renaming',
          consumedEntityIds: [event.node.id, ...(event.sourceSemanticValueId ? [event.sourceSemanticValueId] : [])],
          producedEntityIds: [id], preconditions: [{ variableKey: event.variant.key, reachingValueId: current }],
        });
        addUse({
          useId: id, valueId: current, blockId, sourceEntityId: event.node.id, origin,
          proof: variableProof(event.variant, {
            kind: 'renamed-use', sourceSemanticValueId: event.sourceSemanticValueId,
            sourceSemanticEntityId: event.node.id, transform: { ruleId: 'rename-use', proofKind: 'unreachable-local-renaming' },
          }),
        });
      } else {
        const definition = writeDefinition(ir, event, model.values);
        addDefinition(definition);
        local.set(event.variant.key, definition.valueId);
      }
    }
    for (const successorId of uniqueSuccessorsByBlock.get(blockId)) {
      for (const [variantKey, phi] of sortedPhiEntriesByBlock.get(successorId)) {
        addPhiIncoming(phi, blockId, local.get(variantKey));
      }
    }
  }

  const phiDefinitions = definitions.filter((definition) => definition.kind === 'phi');
  const phiOrigins = resolvePhiOrigins(phiDefinitions, definitionByValue, irBlocks, tick);
  const finalizedDefinitions = definitions.map((definition) => definition.kind === 'phi'
    ? finalizePhi(definition, phiOrigins.get(definition.valueId))
    : definition);
  const finalizedByValue = new Map(finalizedDefinitions.map((definition) => [definition.valueId, definition]));
  for (const definition of finalizedDefinitions) {
    if (definition.kind !== 'phi') continue;
    const expected = semanticSsaPhiPredecessors(cfg, definition.blockId);
    const actual = definition.incoming.map((item) => item.predecessorBlockId).sort();
    if (stableStringify(expected) !== stableStringify(actual)) fail('semantic-ssa-phi-predecessor-set-incomplete');
    for (const incoming of definition.incoming) if (!finalizedByValue.has(incoming.valueId)) fail('semantic-ssa-dangling-phi-value-id');
  }

  return createSemanticSsaContract({ functionId: ir.functionId, definitions: finalizedDefinitions, uses }, {
    cfg,
    signal: options.signal,
    budget: {
      maxDefinitions: limit(options, 'maxDefinitions'),
      maxUses: limit(options, 'maxUses'),
      maxLinks: limit(options, 'maxLinks'),
    },
  });
}

export const buildScalarSsa = buildSemanticSsa;
