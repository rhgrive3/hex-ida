import { stableStringify } from '../../core/identity/index.js';
import { createSemanticCfg, dominatesBlock } from '../cfg/index.js';
import { createSemanticIrFunction, isCanonicalSemanticIrProducerArtifact } from '../ir/function.js';
import { isCanonicalSemanticSsaProducerArtifact } from './build.js';
import {
  analyzeSemanticSsaDominance,
  createSemanticSsaContract,
  functionLevelStateEvidenceMissing,
  semanticSsaUnknownStatePrefix,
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
    const successors = cfgBlock.successors.filter((edge) => edge.kind !== 'exception');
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
        && ['branch', 'conditional-true', 'conditional-false', 'fallthrough', 'leave'].includes(edge.kind))) {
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

function computeExpectedPhiBlocks(definitions, dominance, reachable, tick, entryBlockId = null) {
  const defBlocks = new Set(definitions
    .filter((definition) => definition.kind !== 'phi'
      && !(['entry-seed', 'implicit-undef'].includes(definition.proof?.kind) && definition.blockId === entryBlockId)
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

function isInitialDefinition(definition) {
  return definition.kind === 'entry' || definition.kind === 'undef'
    || (definition.kind === 'unknown' && (definition.proof.kind === 'entry-seed'
      || (definition.variableKey == null && definition.proof.kind === 'semantic-value-definition'
        && definition.proof.sourceDefinitionNodeId == null)));
}

// PR #9993 [437,438]: A1; A2; read(A1) passes dominance, but A1 was
// overwritten. Replay state definitions in dominator-tree order, restoring
// the prior binding at each subtree exit. Reads precede writes of the same
// call. tests/semantic-v2/ssa-build.test.mjs exercises all three locations.
function validateStateFlow(ir, ssa, dominance, nodePosition, definitionByValue, sameMachineType, tick) {
  const seeds = new Map(), phis = new Map(), writes = new Map(), observations = new Map();
  const beforeRead = new Map(), variants = new Map();
  let phiInputsByPredecessor;
  const types = new Map(ir.values.map(value => [value.id, value.machineType]));
  const add = (map, id, value) => {
    const list = map.get(id);
    if (list) list.push(value);
    else map.set(id, [value]);
  };
  const rawKey = def => def.proof.variableIdentity?.key ?? def.variableKey;
  for (const def of ssa.definitions) {
    tick();
    if (def.variableKey == null) continue;
    const key = rawKey(def);
    if (!variants.has(key)) variants.set(key, new Set());
    variants.get(key).add(def.variableKey);
    if (isInitialDefinition(def)) add(seeds, def.blockId, def);
    else if (def.kind === 'phi') {
      add(phis, def.blockId, def);
      phiInputsByPredecessor ??= new Map();
      for (const input of def.incoming) {
        tick();
        add(phiInputsByPredecessor, input.predecessorBlockId, input.valueId);
      }
    } else {
      const id = def.proof.sourceDefinitionNodeId ?? def.sourceEntityId;
      // Unlocated state effects materialize immediately before each read,
      // not after the read as an ordinary call's state writes would.
      if (def.proof.broadUnknown && !nodePosition.has(id)) add(beforeRead, id, def);
      else add(writes, id, def);
    }
  }
  for (const use of ssa.uses) {
    tick();
    const def = definitionByValue.get(use.valueId);
    if (def.variableKey != null) add(observations, use.sourceEntityId, { def, use });
  }
  const children = new Map();
  const stack = [];
  for (const block of ir.blocks) {
    tick();
    const parent = dominance.immediateDominators[block.id];
    if (parent == null) stack.push({ block });
    else add(children, parent, block);
  }
  const unlocated = functionLevelStateEvidenceMissing(ir);
  const unknownPrefix = beforeRead.size ? semanticSsaUnknownStatePrefix(nodePosition, tick) : null;
  const active = new Map();
  const nodes = new Map(ir.nodes.map(node => [node.id, node]));
  while (stack.length) {
    tick();
    const { block, restore } = stack.pop();
    if (restore) {
      for (const [key, value] of restore) {
        tick();
        if (value === undefined) active.delete(key);
        else active.set(key, value);
      }
      continue;
    }
    const old = new Map();
    const apply = defs => {
      for (const def of defs ?? []) {
        tick();
        if (!old.has(def.variableKey)) old.set(def.variableKey, active.get(def.variableKey));
        active.set(def.variableKey, def.valueId);
      }
    };
    apply(seeds.get(block.id));
    apply(phis.get(block.id));
    if (block.id === ir.entryBlockId) apply(beforeRead.get(unknownPrefix));
    for (const id of block.nodeIds) {
      tick();
      const node = nodes.get(id);
      const clobberId = beforeRead.size ? unknownPrefix + ':' + id : null;
      if (clobberId != null) apply(beforeRead.get(clobberId));
      const reads = observations.get(id) ?? [];
      const defs = writes.get(id) ?? [];
      for (const { def } of reads) {
        tick();
        if (active.get(def.variableKey) !== def.valueId) fail('semantic-ssa-stale-reaching-definition');
        // #9993: if r2's clobber is deleted, r1's value could appear
        // current. The IR still requires r2's own conservative definition.
        // tests/semantic-v2/ssa-build.test.mjs drops one and all clobbers.
        if (unlocated && (clobberId == null || def.kind !== 'unknown'
          || def.proof.broadUnknown !== true || def.sourceEntityId !== clobberId)) {
          fail('semantic-ssa-missing-read-clobber');
        }
      }
      if (node.kind === 'state-read' && node.outputs.length) {
        // Alias reads may accompany the primary read, but cannot replace it.
        const outputs = new Set();
        for (const { def, use } of reads) {
          tick();
          if (rawKey(def) !== node.variable.key) continue;
          const output = use.proof.sourceSemanticValueId;
          if (!sameMachineType(types.get(output), use.proof.machineType)) fail('semantic-ssa-use-type-mismatch');
          outputs.add(output);
        }
        for (const output of node.outputs) {
          tick();
          if (!outputs.has(output)) fail('semantic-ssa-missing-ir-use');
        }
      } else if (node.kind === 'state-write') {
        const input = node.inputs[0];
        const present = defs.some(def => {
          tick();
          return rawKey(def) === node.variable.key && def.proof.sourceSemanticValueId === input
            && sameMachineType(types.get(input), def.proof.machineType)
            && (node.completeness !== 'complete' || def.kind === ORDINARY_DEFINITION_KIND);
        });
        if (!present) fail('semantic-ssa-missing-ir-definition');
      } else if (node.kind === 'call' || node.kind === 'intrinsic' || node.kind === 'state-read') {
        // Untyped observations are deduplicated by variable AND type. A second
        // copy of one ref is not another use; a sibling variant is.
        const refs = node.kind === 'state-read' ? [node.variable] : node[node.kind].stateReads;
        const seen = new Map();
        for (const { def } of reads) {
          tick();
          const key = rawKey(def);
          if (!seen.has(key)) seen.set(key, new Set());
          seen.get(key).add(def.variableKey);
        }
        for (const ref of refs) {
          tick();
          if (!seen.has(ref.key) || seen.get(ref.key).size !== variants.get(ref.key).size) {
            fail('semantic-ssa-missing-ir-use');
          }
        }
      }
      apply(defs);
    }
    // #9993: a dominating incoming definition can be stale after the
    // predecessor's final write (including a loop body or detached block).
    // A virtual entry predecessor is not a real block and keeps its
    // separate entry-seed checks in validateSemanticSsa.
    const phiValues = phiInputsByPredecessor?.get(block.id);
    if (phiValues) {
      for (const valueId of phiValues) {
        tick();
        const incoming = definitionByValue.get(valueId); // Validated above by validateSemanticSsa.
        if (active.get(incoming.variableKey) !== valueId) fail('semantic-ssa-phi-stale-reaching-definition');
      }
    }
    stack.push({ restore: old });
    for (const child of children.get(block.id) ?? []) stack.push({ block: child });
  }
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
  const canonicalKeyCache = new WeakMap();
  const canonicalKey = (type) => {
    const value = type ?? null;
    if (value == null) return 'null';
    if (typeof value === 'object') {
      // Canonical bitvectors dominate typed state use/def links. A key for
      // precisely this two-field shape avoids JSON allocation per observation;
      // extra fields and nested types still compare via the canonical encoder.
      if (value.kind === 'bitvector' && Number.isSafeInteger(value.widthBits)
        && Object.hasOwn(value, 'kind') && Object.hasOwn(value, 'widthBits')
        && Object.keys(value).length === 2) return 'bits:' + value.widthBits;
      let key = canonicalKeyCache.get(value);
      if (key === undefined) {
        key = stableStringify(value);
        canonicalKeyCache.set(value, key);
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
    return canonicalKey(a) === canonicalKey(b);
  };
  const sameVariable = (a, b) => {
    if (a === b) return true;
    if (a == null || b == null) return a == null && b == null;
    // Most logical identities have just three primitive fields; preserve
    // exact comparison for physical identities and any future extensions.
    if (typeof a.key === 'string' && typeof a.kind === 'string' && typeof a.scope === 'string'
      && a.key === b.key && a.kind === b.kind && a.scope === b.scope
      && Object.keys(a).length === 3 && Object.keys(b).length === 3) return true;
    return canonicalKey(a) === canonicalKey(b);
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
    if (['entry-seed', 'implicit-undef'].includes(definition.proof?.kind) && definition.blockId !== cfg.entryBlockId) {
      fail('semantic-ssa-entry-seed-block-mismatch');
    }
    if (definition.kind === ORDINARY_DEFINITION_KIND) {
      if (definition.blockId == null) fail('semantic-ssa-definition-block-required');
      const sourceDefinitionNodeId = definition.proof.sourceDefinitionNodeId ?? definition.sourceEntityId;
      if (sourceDefinitionNodeId == null) fail('semantic-ssa-definition-source-node-required');
      const sourceDefinitionPosition = nodePosition.get(sourceDefinitionNodeId);
      if (!sourceDefinitionPosition) fail('semantic-ssa-definition-source-node-not-in-ir');
      if (sourceDefinitionPosition.blockId !== definition.blockId) fail('semantic-ssa-definition-source-block-mismatch');
    }
    if (definition.kind === 'phi') {
      if (definition.variableKey == null) fail('semantic-ssa-phi-variable-key-required');
      if (!definition.origin.parentEntityIds.includes(definition.blockId)) fail('semantic-ssa-phi-merge-origin-required');
      for (const incoming of definition.incoming) {
        tick();
        const incomingDef = definitionByValue.get(incoming.valueId);
        if (!incomingDef) fail('semantic-ssa-dangling-phi-value-id');
        if (incomingDef.variableKey !== definition.variableKey) fail('semantic-ssa-phi-variable-key-mismatch');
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
    if (!sameVariable(use.proof.variableIdentity, definition.proof.variableIdentity)) {
      fail('semantic-ssa-use-variable-mismatch');
    }
    if (!sameMachineType(definition.proof?.machineType, use.proof.machineType)) fail('semantic-ssa-use-type-mismatch');
    if (definition.blockId == null || use.blockId == null || !hasDominator(use.blockId, definition.blockId)) {
      fail('semantic-ssa-definition-does-not-dominate-use');
    }
    if (definition.blockId === use.blockId && definition.kind !== 'phi' && !isInitialDefinition(definition)) {
      const defPos = nodePosition.get(definition.proof?.sourceDefinitionNodeId ?? definition.sourceEntityId);
      if (defPos && defPos.blockId === usePosition.blockId && defPos.index >= usePosition.index) fail('semantic-ssa-definition-after-use');
    }
  }

  validateStateFlow(ir, ssa, dominance, nodePosition, definitionByValue, sameMachineType, tick);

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
    const expected = [...computeExpectedPhiBlocks(variableDefinitions, dominance, reachable, tick, cfg.entryBlockId)].sort();
    const actual = variableDefinitions.filter((definition) => definition.kind === 'phi').map((definition) => definition.blockId).sort();
    if (!stringArraysEqual(expected, actual)) fail('semantic-ssa-phi-placement-mismatch');
    const typeKeys = new Set(variableDefinitions.map((definition) => canonicalKey(definition.proof?.machineType)));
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
