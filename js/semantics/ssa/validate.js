import { stableStringify } from '../../core/identity/index.js';
import { createSemanticCfg, dominatesBlock } from '../cfg/index.js';
import { createSemanticIrFunction, isCanonicalSemanticIrProducerArtifact } from '../ir/function.js';
import { isCanonicalSemanticSsaProducerArtifact } from './build.js';
import {
  analyzeSemanticSsaDominance,
  createSemanticSsaContract,
  semanticSsaVirtualEntryPredecessor,
} from './contract.js';

const DEFAULT_MAX_WORK_ITEMS = 4194304;
const ORDINARY_DEFINITION_KIND = 'definition';
// Cache validated (ssa, ir, cfg) triples for deeply frozen canonical producer
// artifacts when no custom budget or sub-options are supplied.
const validatedCanonicalSsaCache = new WeakMap();

function fail(code) { throw new TypeError(code); }
function positiveInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) fail(code);
  return value;
}
function maxWorkItems(options) {
  return options?.budget?.maxWorkItems == null ? DEFAULT_MAX_WORK_ITEMS : positiveInteger(options.budget.maxWorkItems, 'semantic-ssa-invalid-budget-maxWorkItems');
}
function workCounter(options) {
  let used = 0;
  const maximum = maxWorkItems(options);
  return () => {
    assertNotAborted(options);
    if (++used > maximum) fail('semantic-ssa-budget-exceeded-maxWorkItems');
  };
}
function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('semantic-ssa-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}
function originHasContent(origin) {
  return origin && (origin.byteRanges?.length || origin.virtualRanges?.length || origin.instructionIds?.length
    || origin.operationIds?.length || origin.sourceLocations?.length || origin.parentEntityIds?.length || origin.transforms?.length);
}
function hasProducedTransform(entity, producedId) {
  return entity.origin?.transforms?.some((transform) => transform.passId === 'semantic-ssa'
    && transform.producedEntityIds.includes(producedId));
}
function originStrings(origin, key, cache) {
  if (origin == null || typeof origin !== 'object') return [];
  let byKey = cache.get(origin);
  if (byKey == null) { byKey = new Map(); cache.set(origin, byKey); }
  if (byKey.has(key)) return byKey.get(key);
  const strings = (origin[key] ?? []).map((item) => stableStringify(item));
  byKey.set(key, strings);
  return strings;
}
const PRIMITIVE_STRING_ORIGIN_KEYS = new Set(['instructionIds', 'operationIds', 'parentEntityIds']);
function isStringList(value) {
  if (value == null) return true;
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) if (typeof value[i] !== 'string') return false;
  return true;
}
function originContains(container, required, stringCache, setCache) {
  if (container === required) return true;
  for (const key of ['byteRanges', 'virtualRanges', 'instructionIds', 'operationIds', 'sourceLocations', 'parentEntityIds']) {
    if (PRIMITIVE_STRING_ORIGIN_KEYS.has(key)) {
      const containerList = container && typeof container === 'object' ? container[key] : null;
      const requiredList = required && typeof required === 'object' ? required[key] : null;
      if (isStringList(containerList) && isStringList(requiredList)) {
        if (!requiredList || requiredList.length === 0) continue;
        if (!containerList || containerList.length === 0) return false;
        let byKey = setCache.get(container);
        if (byKey == null) { byKey = new Map(); setCache.set(container, byKey); }
        const rawKey = 'raw:' + key;
        let haveRaw = byKey.get(rawKey);
        if (haveRaw == null) {
          haveRaw = new Set(containerList);
          byKey.set(rawKey, haveRaw);
        }
        for (let i = 0; i < requiredList.length; i += 1) if (!haveRaw.has(requiredList[i])) return false;
        continue;
      }
    }
    let byKey = container && typeof container === 'object' ? setCache.get(container) : null;
    if (byKey == null && container && typeof container === 'object') {
      byKey = new Map();
      setCache.set(container, byKey);
    }
    let have = byKey?.get(key);
    if (have == null) {
      have = new Set(originStrings(container, key, stringCache));
      byKey?.set(key, have);
    }
    for (const text of originStrings(required, key, stringCache)) if (!have.has(text)) return false;
  }
  return true;
}
function stringArraysEqual(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}
function blockSetEqual(ir, cfg) {
  return stringArraysEqual(ir.blocks.map((block) => block.id).sort(), cfg.blocks.map((block) => block.id).sort());
}
const CONTROL_PROJECTION_KINDS = new Set(['branch', 'conditional-branch', 'switch', 'return', 'trap', 'unknown-control-effect', 'incomplete']);
const UNKNOWN_CONTROL_EDGE_KINDS = new Set(['indirect-candidate', 'unknown']);
// Block-level conditional labels that may legitimately accompany a partial
// control projection only when they resolve to a target the node still names.
const CONDITIONAL_EDGE_KINDS = new Set(['conditional-true', 'conditional-false', 'fallthrough']);

function isControlProjectionNode(node) {
  return CONTROL_PROJECTION_KINDS.has(node?.kind)
    && (node.kind !== 'incomplete' || node.unknown?.categories?.includes('control'));
}

function controlProjectionNode(block, nodesById) {
  let control = null;
  for (const nodeId of block.nodeIds) {
    const node = nodesById.get(nodeId);
    if (isControlProjectionNode(node)) control = node;
  }
  return control;
}

function projectionEdgeKey(to, kind) { return `${to}\u0000${kind}`; }
function sortedProjectionEdges(edges) {
  return [...new Set(edges.map((edge) => projectionEdgeKey(edge.to, edge.kind)))].sort();
}

function projectedControlEdges(node) {
  if (node.kind === 'branch') return node.targets.map((to) => ({ to, kind: 'branch' }));
  if (node.kind === 'conditional-branch') {
    const arms = node.targets.map((to, index) => ({ to, kind: index === 0 ? 'conditional-true' : 'conditional-false' }));
    // Converging arms (taken === fallthrough) keep conditional identity in the
    // node while contributing one successor to the CFG (#865), matching the
    // successor-set dedupe in the integration CFG assembly.
    if (arms.length === 2 && arms[0].to === arms[1].to) return [arms[0]];
    return arms;
  }
  if (node.kind === 'switch') return node.targets.map((to) => ({ to, kind: 'switch-case' }));
  if (node.kind === 'unknown-control-effect' || node.kind === 'incomplete') {
    const kind = node.attributes?.indirectControl?.targetState === 'candidate' ? 'indirect-candidate' : 'unknown';
    return node.targets.map((to) => ({ to, kind }));
  }
  return [];
}

function validateControlProjection(ir, cfg) {
  const nodesById = new Map(ir.nodes.map((node) => [node.id, node]));
  const cfgById = new Map(cfg.blocks.map((block) => [block.id, block]));
  for (const irBlock of ir.blocks) {
    const node = controlProjectionNode(irBlock, nodesById);
    if (!node) continue;
    const cfgBlock = cfgById.get(irBlock.id);
    const successors = cfgBlock.successors;
    if (node.kind === 'unknown-control-effect' || node.kind === 'incomplete') {
      // A partial control projection publishes `unknown`/`indirect-candidate`
      // edges for every target it can still name. Block-level conditional
      // labels may accompany them only when they resolve to one of those
      // declared targets; any other exact edge is unexplained and fails
      // closed (#8922).
      const declared = new Set(node.targets);
      const expected = sortedProjectionEdges(projectedControlEdges(node));
      const actual = sortedProjectionEdges(successors);
      const unexplained = successors.some((edge) => (
        !UNKNOWN_CONTROL_EDGE_KINDS.has(edge.kind)
        && !(CONDITIONAL_EDGE_KINDS.has(edge.kind) && declared.has(edge.to))
      ));
      const unpublished = expected.some((key) => !actual.includes(key));
      if (unexplained || unpublished) fail('semantic-ssa-control-flow-mismatch');
      continue;
    }
    if (node.kind === 'switch') {
      const expectedTargets = [...new Set(node.targets)].sort();
      const actualTargets = [...new Set(successors.map((edge) => edge.to))].sort();
      if (!stringArraysEqual(expectedTargets, actualTargets)
        || successors.some((edge) => !['switch-case', 'switch-default'].includes(edge.kind))) {
        fail('semantic-ssa-control-flow-mismatch');
      }
      continue;
    }
    if (node.kind === 'branch' && node.targets.length === 1
      && successors.length > 0
      && successors.every((edge) => edge.to === node.targets[0]
        && ['branch', 'conditional-true', 'conditional-false', 'fallthrough'].includes(edge.kind))) {
      // A conditional whose taken and fallthrough destinations are identical
      // is normalized to an unconditional branch; its CFG may still retain the
      // two source edge labels while preserving the same sole successor.
      continue;
    }
    if (node.kind === 'conditional-branch' && node.targets.length === 1) {
      const target = node.targets[0];
      if (successors.length === 0 || successors.some((edge) => edge.to !== target
        || !['conditional-true', 'conditional-false', 'fallthrough'].includes(edge.kind))) {
        fail('semantic-ssa-control-flow-mismatch');
      }
      continue;
    }
    const comparableSuccessors = node.kind === 'conditional-branch'
      ? successors.filter((edge) => edge.kind !== 'fallthrough')
      : successors;
    if (node.kind === 'conditional-branch'
      && successors.some((edge) => edge.kind === 'fallthrough' && !node.targets.includes(edge.to))) {
      fail('semantic-ssa-control-flow-mismatch');
    }
    if (!stringArraysEqual(sortedProjectionEdges(projectedControlEdges(node)), sortedProjectionEdges(comparableSuccessors))) {
      fail('semantic-ssa-control-flow-mismatch');
    }
  }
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

function computeExpectedPhiBlocks(definitions, dominance, reachable, tick) {
  const defBlocks = new Set(definitions
    .filter((definition) => definition.kind !== 'phi'
      && !['entry-seed', 'implicit-undef'].includes(definition.proof?.kind)
      && definition.blockId != null
      && reachable.has(definition.blockId))
    .map((definition) => definition.blockId));
  const expected = new Set();
  const defs = [...defBlocks].sort();
  const queued = new Set(defs);
  const pending = createLexicalMinPriorityQueue(defs);
  while (pending.size) {
    tick();
    const blockId = pending.pop();
    for (const frontierId of dominance.dominanceFrontier[blockId] ?? []) {
      tick();
      if (!reachable.has(frontierId) || expected.has(frontierId)) continue;
      expected.add(frontierId);
      if (!defBlocks.has(frontierId) && !queued.has(frontierId)) {
        queued.add(frontierId);
        pending.push(frontierId);
      }
    }
  }
  return expected;
}

export function validateSemanticSsa(ssaInput, irInput, cfgInput, options = {}) {
  assertNotAborted(options);
  const canFastPath = isCanonicalSemanticSsaProducerArtifact(ssaInput)
    && Object.isFrozen(ssaInput)
    && isCanonicalSemanticIrProducerArtifact(irInput)
    && Object.isFrozen(irInput)
    && cfgInput != null && typeof cfgInput === 'object' && Object.isFrozen(cfgInput)
    && Array.isArray(cfgInput.blocks) && Object.isFrozen(cfgInput.blocks)
    && cfgInput.blocks.every((block) => block != null && typeof block === 'object' && Object.isFrozen(block))
    && options.budget == null
    && options.irOptions == null
    && options.cfgOptions == null
    && options.dominanceOptions == null;
  if (canFastPath && validatedCanonicalSsaCache.get(ssaInput)?.get(irInput)?.has(cfgInput)) {
    return ssaInput;
  }
  const tick = workCounter(options);
  const ir = isCanonicalSemanticIrProducerArtifact(irInput) && options.irOptions == null
    ? irInput
    : createSemanticIrFunction(irInput, { signal: options.signal, ...(options.irOptions ?? {}) });
  const cfg = createSemanticCfg(cfgInput, { signal: options.signal, ...(options.cfgOptions ?? {}) });
  if (ir.functionId !== cfg.functionId) fail('semantic-ssa-function-mismatch');
  if (ir.entryBlockId !== cfg.entryBlockId) fail('semantic-ssa-entry-block-mismatch');
  if (!blockSetEqual(ir, cfg)) fail('semantic-ssa-block-set-mismatch');
  validateControlProjection(ir, cfg);
  const entry = cfg.blocks.find((block) => block.id === cfg.entryBlockId);
  if (!ssaInput || typeof ssaInput !== 'object' || Array.isArray(ssaInput)) fail('semantic-ssa-invalid-contract');
  const ssa = isCanonicalSemanticSsaProducerArtifact(ssaInput)
    && options.budget == null
    && options.cfgOptions == null
    ? ssaInput
    : createSemanticSsaContract({
      contractVersion: ssaInput.contractVersion,
      functionId: ssaInput.functionId,
      definitions: ssaInput.definitions,
      uses: ssaInput.uses,
    }, { cfg, signal: options.signal, budget: options.budget });
  if (ssa.functionId !== ir.functionId) fail('semantic-ssa-function-mismatch');

  const dominance = analyzeSemanticSsaDominance(cfg, { signal: options.signal, budget: { maxWorkItems: maxWorkItems(options) }, ...(options.dominanceOptions ?? {}) });
  const cfgById = new Map(cfg.blocks.map((block) => [block.id, block]));
  const irByBlock = new Map(ir.blocks.map((block) => [block.id, block]));
  let cachedVirtualEntryPredecessor;
  let hasCachedVirtualEntryPredecessor = false;
  const virtualEntryPredecessor = () => {
    if (!hasCachedVirtualEntryPredecessor) {
      cachedVirtualEntryPredecessor = semanticSsaVirtualEntryPredecessor(cfg);
      hasCachedVirtualEntryPredecessor = true;
    }
    return cachedVirtualEntryPredecessor;
  };
  const hasDominator = (blockId, candidate) => dominatesBlock(dominance, candidate, blockId);
  const machineTypeKeyCache = new WeakMap();
  const machineTypeKey = (type) => {
    const value = type ?? null;
    if (value == null) return 'null';
    if (typeof value === 'object') {
      let key = machineTypeKeyCache.get(value);
      if (key === undefined) {
        key = stableStringify(value);
        machineTypeKeyCache.set(value, key);
      }
      return key;
    }
    return stableStringify(value);
  };
  const sameMachineType = (left, right) => {
    const a = left ?? null;
    const b = right ?? null;
    if (a === b) return true;
    if (a == null || b == null) return false;
    return machineTypeKey(a) === machineTypeKey(b);
  };
  const phiPredecessorCache = new Map();
  const phiPredecessors = (blockId) => {
    if (phiPredecessorCache.has(blockId)) return phiPredecessorCache.get(blockId);
    const block = cfgById.get(blockId);
    const predecessors = block ? block.predecessors.slice() : [];
    if (blockId === cfg.entryBlockId && predecessors.length > 0) predecessors.push(virtualEntryPredecessor());
    predecessors.sort();
    phiPredecessorCache.set(blockId, predecessors);
    return predecessors;
  };
  const nodePosition = new Map();
  for (const block of ir.blocks) for (let index = 0; index < block.nodeIds.length; index++) { tick(); nodePosition.set(block.nodeIds[index], { blockId: block.id, index }); }
  const definitionByValue = new Map(ssa.definitions.map((definition) => [definition.valueId, definition]));
  // Phi validation compares the same origin objects repeatedly across incoming
  // edges. Cache only within this synchronous validation call so mutations
  // between validations are still observed exactly as before.
  const originStringCache = new WeakMap();
  const originSetCache = new WeakMap();

  for (const definition of ssa.definitions) {
    tick();
    if (!originHasContent(definition.origin)) fail('semantic-ssa-empty-definition-origin');
    if (!definition.proof || definition.proof.passId !== 'semantic-ssa' || !Object.hasOwn(definition.proof, 'machineType')) fail('semantic-ssa-definition-proof-required');
    if (!hasProducedTransform(definition, definition.valueId)) fail('semantic-ssa-definition-transform-required');
    if (definition.kind === ORDINARY_DEFINITION_KIND) {
      if (definition.blockId == null) fail('semantic-ssa-definition-block-required');
      const sourceDefinitionNodeId = definition.proof.sourceDefinitionNodeId ?? definition.sourceEntityId;
      if (sourceDefinitionNodeId == null) fail('semantic-ssa-definition-source-node-required');
      const sourceDefinitionPosition = nodePosition.get(sourceDefinitionNodeId);
      if (!sourceDefinitionPosition) fail('semantic-ssa-definition-source-node-not-in-ir');
      if (sourceDefinitionPosition.blockId !== definition.blockId) fail('semantic-ssa-definition-source-block-mismatch');
    }
    if (definition.kind === 'phi') {
      if (!definition.origin.parentEntityIds.includes(definition.blockId)) fail('semantic-ssa-phi-merge-origin-required');
      for (const incoming of definition.incoming) {
        tick();
        const incomingDef = definitionByValue.get(incoming.valueId);
        if (!incomingDef) fail('semantic-ssa-dangling-phi-value-id');
        if (!sameMachineType(incomingDef.proof?.machineType, definition.proof.machineType)) fail('semantic-ssa-phi-type-mismatch');
        if (!originContains(definition.origin, incomingDef.origin, originStringCache, originSetCache)) fail('semantic-ssa-phi-origin-incomplete');
        const predecessor = incoming.predecessorBlockId;
        if (definition.blockId === cfg.entryBlockId
          && entry.predecessors.length > 0
          && predecessor === virtualEntryPredecessor()) {
          if (!['entry-seed', 'implicit-undef'].includes(incomingDef.proof?.kind)) fail('semantic-ssa-entry-phi-seed-required');
          if (incomingDef.blockId !== cfg.entryBlockId) fail('semantic-ssa-entry-phi-seed-block-mismatch');
          continue;
        }
        if (incomingDef.blockId == null || !hasDominator(predecessor, incomingDef.blockId)) {
          fail('semantic-ssa-phi-incoming-not-dominating-predecessor');
        }
      }
    }
  }

  const irNodeById = new Map(ir.nodes.map((node) => [node.id, node]));
  const defsByVarAndBlock = new Map();
  for (const def of ssa.definitions) {
    if (!def.variableKey || def.blockId == null) continue;
    let byBlock = defsByVarAndBlock.get(def.variableKey);
    if (!byBlock) {
      byBlock = new Map();
      defsByVarAndBlock.set(def.variableKey, byBlock);
    }
    let list = byBlock.get(def.blockId);
    if (!list) {
      list = [];
      byBlock.set(def.blockId, list);
    }
    const isPhi = def.kind === 'phi';
    const isSeed = def.kind === 'entry' || def.kind === 'undef';
    const pos = (!isPhi && !isSeed)
      ? nodePosition.get(def.proof?.sourceDefinitionNodeId ?? def.sourceEntityId) ?? null
      : null;
    list.push({ def, isPhi, isSeed, posIndex: pos ? pos.index : null });
  }

  const useCountBySourceNode = new Map();
  for (const use of ssa.uses) {
    tick();
    if (!originHasContent(use.origin)) fail('semantic-ssa-empty-use-origin');
    if (!use.proof || use.proof.passId !== 'semantic-ssa' || !Object.hasOwn(use.proof, 'machineType')) fail('semantic-ssa-use-proof-required');
    if (!hasProducedTransform(use, use.useId)) fail('semantic-ssa-use-transform-required');
    const usePosition = nodePosition.get(use.sourceEntityId);
    if (!usePosition) fail('semantic-ssa-use-source-node-not-in-ir');
    if (use.blockId != null && usePosition.blockId !== use.blockId) fail('semantic-ssa-use-source-block-mismatch');
    const definition = definitionByValue.get(use.valueId);
    if (!definition) fail('semantic-ssa-dangling-value-id');
    if (!sameMachineType(definition.proof?.machineType, use.proof.machineType)) fail('semantic-ssa-use-type-mismatch');
    const irNode = irNodeById.get(use.sourceEntityId);
    if (use.proof?.variableIdentity != null && definition.proof?.variableIdentity != null
        && stableStringify(use.proof.variableIdentity) !== stableStringify(definition.proof.variableIdentity)) {
      fail('semantic-ssa-use-variable-mismatch');
    }
    if (irNode?.kind === 'state-read' && irNode.variable?.key != null) {
      const defVarKey = definition.proof?.variableIdentity?.key ?? definition.variableKey;
      if (defVarKey != null && defVarKey !== irNode.variable.key && !String(defVarKey).startsWith(`${irNode.variable.key}::`)) {
        fail('semantic-ssa-use-variable-mismatch');
      }
    }
    if (definition.blockId == null || use.blockId == null || !hasDominator(use.blockId, definition.blockId)) {
      fail('semantic-ssa-definition-does-not-dominate-use');
    }
    const defIsPhi = definition.kind === 'phi';
    const defIsSeed = definition.kind === 'entry' || definition.kind === 'undef';
    const defPos = (!defIsPhi && !defIsSeed)
      ? nodePosition.get(definition.proof?.sourceDefinitionNodeId ?? definition.sourceEntityId) ?? null
      : null;
    if (definition.blockId === use.blockId && !defIsPhi && !defIsSeed) {
      if (defPos && defPos.blockId === usePosition.blockId && defPos.index >= usePosition.index) fail('semantic-ssa-definition-after-use');
    }
    if (definition.variableKey != null) {
      const varBlocks = defsByVarAndBlock.get(definition.variableKey);
      if (varBlocks) {
        const sameBlockDefs = varBlocks.get(use.blockId) ?? [];
        for (const other of sameBlockDefs) {
          if (other.def.valueId === definition.valueId) continue;
          if (other.isPhi && definition.blockId !== use.blockId) {
            fail('semantic-ssa-stale-reaching-definition');
          }
          if (!other.isPhi && !other.isSeed && other.posIndex != null && other.posIndex < usePosition.index) {
            if (definition.blockId !== use.blockId || defIsPhi || defIsSeed) {
              fail('semantic-ssa-stale-reaching-definition');
            } else if (defPos && defPos.index < other.posIndex) {
              fail('semantic-ssa-stale-reaching-definition');
            }
          }
        }
        if (definition.blockId !== use.blockId) {
          const defBlockDefs = varBlocks.get(definition.blockId) ?? [];
          for (const other of defBlockDefs) {
            if (other.def.valueId === definition.valueId) continue;
            if (!other.isPhi && !other.isSeed && other.posIndex != null) {
              if (defIsPhi || defIsSeed || (defPos && defPos.index < other.posIndex)) {
                fail('semantic-ssa-stale-reaching-definition');
              }
            }
          }
          let cur = dominance.immediateDominators[use.blockId];
          while (cur != null && cur !== definition.blockId) {
            tick();
            const curDefs = varBlocks.get(cur);
            if (curDefs && curDefs.some((d) => !d.isSeed)) {
              fail('semantic-ssa-stale-reaching-definition');
            }
            cur = dominance.immediateDominators[cur];
          }
        }
      }
    }
    useCountBySourceNode.set(use.sourceEntityId, (useCountBySourceNode.get(use.sourceEntityId) ?? 0) + 1);
  }

  for (const node of ir.nodes) {
    tick();
    let expectedUses = 0;
    if (node.kind === 'state-read') {
      expectedUses = Math.max(1, Array.isArray(node.outputs) ? node.outputs.length : 0);
    } else if (node.kind === 'call' || node.kind === 'intrinsic') {
      const summary = node.kind === 'call' ? node.call : node.intrinsic;
      expectedUses = Array.isArray(summary?.stateReads) ? summary.stateReads.length : 0;
    }
    if (expectedUses > 0 && (useCountBySourceNode.get(node.id) ?? 0) < expectedUses) {
      fail('semantic-ssa-missing-use');
    }
  }

  const definitionsByVariableKey = new Map();
  for (const definition of ssa.definitions) {
    if (!definition.variableKey) continue;
    const group = definitionsByVariableKey.get(definition.variableKey);
    if (group) group.push(definition);
    else definitionsByVariableKey.set(definition.variableKey, [definition]);
  }
  const variableKeys = [...definitionsByVariableKey.keys()].sort();
  const reachable = new Set(dominance.reachable);
  for (const variableKey of variableKeys) {
    tick();
    const variableDefinitions = definitionsByVariableKey.get(variableKey);
    const expected = [...computeExpectedPhiBlocks(variableDefinitions, dominance, reachable, tick)].sort();
    const actual = variableDefinitions.filter((definition) => definition.kind === 'phi').map((definition) => definition.blockId).sort();
    if (!stringArraysEqual(expected, actual)) fail('semantic-ssa-phi-placement-mismatch');
    const typeKeys = new Set(variableDefinitions.map((definition) => machineTypeKey(definition.proof?.machineType)));
    if (typeKeys.size > 1) fail('semantic-ssa-variable-type-collision');
  }

  for (const definition of ssa.definitions.filter((item) => item.kind === 'phi')) {
    tick();
    const predecessors = phiPredecessors(definition.blockId);
    const incoming = definition.incoming.map((item) => item.predecessorBlockId).sort();
    if (!stringArraysEqual(predecessors, incoming)) fail('semantic-ssa-phi-predecessor-set-incomplete');
    if (!irByBlock.has(definition.blockId)) fail('semantic-ssa-phi-block-not-in-ir');
  }
  if (canFastPath && ssa === ssaInput && ir === irInput && cfg === cfgInput) {
    let byIr = validatedCanonicalSsaCache.get(ssaInput);
    if (!byIr) { byIr = new WeakMap(); validatedCanonicalSsaCache.set(ssaInput, byIr); }
    let byCfg = byIr.get(irInput);
    if (!byCfg) { byCfg = new WeakSet(); byIr.set(irInput, byCfg); }
    byCfg.add(cfgInput);
  }
  return ssa;
}

export const assertSemanticSsaValid = validateSemanticSsa;
