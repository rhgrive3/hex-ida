/**
 * js/symbolic/translate/slice.js
 *
 * Backward dependency slicing scaffolding for Semantic IR / SSA.
 * Traverses SSA definitions, phi incoming values, and loads within bounded depth.
 * Tracks cycles and generates explicit assumptions when bounds are reached.
 */

import { OP } from '../../ir-base.js';
import {
  createAssumption,
  createCompleteness,
  ASSUMPTION_TRUST,
  COMPLETENESS_STATUS,
} from './support-matrix.js';
import {
  canonicalMemoryForwardingContextForLoad,
  isCanonicalExactMemoryForwarding,
} from '../../semantics/memoryssa/queries.js';

function canonicalDefinitionIds(load) {
  if (!isCanonicalExactMemoryForwarding(load?.memoryForwarding,
    canonicalMemoryForwardingContextForLoad(load?.memoryForwarding, load,
      load?.memoryForwardingContext ?? load?.extra?.memoryForwardingContext))) return new Set();
  return new Set((load.memoryForwarding.contributingDefinitionIds || []).map(String));
}

function buildStoreIndex(ir) {
  const index = new Map();
  for (const candidate of ir?.instructions || []) {
    if (candidate?.op !== OP.STORE) continue;
    const ids = [
      candidate.memDef?.definitionId,
      ...(candidate.memDefs || []).map((item) => item?.definitionId),
      candidate.extra?.memoryDefinitionId,
    ].filter((id) => id != null).map(String);
    for (const id of ids) {
      let list = index.get(id);
      if (!list) { list = []; index.set(id, list); }
      list.push(candidate);
    }
  }
  return index;
}

function canonicalStoreInstructions(load, ir, storeIndex) {
  const definitionIds = canonicalDefinitionIds(load);
  if (!definitionIds.size || !ir) return [];
  const matched = new Set();
  for (const id of definitionIds) {
    for (const store of storeIndex.get(id) || []) matched.add(store);
  }
  return [...matched];
}

function readOnlySet(set) {
  const failMutate = () => { throw new TypeError('Cannot mutate frozen Set'); };
  Object.defineProperties(set, {
    add: { value: failMutate, writable: false, configurable: false },
    delete: { value: failMutate, writable: false, configurable: false },
    clear: { value: failMutate, writable: false, configurable: false },
  });
  return Object.freeze(set);
}

const MAX_SLICE_DEPTH = 256;

export function backwardDependencySlice(target, options = {}) {
  const ir = options.ir || null;
  const maxDepth = Number.isFinite(options.maxDepth)
    ? Math.max(0, Math.min(MAX_SLICE_DEPTH, Math.floor(options.maxDepth)))
    : 64;
  const fromBlock = options.fromBlock != null ? options.fromBlock : null;
  const storeIndex = ir ? buildStoreIndex(ir) : new Map();

  const reachedValues = new Set();
  const reachedInstructions = new Set();
  const reachedOrigins = new Set();
  const assumptions = [];
  let hasCycle = false;
  let hitDepthLimit = false;
  let unresolvedPhiPredecessor = false;
  let unresolvedMemoryLoad = false;

  const activeValues = new Set();
  const activeInstructions = new Set();
  const activeValueNodes = new WeakSet();
  const reachedValueNodes = new WeakSet();
  const activeInstructionNodes = new WeakSet();
  const reachedInstructionNodes = new WeakSet();

  function visitValue(val, depth) {
    if (!val) return;
    const valId = val.id != null ? String(val.id) : null;
    if (activeValueNodes.has(val) || (valId && activeValues.has(valId))) {
      hasCycle = true;
      assumptions.push(
        createAssumption({
          id: `cycle_assumption_${valId || 'anonymous'}`,
          kind: 'phi-cycle-unroll-boundary',
          statement: `SSA dependency graph contains cycle at value ${valId || '(anonymous)'}`,
          source: 'slice',
          originIds: val.origin != null ? [String(val.origin)] : [],
          trust: ASSUMPTION_TRUST.BOUNDED_UNROLL,
        })
      );
      return;
    }
    if (reachedValueNodes.has(val) || (valId && reachedValues.has(valId))) return;

    if (depth > maxDepth) {
      hitDepthLimit = true;
      assumptions.push(
        createAssumption({
          id: `depth_limit_${valId || depth}`,
          kind: 'slicing-depth-boundary',
          statement: `Backward slice reached depth limit ${maxDepth}`,
          source: 'slice',
          originIds: val?.origin != null ? [String(val.origin)] : [],
          trust: ASSUMPTION_TRUST.BOUNDED_UNROLL,
        })
      );
      return;
    }

    activeValueNodes.add(val);
    if (valId) {
      activeValues.add(valId);
    }
    if (val.origin != null) reachedOrigins.add(String(val.origin));

    if (val.def) {
      visitInstruction(val.def, depth + 1);
    }

    activeValueNodes.delete(val);
    reachedValueNodes.add(val);
    if (valId) {
      activeValues.delete(valId);
      reachedValues.add(valId);
    }
  }

  function visitInstruction(inst, depth) {
    if (!inst) return;
    const instId = inst.id != null ? String(inst.id) : null;
    if (activeInstructionNodes.has(inst) || (instId && activeInstructions.has(instId))) {
      hasCycle = true;
      return;
    }
    if (reachedInstructionNodes.has(inst) || (instId && reachedInstructions.has(instId))) return;

    if (depth > maxDepth) {
      hitDepthLimit = true;
      assumptions.push(
        createAssumption({
          id: `depth_limit_${instId || depth}`,
          kind: 'slicing-depth-boundary',
          statement: `Backward slice reached depth limit ${maxDepth}`,
          source: 'slice',
          originIds: inst?.origin != null ? [String(inst.origin)] : [],
          trust: ASSUMPTION_TRUST.BOUNDED_UNROLL,
        })
      );
      return;
    }

    activeInstructionNodes.add(inst);
    if (instId) activeInstructions.add(instId);
    if (inst.origin != null) reachedOrigins.add(String(inst.origin));
    if (inst.row != null) reachedOrigins.add(`row:${inst.row}`);

    // If PHI instruction and fromBlock is specified, filter incoming
    if (inst.op === OP.PHI && Array.isArray(inst.incoming)) {
      if (fromBlock != null) {
        const matches = inst.incoming.filter((inc) => inc && inc.from === fromBlock);
        if (matches.length === 1 && matches[0]?.value) {
          visitValue(matches[0].value, depth + 1);
        } else {
          // A predecessor selection is exact only when exactly one usable
          // incoming exists. Missing or duplicate predecessors are unresolved
          // control-flow evidence and must fail closed.
          unresolvedPhiPredecessor = true;
          const duplicate = matches.length > 1;
          assumptions.push(
            createAssumption({
              id: `${duplicate ? 'ambiguous' : 'missing'}_phi_predecessor_${instId || fromBlock}`,
              kind: duplicate ? 'ambiguous-phi-predecessor' : 'missing-phi-predecessor',
              statement: duplicate
                ? `PHI ${instId || '(anonymous)'} has ${matches.length} incoming values from predecessor ${String(fromBlock)}`
                : `PHI ${instId || '(anonymous)'} has no usable incoming from predecessor ${String(fromBlock)}`,
              source: 'slice',
              originIds: inst.origin != null ? [String(inst.origin)] : [],
              trust: /** @type {any} */ (ASSUMPTION_TRUST.QUERY_SCOPE),
            })
          );
        }
      } else {
        for (const inc of inst.incoming) {
          if (inc && inc.value) {
            visitValue(inc.value, depth + 1);
          }
        }
      }
    } else if (Array.isArray(inst.args)) {
      // Traverse instruction arguments
      for (const arg of inst.args) {
        const v = arg && typeof arg === 'object' && 'value' in arg ? arg.value : arg;
        if (v && typeof v === 'object' && (v.id != null || v.def || v.const != null || v.kind)) {
          visitValue(v, depth + 1);
        }
      }
    }

    if (inst.op === OP.SEL) {
      if (inst.conditionValue && typeof inst.conditionValue === 'object') {
        visitValue(inst.conditionValue, depth + 1);
      } else if (inst.cond && typeof inst.cond === 'object') {
        if (inst.cond.op != null) visitInstruction(inst.cond, depth + 1);
        else visitValue(inst.cond, depth + 1);
      }
    }

    // Traverse only stores named by the canonical capability. A structural
    // reachingStore link is intentionally ignored, including when no IR map
    // is supplied to resolve the canonical definition IDs.
    if (inst.op === OP.LOAD) {
      const stores = canonicalStoreInstructions(inst, ir, storeIndex);
      if (stores.length === 0) {
        unresolvedMemoryLoad = true;
        assumptions.push(
          createAssumption({
            id: `load:${instId || inst.row || 'unknown'}:unproven-memory-forwarding`,
            kind: 'unproven-memory-forwarding',
            statement: `Memory load ${instId || inst.row || 'unknown'} has no proven canonical reaching store`,
            source: 'slice',
            originIds: inst.origin != null ? [String(inst.origin)] : [],
            trust: ASSUMPTION_TRUST.QUERY_SCOPE,
          })
        );
      } else {
        for (const store of stores) {
          visitInstruction(store, depth + 1);
        }
      }
    }

    activeInstructionNodes.delete(inst);
    reachedInstructionNodes.add(inst);
    if (instId) {
      activeInstructions.delete(instId);
      reachedInstructions.add(instId);
    }
  }

  // Entry point
  if (target) {
    if (target.op != null) {
      visitInstruction(target, 0);
    } else if (target.id != null || target.kind != null || target.const != null) {
      visitValue(target, 0);
    }
  }

  const completeness = createCompleteness({
    translation: hitDepthLimit ? COMPLETENESS_STATUS.PARTIAL : COMPLETENESS_STATUS.COMPLETE,
    controlFlow: hasCycle || unresolvedPhiPredecessor ? COMPLETENESS_STATUS.PARTIAL : COMPLETENESS_STATUS.COMPLETE,
    memoryEffects: unresolvedMemoryLoad ? COMPLETENESS_STATUS.PARTIAL : COMPLETENESS_STATUS.COMPLETE,
    pathCoverage: COMPLETENESS_STATUS.COMPLETE,
    queryScope: unresolvedPhiPredecessor ? COMPLETENESS_STATUS.PARTIAL : COMPLETENESS_STATUS.COMPLETE,
  });

  return Object.freeze({
    values: readOnlySet(reachedValues),
    instructions: readOnlySet(reachedInstructions),
    origins: readOnlySet(reachedOrigins),
    hasCycle,
    hitDepthLimit,
    assumptions: Object.freeze(assumptions),
    completeness,
  });
}
