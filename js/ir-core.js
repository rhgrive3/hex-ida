/*
 * Semantic IR public-core compatibility facade.
 *
 * Semantic IR v2 compatibility is the Phase 3 production default after the
 * completed shadow differential. Legacy ARM64 remains an explicit oracle mode;
 * there is still no catch-and-fallback path between the engines.
 */
import { recordFallback } from './core/wasm-telemetry.js';
export * from './architecture/compat/ir-core-arm64-aapcs64-v1.js';

import {
  buildIR as buildLegacyIR,
  OP as LEGACY_OP,
  VK as LEGACY_VK,
  MK as LEGACY_MK,
  stackPointerProvenanceOf as legacyStackPointerProvenanceOf,
} from './architecture/compat/ir-core-arm64-aapcs64-v1.js';
import { buildCfg, EDGE } from './cfg.js';
import { isLightweightIdentityActive, nextLightweightId, stableDigest } from './core/identity/index.js';
import {
  SEMANTIC_V2_MIGRATION_MODES,
  buildSemanticV2CompatibilityPipeline,
  projectedRegisterStateBindingCandidate,
  projectedRegisterStateBindingCandidates,
  projectedCanonicalStateObligations,
  projectedCanonicalFaultObligations,
  projectedReturnFaultBindingCandidate,
  projectedReturnFaultBindingCandidates,
} from './semantics/compat/index.js';
import {
  canonicalMemoryForwardingContextForLoad,
  isCanonicalExactMemoryForwarding,
} from './semantics/memoryssa/queries.js';
import { ARM64_ARCHITECTURE } from './targets/architecture/index.js';
// Import semanticAbiAdapter from the shared ABI registry rather than
// js/analysis/semantic-function-base.js to eliminate the ir-core -> analysis
// cycle (regression ID: lane2-ir-core-abi-adapter-cycle).
import { resolveABIPlugin, semanticAbiAdapter } from './targets/abi/index.js';
import { observeProjectedOperationData, projectedStateTransitionCandidates, projectedConstantTransitionCandidate,
  projectedMemoryOperandTransitionCandidate } from './semantics/compat/semantic-ir-v2-to-v1.js';
import { createProjectionIrObserver, PROJECTION_LIMITS } from './core/identity/live-data.js';

const facadeConstantTransitions = new WeakMap();
const expectedFacadeConstantTransitions = new WeakMap();
const facadeStateTransitions = new WeakMap();
const facadePreservedStateHistories = new WeakMap();
const expectedFacadePreservedState = new WeakMap();
const facadeLocationHistories = new WeakMap();
const expectedFacadeLocations = new WeakMap();
const facadeTypedResultHistories = new WeakMap();
const expectedFacadeTypedResults = new WeakMap();
const facadeStackEscapeHistories = new WeakMap();
const expectedFacadeStackEscapes = new WeakMap();
const facadeProjectedConstants = new WeakMap();
const facadeProjectedMemoryOperands = new WeakMap();
const facadeRegisterStateBindings = new WeakMap();
const facadeReturnFaultBindings = new WeakMap();
const irAbiAdapters = new WeakMap();

export function abiAdapterForIr(ir) {
  return ir && typeof ir === 'object' ? (irAbiAdapters.get(ir) ?? null) : null;
}

/** Canonical bundle membership only. No predicate is discharged by this API. */
export function prepareCanonicalReturnFaultBindings(projected, identity) {
  const unavailable = Object.freeze({ status:'unavailable' });
  const records = new Map(projectedReturnFaultBindingCandidates(projected).map(record => [record.source, record]));
  for (const [source, record] of facadeReturnFaultBindings.get(projected) ?? []) records.set(source, record);
  const obligations = projectedCanonicalFaultObligations(projected) ?? [];
  const nodes = new Set([...records.values()].map(record => record.canonicalNode));
  if (obligations.some(node => !nodes.has(node))) return unavailable;
  if (!records.size) return null;
  const contexts = [...new Set([...records.values()].map(record => record.context))];
  const contextCurrent = () => identity && contexts.every(context => Object.keys(context).every(key => identity[key] === context[key]));
  const checks = [...new Set([...records.values()].map(record => record.isCurrent))];
  const workItems = records.size * 16 + obligations.length * 2 + checks.reduce((sum, check) => sum + check.workItems, 0);
  if (!Number.isSafeInteger(workItems)) return unavailable;
  try { if (!contextCurrent()) return unavailable; } catch { return unavailable; }
  return Object.freeze({ status:'prepared', size:records.size, observationCount:checks.length, workItems,
    get:source => records.get(source) ?? null,
    isCurrent() {
      try { return contextCurrent() && checks.every(check => check())
        && [...records.values()].every(record => record.bindingCurrent()); }
      catch { return false; }
    } });
}

/** Local canonical register assignment only; not a fault or region proof. */
export function readCanonicalRegisterStateBinding(projected, instruction, identity) {
  const record = facadeRegisterStateBindings.get(projected)?.get(instruction)
    ?? projectedRegisterStateBindingCandidate(projected, instruction);
  try {
    if (!record || identity !== undefined && (!identity || !Object.keys(record.context).every(key => identity[key] === record.context[key]))) return null;
    return record.isCurrent() && record.bindingCurrent() ? record : null;
  }
  catch { return null; }
}

/** Issued assignment snapshot. Consumers must check isCurrent at each use
 * boundary; fetching a record is not a fresh graph/identity check. */
export function prepareCanonicalRegisterStateBindings(projected, identity) {
  const unavailable = Object.freeze({ status:'unavailable' });
  const records = new Map(projectedRegisterStateBindingCandidates(projected).map(record => [record.source, record]));
  for (const [source, record] of facadeRegisterStateBindings.get(projected) ?? []) records.set(source, record);
  const obligations = projectedCanonicalStateObligations(projected) ?? [];
  const boundNodes = new Set([...records.values()].map(record => record.canonicalNode));
  if (obligations.some(node => !boundNodes.has(node))) return unavailable;
  if (!records.size) return null;
  const contexts = [...new Set([...records.values()].map(record => record.context))];
  const contextCurrent = () => identity && contexts.every(context => Object.keys(context).every(key => identity[key] === context[key]));
  try { if (!contextCurrent()) return unavailable; }
  catch { return unavailable; }
  const checks = [...new Set([...records.values()].map(record => record.isCurrent))];
  const workItems = records.size * 16 + obligations.length * 2 + checks.reduce((sum, check) => sum + check.workItems, 0);
  if (!Number.isSafeInteger(workItems)) return unavailable;
  return Object.freeze({ status:'prepared', size:records.size, observationCount:checks.length, workItems,
    get:source => records.get(source) ?? null,
    isCurrent() {
      try { return contextCurrent() && checks.every(check => check())
        && [...records.values()].every(record => record.bindingCurrent()); }
      catch { return false; }
    } });
}
const canonicalComparisonCarrierBindings = new WeakMap();

const COMPARISON_CARRIER_MISSING = Symbol('comparison-carrier-missing');

function comparisonCarrierOwnData(value, key) {
  if (value == null || typeof value !== 'object') return COMPARISON_CARRIER_MISSING;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : COMPARISON_CARRIER_MISSING;
}

function comparisonCarrierConditionSignedness(condition) {
  if (['lt', 'le', 'gt', 'ge'].includes(condition)) return true;
  if (['lo', 'ls', 'hi', 'hs'].includes(condition)) return false;
  return null;
}

function comparisonCarrierConsumerRecord(projected, instruction, argumentIndex, carriedValueId, valuesById) {
  const op = comparisonCarrierOwnData(instruction, 'op');
  const args = comparisonCarrierOwnData(instruction, 'args');
  const extra = comparisonCarrierOwnData(instruction, 'extra');
  const conditionValue = comparisonCarrierOwnData(instruction, 'conditionValue');
  const conditionValueId = extra === COMPARISON_CARRIER_MISSING
    ? COMPARISON_CARRIER_MISSING : comparisonCarrierOwnData(extra, 'conditionValueId');
  const conditionCarrierValueId = extra === COMPARISON_CARRIER_MISSING
    ? COMPARISON_CARRIER_MISSING : comparisonCarrierOwnData(extra, 'conditionCarrierValueId');
  const conditionValueLegacyId = comparisonCarrierOwnData(conditionValue, 'id');
  const compat = comparisonCarrierOwnData(projected, 'compat');
  const semanticValueMap = compat === COMPARISON_CARRIER_MISSING ? COMPARISON_CARRIER_MISSING
    : comparisonCarrierOwnData(compat, 'semanticValueToLegacyValueId');
  const mappedConditionValueId = semanticValueMap === COMPARISON_CARRIER_MISSING
    ? COMPARISON_CARRIER_MISSING : comparisonCarrierOwnData(semanticValueMap, conditionValueId);
  const conditionIdentityMatches = Object.is(conditionValueLegacyId, conditionValueId)
    || Object.is(mappedConditionValueId, conditionValueLegacyId);
  const canonicalConditionValue = valuesById.get(conditionValueLegacyId);
  if (!Array.isArray(args) || extra === COMPARISON_CARRIER_MISSING || !extra
      || conditionValue === COMPARISON_CARRIER_MISSING || !conditionValue
      || conditionValueId === COMPARISON_CARRIER_MISSING || conditionValueId == null
      || canonicalConditionValue !== conditionValue || !conditionIdentityMatches
      || !Object.is(conditionCarrierValueId, carriedValueId)) return null;
  const isSelect = op === LEGACY_OP.SEL && argumentIndex === 2 && args.length === 3;
  const isBranch = op === LEGACY_OP.CBR && argumentIndex === 0 && args.length === 1;
  if (!isSelect && !isBranch) return null;
  const condition = comparisonCarrierOwnData(instruction, 'cond');
  return Object.freeze({
    kind: 'display-consumer',
    carriedValueId,
    producerInstructionId: null,
    sourceEntityId: null,
    role: isSelect ? 'select-condition-carrier' : 'branch-condition-carrier',
    argumentIndex,
    conditionValueId,
    condition: condition === COMPARISON_CARRIER_MISSING ? null : condition,
    signedness: condition === COMPARISON_CARRIER_MISSING ? null : comparisonCarrierConditionSignedness(condition),
  });
}

function comparisonCarrierIdentitySnapshot(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return null;
  const keys = Reflect.ownKeys(identity);
  const entries = [];
  for (const key of keys) {
    if (typeof key !== 'string') return null;
    const descriptor = Object.getOwnPropertyDescriptor(identity, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    entries.push([key, descriptor.value]);
  }
  return Object.freeze(entries);
}

function comparisonCarrierIdentityCurrent(identity, snapshot) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false;
  try {
    const keys = Reflect.ownKeys(identity);
    if (keys.length !== snapshot.length || keys.some(key => typeof key !== 'string')) return false;
    for (const [key, value] of snapshot) {
      const descriptor = Object.getOwnPropertyDescriptor(identity, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !Object.is(descriptor.value, value)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function comparisonCarrierInstructions(projected) {
  const direct = comparisonCarrierOwnData(projected, 'instructions');
  if (Array.isArray(direct)) return { instructions: direct, instructionRoot: direct };
  const blocks = comparisonCarrierOwnData(projected, 'blocks');
  if (!Array.isArray(blocks)) return null;
  const instructions = [];
  for (const block of blocks) {
    const insts = comparisonCarrierOwnData(block, 'insts');
    if (!Array.isArray(insts)) return null;
    instructions.push(...insts);
  }
  return { instructions, instructionRoot: blocks };
}

function comparisonCarrierProducer(projected, instruction, instructions, values, valuesById) {
  const extra = comparisonCarrierOwnData(instruction, 'extra');
  if (!extra || extra === COMPARISON_CARRIER_MISSING) return null;
  if (comparisonCarrierOwnData(extra, 'semanticComparisonCarrier') !== true
      || comparisonCarrierOwnData(extra, 'comparison') !== 'semantic-flag-result'
      || comparisonCarrierOwnData(extra, 'completeness') !== 'complete') return null;
  const sourceEntityId = comparisonCarrierOwnData(instruction, 'sourceEntityId');
  const semanticNodeId = comparisonCarrierOwnData(instruction, 'semanticNodeId');
  const instructionId = comparisonCarrierOwnData(instruction, 'id');
  const carried = comparisonCarrierOwnData(instruction, 'dst');
  if (typeof sourceEntityId !== 'string' || !sourceEntityId || semanticNodeId !== sourceEntityId
      || !Number.isSafeInteger(instructionId) || instructionId < 0
      || !carried || carried === COMPARISON_CARRIER_MISSING || typeof carried !== 'object'
      || !values.has(carried)) return null;
  const carriedValueId = comparisonCarrierOwnData(carried, 'id');
  if (!Number.isSafeInteger(carriedValueId) || carriedValueId < 0 || valuesById.get(carriedValueId) !== carried
      || comparisonCarrierOwnData(carried, 'bits') !== 1
      || comparisonCarrierOwnData(carried, 'compatDerived') !== 'comparison-carrier'
      || comparisonCarrierOwnData(carried, 'machineType') === COMPARISON_CARRIER_MISSING) return null;
  const machineType = comparisonCarrierOwnData(carried, 'machineType');
  if (!machineType || comparisonCarrierOwnData(machineType, 'kind') !== 'predicate'
      || comparisonCarrierOwnData(machineType, 'widthBits') !== 1
      || comparisonCarrierOwnData(carried, 'def') !== instruction
      || comparisonCarrierOwnData(carried, 'sourceEntityId') !== sourceEntityId
      || comparisonCarrierOwnData(carried, 'semanticValueId') != null
      || comparisonCarrierOwnData(carried, 'semanticSsaValueId') != null) return null;
  const compat = comparisonCarrierOwnData(projected, 'compat');
  const derived = compat === COMPARISON_CARRIER_MISSING ? COMPARISON_CARRIER_MISSING
    : comparisonCarrierOwnData(compat, 'derivedComparisonCarriers');
  const derivedId = derived === COMPARISON_CARRIER_MISSING ? COMPARISON_CARRIER_MISSING
    : comparisonCarrierOwnData(derived, sourceEntityId);
  if (!derived || derived === COMPARISON_CARRIER_MISSING || !Object.is(derivedId, carriedValueId)) return null;
  const semanticInstructionMap = compat === COMPARISON_CARRIER_MISSING ? COMPARISON_CARRIER_MISSING
    : comparisonCarrierOwnData(compat, 'semanticNodeToLegacyInstructionIds');
  const semanticInstructionIds = semanticInstructionMap === COMPARISON_CARRIER_MISSING
    ? COMPARISON_CARRIER_MISSING : comparisonCarrierOwnData(semanticInstructionMap, sourceEntityId);
  if (!Array.isArray(semanticInstructionIds) || !semanticInstructionIds.includes(instructionId)) return null;
  const origins = compat === COMPARISON_CARRIER_MISSING ? COMPARISON_CARRIER_MISSING
    : comparisonCarrierOwnData(compat, 'origins');
  const originNodes = origins === COMPARISON_CARRIER_MISSING ? COMPARISON_CARRIER_MISSING
    : comparisonCarrierOwnData(origins, 'nodes');
  const origin = comparisonCarrierOwnData(instruction, 'origin');
  if (!origin || origin === COMPARISON_CARRIER_MISSING || originNodes === COMPARISON_CARRIER_MISSING
      || !originNodes || comparisonCarrierOwnData(originNodes, sourceEntityId) !== origin) return null;
  const originInstructionIds = comparisonCarrierOwnData(origin, 'instructionIds');
  if (!Array.isArray(originInstructionIds) || !originInstructionIds.length
      || originInstructionIds.some(id => typeof id !== 'string' || !id)) return null;
  for (const other of instructions) {
    if (other === instruction) continue;
    const otherDst = comparisonCarrierOwnData(other, 'dst');
    if (otherDst === carried || otherDst !== COMPARISON_CARRIER_MISSING
        && comparisonCarrierOwnData(otherDst, 'id') === carriedValueId) return null;
  }
  return { instruction, carried, carriedValueId, sourceEntityId, instructionId };
}

/** Display-only semantic comparison carriers. This is bundle membership only:
 * a carrier is admitted exactly while the projection's producer-owned evidence
 * still holds (it is a complete `semantic-flag-result` comparison), and it
 * stays display-only — no other instruction publishes its carried value as a
 * destination. A condition consumer may reference the exact carrier object
 * through the canonical `SEL`/`CBR` display-carrier edge; that edge is exposed
 * as a separate `display-consumer` binding and never discharges a predicate,
 * operand equality, or flag fact. A carrier that loses its producer evidence,
 * an identity that cannot be re-checked, or a source graph that changes fails
 * closed as unavailable so callers reject an unproved carrier. */
export function prepareCanonicalComparisonCarrierBindings(projected, identity) {
  // Unlike the register/return-fault helpers this binding is consumed without a
  // status check, so the unavailable shape must stay usable and fail closed.
  const unavailable = Object.freeze({ status:'unavailable', size:0, observationCount:0, workItems:0,
    get: () => null, isCurrent: () => false });
  try {
    const instructionData = comparisonCarrierInstructions(projected);
    if (!instructionData) return unavailable;
    const { instructions, instructionRoot } = instructionData;
    const expected = instructions.filter(instruction => comparisonCarrierOwnData(
      comparisonCarrierOwnData(instruction, 'extra'), 'semanticComparisonCarrier') === true);
    if (!expected.length) return null;
    const values = comparisonCarrierOwnData(projected, 'values');
    if (!Array.isArray(values)) return unavailable;
    const valuesById = new Map();
    for (const value of values) {
      if (!value || typeof value !== 'object') return unavailable;
      const id = comparisonCarrierOwnData(value, 'id');
      if (!Number.isSafeInteger(id) || id < 0 || valuesById.has(id)) return unavailable;
      valuesById.set(id, value);
    }
    const records = new Map();
    const producerRecords = [];
    const consumersByProducer = new Map();
    for (const instruction of expected) {
      const producer = comparisonCarrierProducer(projected, instruction, instructions, new Set(values), valuesById);
      if (!producer) return unavailable;
      producerRecords.push(producer);
      consumersByProducer.set(producer, []);
    }
    for (const producer of producerRecords) {
      const consumers = consumersByProducer.get(producer);
      const { carried, carriedValueId } = producer;
      for (const instruction of instructions) {
        if (instruction === producer.instruction) continue;
        const args = comparisonCarrierOwnData(instruction, 'args');
        if (!Array.isArray(args)) continue;
        for (let argumentIndex = 0; argumentIndex < args.length; argumentIndex++) {
          const argument = args[argumentIndex];
          const value = comparisonCarrierOwnData(argument, 'value');
          if (value === carried) {
            const consumer = comparisonCarrierConsumerRecord(projected, instruction, argumentIndex, carriedValueId, valuesById);
            if (!consumer) return unavailable;
            consumers.push({ instruction, argumentIndex, consumer });
          } else if (value && value !== COMPARISON_CARRIER_MISSING
              && comparisonCarrierOwnData(value, 'id') === carriedValueId) return unavailable;
        }
      }
      const uses = comparisonCarrierOwnData(carried, 'uses');
      if (!Array.isArray(uses) || uses.length !== consumers.length
          || uses.some(use => !consumers.some(candidate => candidate.instruction === use))) return unavailable;
      const carrierRecord = Object.freeze({ kind:'display-carrier', carriedValueId,
        producerInstructionId: producer.instructionId, sourceEntityId: producer.sourceEntityId,
        consumerCount: consumers.length });
      records.set(producer.instruction, carrierRecord);
      for (const { instruction, consumer } of consumers) {
        records.set(instruction, Object.freeze({ ...consumer, producerInstructionId: producer.instructionId,
          sourceEntityId: producer.sourceEntityId }));
      }
    }
    const identitySnapshot = comparisonCarrierIdentitySnapshot(identity);
    if (!identitySnapshot) return unavailable;
    const projectedRoots = [instructionRoot, values];
    const blocks = comparisonCarrierOwnData(projected, 'blocks');
    if (Array.isArray(blocks) && blocks !== instructionRoot) projectedRoots.push(blocks);
    const compat = comparisonCarrierOwnData(projected, 'compat');
    if (!compat || compat === COMPARISON_CARRIER_MISSING || typeof compat !== 'object') return unavailable;
    projectedRoots.push(compat);
    // `captureGraph` intentionally treats SSA reverse-use lists as identity
    // edges so an unrelated user graph is not pulled into every expression.
    // These carrier-owned lists are part of the producer membership contract,
    // however, so observe each exact list as a real root and revoke if a user
    // is added, removed, or replaced.
    for (const producer of producerRecords) {
      const uses = comparisonCarrierOwnData(producer.carried, 'uses');
      if (!Array.isArray(uses)) return unavailable;
      projectedRoots.push(uses);
    }
    const observation = createProjectionIrObserver().captureGraph(projectedRoots);
    const rootRefs = Object.freeze({ instructions: comparisonCarrierOwnData(projected, 'instructions'),
      blocks, values: comparisonCarrierOwnData(projected, 'values'), compat });
    const rootsCurrent = () => comparisonCarrierOwnData(projected, 'instructions') === rootRefs.instructions
      && comparisonCarrierOwnData(projected, 'blocks') === rootRefs.blocks
      && comparisonCarrierOwnData(projected, 'values') === rootRefs.values
      && comparisonCarrierOwnData(projected, 'compat') === rootRefs.compat;
    const contextCurrent = () => comparisonCarrierIdentityCurrent(identity, identitySnapshot);
    const workItems = producerRecords.length * 16 + observation.metrics.nodes + observation.metrics.edges + 2;
    if (!Number.isSafeInteger(workItems)) return unavailable;
    try { if (!contextCurrent() || !rootsCurrent() || !observation.matches()) return unavailable; } catch { return unavailable; }
    const binding = Object.freeze({ status:'prepared', size:producerRecords.length, observationCount:producerRecords.length, workItems,
      get:instruction => records.get(instruction) ?? null,
      isCurrent() {
        try {
          return contextCurrent() && rootsCurrent() && observation.matches();
        } catch { return false; }
      } });
    canonicalComparisonCarrierBindings.set(projected, binding);
    return binding;
  }
  catch { return unavailable; }
}

const facadeAbiBindings = new WeakMap();
const expectedFacadeAbiBindings = new WeakMap();

// The compatibility producer owns this evidence vocabulary. Generic consumers
// compare the exported identity; they do not select or interpret an ABI.
export const FACADE_STACK_ESCAPE_EVIDENCE = 'aapcs64-stack-argument-escape';

export function facadeAbiBindingExpected(projected, instruction = null) {
  const expected = expectedFacadeAbiBindings.get(projected);
  return instruction == null ? (expected?.count || 0) > 0 : expected?.sources.has(instruction) === true;
}

export function readFacadeAbiBindingHistory(projected, instruction = null) {
  const entry = facadeAbiBindings.get(projected);
  if (!entry?.history.isCurrent()) return null;
  return instruction == null ? entry.history : entry.bySource.get(instruction) ?? null;
}

export function facadeProjectedConstantTransitionCandidate(projected, instruction) {
  return facadeProjectedConstants.get(projected)?.get(instruction) ?? null;
}

export function facadeConstantTransitionCandidate(projected, instruction) {
  return facadeConstantTransitions.get(projected)?.get(instruction) ?? null;
}

export function facadeProjectedMemoryOperandTransitionCandidate(projected, instruction) {
  return facadeProjectedMemoryOperands.get(projected)?.get(instruction) ?? null;
}

export function readFacadeProjectedMemoryOperandTransition(projected, instruction) {
  const record = facadeProjectedMemoryOperands.get(projected)?.get(instruction);
  return record?.isCurrent() ? record : null;
}

export function facadeStackEscapeTransitionExpected(projected, instruction = null) {
  const expected = expectedFacadeStackEscapes.get(projected);
  return instruction == null ? (expected?.count || 0) > 0 : expected?.sources.has(instruction) === true;
}

export function readFacadeStackEscapeHistory(projected, instruction = null) {
  const entry = facadeStackEscapeHistories.get(projected);
  if (!entry?.history.isCurrent()) return null;
  return instruction == null ? entry.history : entry.bySource.get(instruction) ?? null;
}

export function facadeTypedResultTransitionExpected(projected, instruction = null) {
  const expected = expectedFacadeTypedResults.get(projected);
  return instruction == null ? (expected?.count || 0) > 0 : expected?.sources.has(instruction) === true;
}

export function readFacadeTypedResultHistory(projected, instruction = null) {
  const entry = facadeTypedResultHistories.get(projected);
  if (!entry?.history.isCurrent()) return null;
  return instruction == null ? entry.history : entry.bySource.get(instruction) ?? null;
}

export function facadeLocationTransitionExpected(projected, instruction = null) {
  const expected = expectedFacadeLocations.get(projected);
  return instruction == null ? (expected?.count || 0) > 0 : expected?.sources.has(instruction) === true;
}

export function readFacadeLocationHistory(projected, instruction = null) {
  const entry = facadeLocationHistories.get(projected);
  if (!entry?.history.isCurrent()) return null;
  return instruction == null ? entry.history : entry.bySource.get(instruction) ?? null;
}

export function facadePreservedStateTransitionExpected(projected, instruction = null) {
  const expected = expectedFacadePreservedState.get(projected);
  return instruction == null ? (expected?.count || 0) > 0 : expected?.sources.has(instruction) === true;
}

export function readFacadePreservedStateHistory(projected, instruction = null) {
  const entry = facadePreservedStateHistories.get(projected);
  if (!entry?.history.isCurrent()) return null;
  return instruction == null ? entry.history : entry.bySource.get(instruction) ?? null;
}

export function facadeStateTransitionCandidates(projected) {
  return facadeStateTransitions.get(projected) ?? null;
}

export function readFacadeStateNormalization(projected) {
  const entry = facadeStateTransitions.get(projected);
  if (!entry?.normalization.events.length && entry?.normalization.completeness !== 'incomplete') return null;
  return entry?.isCurrent() ? entry.normalization : null;
}

function observeFacadeArguments(inst, history) {
  if (!history || history.unavailable) return null;
  const fields = ['args', 'extra', 'returnReg', 'returnEvidence'].map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(inst, key);
    return { object:inst, key, before:descriptor?.value, beforePresent:descriptor != null };
  });
  const args = fields[0].before, length = args && Object.getOwnPropertyDescriptor(args, 'length')?.value;
  if (!Array.isArray(args) || !Number.isSafeInteger(length) || length > 512) { history.unavailable = true; return null; }
  const values = new Set();
  for (let index = 0; index < length; index++) {
    const arg = Object.getOwnPropertyDescriptor(args, index)?.value;
    const value = arg && Object.getOwnPropertyDescriptor(arg, 'value')?.value;
    if (value) values.add(value);
  }
  for (const value of values) {
    if (fields.length >= 512) { history.unavailable = true; return null; }
    fields.push({ object:value, key:'uses', before:Object.getOwnPropertyDescriptor(value, 'uses')?.value });
  }
  return fields;
}

function retainFacadeArgumentWrites(fields, history) {
  if (!fields || !history || history.unavailable) return;
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(field.object, field.key), after = descriptor?.value;
    const afterPresent = descriptor != null;
    if (Object.is(field.before, after) && (field.beforePresent === undefined || field.beforePresent === afterPresent)) continue;
    if (history.writes.length >= 4096) { history.unavailable = true; return; }
    history.writes.push(Object.freeze({ ...field, after, afterPresent }));
  }
}

const combinedWriteListCache = new WeakMap();
function combinedWriteList(first, second) {
  if (!second || second.length === 0) return first;
  if (!first || first.length === 0) return second;
  if (!Object.isFrozen(first) || !Object.isFrozen(second)) {
    return Object.freeze([...first, ...second]);
  }
  let bySecond = combinedWriteListCache.get(first);
  if (!bySecond) combinedWriteListCache.set(first, bySecond = new WeakMap());
  let combined = bySecond.get(second);
  if (!combined) {
    combined = Object.freeze([...first, ...second]);
    bySecond.set(second, combined);
  }
  return combined;
}

function sealFacadeStateTransitions(projected, history) {
  if (!history?.source || history.unavailable || !history.writes.length) return;
  const source = history.source, writes = Object.freeze(history.writes);
  try {
    if (!source.matchesThroughWrites(writes)) return;
    // Observe the actual final writer output as well as the original source
    // through its exact write chain. No caller can supply or register writes.
    const definitions = projected.instructions.map(inst => ({ source:inst, beforeInputs:[] }));
    const output = observeProjectedOperationData(projected, definitions);
    const isCurrent = Object.freeze(Object.assign(() => source.matchesThroughWrites(writes) && output(), {
      matchesThroughWrites:following => Array.isArray(following) && following.length + writes.length <= PROJECTION_LIMITS.nodes
        && source.matchesThroughWrites(combinedWriteList(writes, following)) && output.matchesThroughWrites(following),
    }));
    if (!isCurrent()) return;
    const cached = new Map();
    const normalization = Object.freeze({ ...source.normalization, isCurrent });
    facadeStateTransitions.set(projected, Object.freeze({ isCurrent, matchesThroughWrites:isCurrent.matchesThroughWrites, normalization, get(key) {
      const original = source.get(key);
      if (!original) return null;
      if (!cached.has(original)) cached.set(original, Object.freeze({ ...original, isCurrent }));
      return cached.get(original);
    } }));
  } catch { recordFallback('ir-core:catch_L547'); }
}

function sealFacadeProjectedOperations(projected, history, groups) {
  if (!history || history.unavailable || !history.writes.length || !groups.some(group => group.candidates.size)) return;
  try {
    const writes = Object.freeze(history.writes), checks = new Map();
    const output = observeProjectedOperationData(projected, projected.instructions.map(source => ({ source, beforeInputs:[] })));
    for (const { candidates, target } of groups) {
      const records = new Map();
      for (const [source, candidate] of candidates) {
        if (!checks.has(candidate.isCurrent)) {
          const current = Object.freeze(Object.assign(() => candidate.isCurrent.matchesThroughWrites(writes) && output(), {
            workItems:candidate.isCurrent.workItems + output.workItems + writes.length * 2,
            matchesThroughWrites:following => Array.isArray(following) && following.length + writes.length <= PROJECTION_LIMITS.nodes
              && candidate.isCurrent.matchesThroughWrites(combinedWriteList(writes, following)) && output.matchesThroughWrites(following),
          }));
          checks.set(candidate.isCurrent, current() ? current : null);
        }
        const isCurrent = checks.get(candidate.isCurrent);
        if (isCurrent) records.set(source, Object.freeze({ ...candidate, isCurrent }));
      }
      target.set(projected, records);
    }
  } catch { recordFallback('ir-core:catch_L571'); }
}

export function readFacadeConstantTransitions(projected, instruction) {
  const record = facadeConstantTransitions.get(projected)?.get(instruction);
  return record?.isCurrent() ? record : null;
}

export function facadeConstantTransitionExpected(projected, instruction) {
  return expectedFacadeConstantTransitions.get(projected)?.has(instruction) === true;
}

// Historical callers receive the canonical registry classifier through this
// compatibility name.  The v2 compatibility pipeline itself always uses the
// identity-carrying adapter below and never runs a private ABI classifier.
export function classifyCallArguments(instruction = {}, options = {}) {
  const source = instruction && typeof instruction === 'object' ? instruction : {};
  const target = {
    ...options,
    abiId:options.abiId ?? source.abiId,
    abi:options.abi ?? source.abi,
    callingConvention:options.callingConvention ?? source.callingConvention,
    architectureId:options.architectureId ?? source.architectureId,
    architecture:options.architecture ?? source.architecture ?? source.architectureId,
    platformId:options.platformId ?? source.platformId,
    platform:options.platform ?? source.platform ?? source.platformId,
    callPrototype:source.callPrototype ?? options.callPrototype,
  };
  const plugin = resolveABIPlugin(target, { legacyDefault:true });
  return plugin.classifyArguments({
    callTarget:source.callTarget ?? source.target ?? null,
    callPrototype:target.callPrototype ?? null,
  }, target);
}

let semanticMigrationMode = SEMANTIC_V2_MIGRATION_MODES.V2_COMPAT;
let lastSemanticV2Instrumentation = null;

function normalizeMode(mode) {
  const value = mode ?? semanticMigrationMode;
  if (value === SEMANTIC_V2_MIGRATION_MODES.LEGACY || value === SEMANTIC_V2_MIGRATION_MODES.V2_COMPAT) return value;
  throw new TypeError('semantic-migration-mode-unsupported');
}

/** Explicit process/session migration switch. Legacy-v1 remains available as the compatibility oracle. */
export function setSemanticMigrationMode(mode) {
  semanticMigrationMode = normalizeMode(mode);
  lastSemanticV2Instrumentation = null;
  return semanticMigrationMode;
}

export function getSemanticMigrationMode() { return semanticMigrationMode; }
export function getLastSemanticV2Instrumentation() { return lastSemanticV2Instrumentation; }

function asLegacyAddress(address) {
  if (address == null) return null;
  try { return typeof address === 'bigint' ? address : BigInt(address); }
  catch { return null; }
}

function rowResolver(model, opts) {
  if (typeof opts?.rowOfAddress === 'function') {
    return (address) => {
      const normalized = asLegacyAddress(address);
      return normalized == null ? null : opts.rowOfAddress(normalized);
    };
  }
  const rows = new Map();
  for (const instruction of model?.instructions ?? []) {
    if (instruction?.address != null && Number.isSafeInteger(instruction.row)) rows.set(instruction.address.toString(), instruction.row);
  }
  return (address) => address == null ? null : (rows.get(address.toString()) ?? null);
}

function edgeKind(edge) {
  if (edge.kind === EDGE.TAKEN) return 'conditional-true';
  if (edge.kind === EDGE.JUMP) return 'branch';
  if (edge.kind === EDGE.UNKNOWN) return 'unknown';
  return 'fallthrough';
}

function ephemeralBinaryId(model) {
  if (isLightweightIdentityActive()) return nextLightweightId('migration-model');
  const identity = (model?.instructions ?? []).map((instruction) => ({
    address: instruction?.address ?? null,
    mnemonic: instruction?.mnemonic ?? null,
    operands: instruction?.operands ?? null,
  }));
  return `migration-model-${stableDigest(identity)}`;
}

function canonicalCompatibilityAbiAdapter(options = {}, binaryId = null, sliceId = null) {
  const plugin = resolveABIPlugin({
    ...options,
    architecture:options.architecture ?? options.architectureId ?? 'arm64',
    binaryId:binaryId ?? options.binaryId,
    sliceId:sliceId ?? options.sliceId,
  }, { legacyDefault:true });
  return semanticAbiAdapter(plugin, {
    ...options,
    architecture:options.architecture ?? options.architectureId ?? plugin.architectureId,
    binaryId:binaryId ?? options.binaryId,
    sliceId:sliceId ?? options.sliceId,
  });
}

/*
 * Legacy v1 region-root presentation.  Placement/classification authority is
 * always the adapter selected above; this helper only describes the legacy
 * memory-root view needed by the old ARM64 projection.  Refuse to manufacture
 * xN roots when a different canonical profile is selected.
 */
function aapcs64RegionRootDescriptorProvider(options = {}, abiAdapter = null) {
  const explicit = options.rootDescriptorProvider ?? options.regionOptions?.rootDescriptorProvider ?? null;
  return (request) => {
    if (typeof explicit === 'function') {
      const supplied = explicit(request);
      if (supplied != null) return supplied;
    }
    if (String(abiAdapter?.id || '').toLowerCase() !== 'aapcs64') return null;
    const identity = request?.variable?.physicalIdentity;
    if (identity?.kind !== 'register') return null;
    const registerId = String(identity.registerId ?? '');
    if (registerId === 'sp') {
      return {
        kind: 'stack-like',
        addressSpace: request.expectedAddressSpace ?? 'memory',
        baseOffset: 0,
        linearOffsets: true,
        rootIdentity: {
          kind: 'abi-storage-root',
          abi: abiAdapter.id,
          storageClass: 'function-local-stack',
          registerId,
        },
      };
    }
    const argument = /^x([0-7])$/.exec(registerId);
    if (!argument) return null;
    return {
      kind: 'rooted-object',
      addressSpace: request.expectedAddressSpace ?? 'memory',
      baseOffset: 0,
      linearOffsets: true,
      rootIdentity: {
        kind: 'abi-entry-argument-root',
        abi: abiAdapter.id,
        storageClass: 'external-entry-memory',
        argumentIndex: Number(argument[1]),
        registerId,
      },
    };
  };
}

const legacyBlockInstIndexCache = new WeakMap();
function legacyBlockInstIndexOf(blockInsts, inst) {
  if (!Array.isArray(blockInsts) || !inst) return -1;
  let entry = legacyBlockInstIndexCache.get(blockInsts);
  if (!entry || entry.length !== blockInsts.length) {
    const map = new Map();
    for (let i = 0; i < blockInsts.length; i += 1) {
      if (!map.has(blockInsts[i])) map.set(blockInsts[i], i);
    }
    entry = { length: blockInsts.length, map };
    legacyBlockInstIndexCache.set(blockInsts, entry);
  }
  const idx = entry.map.get(inst);
  if (idx !== undefined && blockInsts[idx] === inst) return idx;
  return blockInsts.indexOf(inst);
}

function valueDominatesLegacyInstruction(value, inst, projected) {
  if (!value || !inst) return false;
  if (value.kind === LEGACY_VK.ARG) return true;
  const definition = value.def;
  if (!definition || definition === inst) return false;
  if (definition.block === inst.block) {
    if (inst.op === LEGACY_OP.PHI) return false;
    if (definition.op === LEGACY_OP.PHI) return true;
    const defRow = Number(definition.row);
    const instRow = Number(inst.row);
    if (defRow !== instRow) return defRow < instRow;
    const blockInsts = projected.blocks?.[inst.block]?.insts;
    if (!Array.isArray(blockInsts)) return false;
    const defIdx = legacyBlockInstIndexOf(blockInsts, definition);
    const instIdx = legacyBlockInstIndexOf(blockInsts, inst);
    if (defIdx < 0 || instIdx < 0) return false;
    return defIdx < instIdx;
  }
  const dominators = projected.dominators?.[inst.block];
  return dominators instanceof Set && dominators.has(definition.block);
}

function legacyDefinitionRecency(value, inst, projected) {
  if (!value || value.kind === LEGACY_VK.ARG || !value.def) {
    return { scope:0, depth:0, row:Number.NEGATIVE_INFINITY, nonPhi:0, instIndex:-1 };
  }
  const definition = value.def;
  const nonPhi = definition.op === LEGACY_OP.PHI ? 0 : 1;
  const blockInsts = projected.blocks?.[definition.block]?.insts;
  const instIndex = nonPhi ? legacyBlockInstIndexOf(blockInsts, definition) : -1;
  if (definition.block === inst.block) {
    return {
      scope:2,
      depth:Number.MAX_SAFE_INTEGER,
      row:Number(definition.row ?? Number.NEGATIVE_INFINITY),
      nonPhi,
      instIndex,
    };
  }
  const dominators = projected.dominators?.[inst.block];
  if (!(dominators instanceof Set) || !dominators.has(definition.block)) {
    return { scope:-1, depth:-1, row:Number.NEGATIVE_INFINITY, nonPhi:0, instIndex:-1 };
  }
  const definitionDominators = projected.dominators?.[definition.block];
  return {
    scope:1,
    depth:definitionDominators instanceof Set ? definitionDominators.size : 0,
    row:Number(definition.row ?? Number.NEGATIVE_INFINITY),
    nonPhi,
    instIndex,
  };
}

function detachLegacyArguments(inst) {
  for (const arg of inst.args ?? []) {
    const value = arg?.value;
    if (!Array.isArray(value?.uses)) continue;
    value.uses = value.uses.filter((use) => use !== inst);
  }
  inst.args = [];
}

const projectedValuesByRegCache = new WeakMap();
function valuesByRegFor(projected) {
  const values = projected?.values;
  if (!Array.isArray(values)) return new Map();
  let entry = projectedValuesByRegCache.get(projected);
  let stale = !entry || entry.valuesRef !== values || entry.length > values.length;
  if (!stale) {
    for (let i = 0; i < entry.length; i += 1) {
      if (entry.items[i] !== values[i] || entry.regs[i] !== values[i]?.reg) {
        stale = true;
        break;
      }
    }
  }
  if (stale) {
    const byReg = new Map();
    const items = new Array(values.length);
    const regs = new Array(values.length);
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i];
      const r = value?.reg;
      items[i] = value;
      regs[i] = r;
      if (r == null) continue;
      let list = byReg.get(r);
      if (!list) { list = []; byReg.set(r, list); }
      list.push(value);
    }
    entry = { valuesRef: values, length: values.length, byReg, items, regs };
    projectedValuesByRegCache.set(projected, entry);
    return byReg;
  }
  if (entry.length < values.length) {
    const byReg = entry.byReg;
    for (let i = entry.length; i < values.length; i += 1) {
      const value = values[i];
      const r = value?.reg;
      entry.items.push(value);
      entry.regs.push(r);
      if (r == null) continue;
      let list = byReg.get(r);
      if (!list) { list = []; byReg.set(r, list); }
      list.push(value);
    }
    entry.length = values.length;
  }
  return entry.byReg;
}

const projectedInstructionsByNodeIdCache = new WeakMap();
function instructionsBySemanticNodeIdFor(projected) {
  const instructions = projected?.instructions;
  if (!Array.isArray(instructions)) return new Map();
  let entry = projectedInstructionsByNodeIdCache.get(projected);
  if (!entry || entry.instructionsRef !== instructions || entry.length !== instructions.length) {
    const byNodeId = new Map();
    for (let i = 0; i < instructions.length; i += 1) {
      const inst = instructions[i];
      const nodeId = inst?.semanticNodeId;
      if (nodeId == null) continue;
      let list = byNodeId.get(nodeId);
      if (!list) { list = []; byNodeId.set(nodeId, list); }
      list.push({ inst, pos: i });
    }
    entry = { instructionsRef: instructions, length: instructions.length, byNodeId };
    projectedInstructionsByNodeIdCache.set(projected, entry);
  }
  return entry.byNodeId;
}

function compareReachingRegisterCandidate(left, right) {
  if (left.recency.scope !== right.recency.scope) return right.recency.scope - left.recency.scope;
  if (left.recency.depth !== right.recency.depth) return right.recency.depth - left.recency.depth;
  if (left.recency.row !== right.recency.row) return right.recency.row - left.recency.row;
  if (left.recency.nonPhi !== right.recency.nonPhi) return right.recency.nonPhi - left.recency.nonPhi;
  if (left.recency.instIndex !== right.recency.instIndex) return right.recency.instIndex - left.recency.instIndex;
  if (left.width !== right.width) return right.width - left.width;
  return right.id - left.id;
}

function selectReachingRegisterValue(projected, inst, reg, bits = null, excluded = null, observation = null) {
  const regValues = reg == null ? (projected.values ?? []) : (valuesByRegFor(projected).get(reg) ?? []);
  const bitsNum = Number(bits);
  const observeAll = Boolean(observation && !observation.unavailable);
  if (!observeAll) {
    let best = null;
    for (let i = 0; i < regValues.length; i += 1) {
      const value = regValues[i];
      if (value === excluded || value.reg !== reg || value.kind === LEGACY_VK.UNDEF) continue;
      if (!valueDominatesLegacyInstruction(value, inst, projected)) continue;
      const candidate = {
        value,
        recency: legacyDefinitionRecency(value, inst, projected),
        width: bitsNum > 0 && value.bits === bitsNum ? 1 : 0,
        id: value.id ?? 0,
      };
      if (best === null || compareReachingRegisterCandidate(candidate, best) < 0) best = candidate;
    }
    return best ? best.value : null;
  }
  const decorated = [];
  for (let i = 0; i < regValues.length; i += 1) {
    const value = regValues[i];
    if (value === excluded || value.reg !== reg || value.kind === LEGACY_VK.UNDEF) continue;
    if (!valueDominatesLegacyInstruction(value, inst, projected)) continue;
    decorated.push({
      value,
      recency: legacyDefinitionRecency(value, inst, projected),
      width: bitsNum > 0 && value.bits === bitsNum ? 1 : 0,
      id: value.id ?? 0,
    });
  }
  decorated.sort(compareReachingRegisterCandidate);
  const candidates = decorated.map((item) => item.value);
  if (candidates.length > 512) observation.unavailable = true;
  else observation.candidates = Object.freeze(candidates.map(value => Object.freeze({ value,
    definition:value.def, reg:value.reg, kind:value.kind, bits:value.bits, constant:value.const })));
  return candidates[0] ?? null;
}

function replaceLegacyArg(inst, from, to) {
  if (!inst || !from || !to || from === to) return false;
  let changed = false;
  for (const arg of inst.args ?? []) {
    if (arg?.value !== from) continue;
    arg.value = to;
    arg.bits = to.bits || arg.bits;
    changed = true;
  }
  if (!changed) return false;
  if (Array.isArray(from.uses)) from.uses = from.uses.filter((use) => use !== inst);
  if (!Array.isArray(to.uses)) to.uses = [];
  if (!to.uses.includes(inst)) to.uses.push(inst);
  return true;
}

// This directory includes every value in the function, not just candidates
// for one register. Keep its explicit work bound separate from the 512-entry
// candidate/argument budgets. The locked native nested loop has 515 values.
export const ABI_SELECTION_DIRECTORY_LIMIT = 1024;
function observePreservedStateSelection(projected) {
  const own = (object, key) => {
    if (object == null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor && !Object.hasOwn(descriptor, 'value')) throw Error('selection-accessor');
    return descriptor?.value;
  };
  const values = own(projected, 'values'), length = own(values, 'length');
  if (!Array.isArray(values) || !Number.isSafeInteger(length) || length > ABI_SELECTION_DIRECTORY_LIMIT) throw Error('selection-value-budget');
  const fields = ['id', 'reg', 'kind', 'bits', 'def'];
  const facts = Array.from({ length }, (_, index) => {
    const value = own(values, String(index)), definition = own(value, 'def');
    return { value, fields:fields.map(key => own(value, key)), definition,
      row:own(definition, 'row'), block:own(definition, 'block') };
  });
  const dominators = own(projected, 'dominators'), prototype = dominators == null ? null : Object.getPrototypeOf(dominators);
  const keys = dominators == null ? [] : Reflect.ownKeys(dominators);
  if (keys.length > 512 || keys.some(key => typeof key !== 'string')) throw Error('selection-dominator-budget');
  let edges = 0;
  const size = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;
  const sets = keys.map(key => {
    const value = own(dominators, key);
    if (key === 'length' || value == null) return { key, value, members:null };
    if (Object.getPrototypeOf(value) !== Set.prototype || Reflect.ownKeys(value).length) throw Error('selection-dominator-shape');
    edges += size.call(value);
    if (edges > 4096) throw Error('selection-dominator-edge-budget');
    return { key, value, members:[...Set.prototype.values.call(value)] };
  });
  return (typedResults = null) => {
    try {
      const events = typedResults?.records || [];
      if (typedResults && events.length !== typedResults.count) return false;
      let finalLength = length;
      const changes = new Map();
      for (const event of events) {
        if (event.valueList !== values || event.valueLengthBefore !== finalLength) return false;
        if (event.operation === 'attach-new-typed-call-result') {
          if (own(values, String(finalLength)) !== event.output) return false;
          finalLength++;
        }
        if (event.valueLengthAfter !== finalLength) return false;
        for (const write of event.valueWrites) {
          if (!changes.has(write.object)) changes.set(write.object, new Map());
          const keys = changes.get(write.object);
          if (!keys.has(write.key)) keys.set(write.key, []);
          keys.get(write.key).push(write);
        }
      }
      const unchangedOrWritten = (value, key, before) => {
        let expected = before;
        for (const write of changes.get(value)?.get(key) || []) {
          if (!Object.is(write.before, expected)) return false;
          expected = write.after;
        }
        return own(value, key) === expected;
      };
      return own(projected, 'values') === values && own(values, 'length') === finalLength
        && facts.every((fact, index) => own(values, String(index)) === fact.value
          && fields.every((key, i) => unchangedOrWritten(fact.value, key, fact.fields[i]))
          && own(fact.definition, 'row') === fact.row && own(fact.definition, 'block') === fact.block)
        && own(projected, 'dominators') === dominators
        && (dominators == null || Object.getPrototypeOf(dominators) === prototype && Reflect.ownKeys(dominators).length === keys.length)
        && sets.every(({ key, value, members }) => own(dominators, key) === value
          && (members == null || Object.getPrototypeOf(value) === Set.prototype && !Reflect.ownKeys(value).length
            && size.call(value) === members.length && members.every(member => Set.prototype.has.call(value, member))));
    } catch { return false; }
  };
}

/*
 * Generic SSA is deliberately ABI-neutral and therefore treats an unknown call's
 * state category as a broad clobber. The selected canonical ABI adapter may
 * recover only a callee-preserved physical register state. Memory effects are
 * not changed.
 */
function valueStillUsedByInstruction(inst, value) {
  if (!inst || !value) return false;
  if (Array.isArray(inst.args) && inst.args.some((arg) => arg?.value === value)) return true;
  if (Array.isArray(inst.incoming) && inst.incoming.some((edge) => edge?.value === value)) return true;
  if (inst.addr?.base === value || inst.addr?.index === value) return true;
  if (inst.conditionValue === value || inst.returnTargetValue === value) return true;
  return false;
}

function captureFieldSnapshots(entries, history) {
  if (!history || history.unavailable) return null;
  return entries.map(([object, key]) => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return { object, key, before:descriptor?.value, beforePresent:descriptor != null };
  });
}

function partialPreservedVectorMap(adapter) {
  let rawList = [];
  try {
    rawList = adapter?.partialVectorClobbers?.()
      ?? adapter?.registryPlugin?.defaultUnknownCallEffects?.()?.partialVectorClobbers
      ?? [];
  } catch {
    rawList = [];
  }
  const map = new Map();
  for (const entry of Array.isArray(rawList) ? rawList : []) {
    const physicalId = typeof entry?.physicalId === 'string' ? entry.physicalId.trim() : '';
    const preservedLowBits = Number(entry?.preservedLowBits);
    if (!physicalId || !Number.isSafeInteger(preservedLowBits) || preservedLowBits <= 0) continue;
    const prev = map.get(physicalId);
    const nextBits = prev == null ? preservedLowBits : Math.min(prev.preservedLowBits, preservedLowBits);
    map.set(physicalId, Object.freeze({
      physicalId,
      architecturalReg: typeof entry.architecturalReg === 'string' && entry.architecturalReg.trim() ? entry.architecturalReg.trim() : null,
      preservedLowBits: nextBits,
    }));
  }
  return map;
}

function isExtractWithinPreservedLowBits(inst, value, preservedLowBits) {
  if (!inst || !value || !Number.isSafeInteger(preservedLowBits) || preservedLowBits <= 0) return false;
  if (inst.op !== LEGACY_OP.BFX || inst.sub !== 'extract' || inst.addr) return false;
  if (!Array.isArray(inst.args) || inst.args.length !== 1 || inst.args[0]?.value !== value) return false;
  const lsb = inst.extra?.lsb;
  const width = inst.extra?.width ?? inst.dst?.bits ?? null;
  return Number.isSafeInteger(lsb) && lsb >= 0
    && Number.isSafeInteger(width) && width > 0
    && lsb + width <= preservedLowBits;
}

function isValueUsedOnlyWithinPreservedLowBits(value, preservedLowBits) {
  if (!value || !Number.isSafeInteger(preservedLowBits) || preservedLowBits <= 0) return false;
  const visiting = new Set();
  const checked = new Map();
  function visit(current, depth) {
    if (!current || depth > 64 || visiting.has(current)) return false;
    if (checked.has(current)) return checked.get(current);
    if (Number.isSafeInteger(current.bits) && current.bits > 0 && current.bits <= preservedLowBits) return true;
    if (!Array.isArray(current.uses) || current.uses.length === 0) return false;
    visiting.add(current);
    const result = current.uses.every((use) => {
      if (isExtractWithinPreservedLowBits(use, current, preservedLowBits)) return true;
      // Only transparent same-width copies can relay a low-lane-only use.
      // A state write, cast, address use or full-width consumer is not a copy.
      return use?.op === LEGACY_OP.MOV && use.sub == null
        && !use.extra?.castKind && !use.extra?.stateWrite && !use.addr
        && use.args?.length === 1 && use.args[0]?.value === current
        && use.dst?.bits === current.bits && use.dst?.def === use
        && visit(use.dst, depth + 1);
    });
    visiting.delete(current);
    checked.set(current, result);
    return result;
  }
  return visit(value, 0);
}

// #10045: an explicit call state write overrides ABI preservation,
// including Win64's low 128-bit vector lane. All restoration paths and
// the evidence seal share this exclusion.
function callExplicitlyWritesRegister(call, registerId) {
  return Array.isArray(call?.extra?.explicitStateWrites)
    && call.extra.explicitStateWrites.includes(registerId);
}

function hasInterveningExplicitRegisterWrite(projected, value, call, reg) {
  const definition = value.kind === LEGACY_VK.ARG ? null : value.def;
  const blocks = projected.blocks ?? [];
  const callBlock = blocks[call.block];
  const callIndex = legacyBlockInstIndexOf(callBlock?.insts, call);
  const intervenes = (inst) => inst?.op === LEGACY_OP.CALL && callExplicitlyWritesRegister(inst, reg)
    && (definition?.block !== inst.block || valueDominatesLegacyInstruction(value, inst, projected));
  if (callBlock?.insts?.some((inst, index) => intervenes(inst)
    && (callIndex >= 0 ? index < callIndex : Number(inst.row) < Number(call.row)))) return true;
  if (definition?.block === call.block) return false;

  // #10045: a write on either arm, or on a previous loop iteration, can
  // reach the opaque call without passing through the candidate definition.
  // See tests/semantic-v2/x86-abi-type-clobber.test.mjs.
  const work = [...(callBlock?.pred ?? callBlock?.preds ?? [])];
  const seen = new Set();
  while (work.length) {
    const index = work.pop();
    if (seen.has(index)) continue;
    seen.add(index);
    const block = blocks[index];
    if (block?.insts?.some(intervenes)) return true;
    if (index !== definition?.block) work.push(...(block?.pred ?? block?.preds ?? []));
  }
  return false;
}

function explicitlyWrittenCallRegisters(projected) {
  const registers = new Set();
  for (const inst of projected.instructions ?? []) {
    if (inst?.op !== LEGACY_OP.CALL || !Array.isArray(inst.extra?.explicitStateWrites)) continue;
    for (const reg of inst.extra.explicitStateWrites) registers.add(reg);
  }
  return registers;
}

export function restoreCanonicalPreservedStateReads(projected, adapter, history = null) {
  const observer = { records:[], sources:new WeakSet(), count:0, selection:null };
  let callerSaved = [];
  try { callerSaved = adapter?.callerSaved?.() ?? []; } catch { callerSaved = []; }
  const callerSavedSet = new Set(callerSaved.map(String));
  const partialPreservedByPhysicalId = partialPreservedVectorMap(adapter);
  const explicitlyWritten = explicitlyWrittenCallRegisters(projected);
  const selectPreservedValue = (call, reg, bits, unknown, selection) => {
    const value = selectReachingRegisterValue(projected, call, reg, bits, unknown, selection);
    if (value && explicitlyWritten.has(reg) && hasInterveningExplicitRegisterWrite(projected, value, call, reg)) return null;
    return value;
  };
  const evidence = `canonical-${adapter?.id || 'abi'}-callee-preserved`;
  const ensureSelection = () => {
    if (observer.count === 0) {
      try { observer.selection = observePreservedStateSelection(projected); } catch { recordFallback('ir-core:catch_L1045'); }
    }
  };
  const recordPreservedStateEvent = (inst, unknown, reaching, call, reg, selection, extra = {}) => {
    observer.count++;
    observer.sources.add(inst);
    if (!selection.unavailable) {
      const inputs = Object.freeze([unknown, reaching].map(value => Object.freeze({ value, definition:value.def })));
      observer.records.push(Object.freeze({ source:inst, output:inst.dst, input:reaching, call,
        op:inst.op, sub:inst.sub, stage:'facade-preserved-state', ordinal:observer.count - 1,
        before:unknown, after:reaching, registerId:reg, abiId:String(adapter?.id || 'abi'), evidence,
        callerSaved:Object.freeze([...callerSavedSet]), candidates:selection.candidates, inputs,
        beforeInputs:Object.freeze([...new Set([unknown, reaching, ...selection.candidates.map(item => item.value)])]),
        ...extra }));
    }
  };

  // 1. Existing MOV state-read restoration.
  for (const inst of projected.instructions ?? []) {
    if (inst.op !== LEGACY_OP.MOV || !inst.extra?.stateRead || inst.args?.length !== 1) continue;
    const identity = inst.extra.stateRead?.physicalIdentity;
    if (identity?.kind !== 'register') continue;
    const reg = String(identity.registerId ?? '');
    const partial = callerSavedSet.has(reg) ? (partialPreservedByPhysicalId.get(reg) ?? null) : null;
    if (!reg || (callerSavedSet.has(reg) && !(partial && isValueUsedOnlyWithinPreservedLowBits(inst.dst, partial.preservedLowBits)))) continue;
    const unknown = inst.args[0]?.value;
    const call = unknown?.def;
    if (unknown?.kind !== LEGACY_VK.UNDEF || call?.op !== LEGACY_OP.CALL || callExplicitlyWritesRegister(call, reg)) continue;
    const selection = { candidates:[], unavailable:observer.records.length >= 1024 || callerSavedSet.size > 512 };
    const reaching = selectPreservedValue(call, reg, inst.dst?.bits ?? unknown.bits, unknown, selection);
    if (!reaching) continue;
    ensureSelection();
    const argument = inst.args[0], beforeBits = argument.bits;
    const fields = captureFieldSnapshots([[argument, 'value'], [argument, 'bits'], [unknown, 'uses'],
      [reaching, 'uses'], [inst.extra, 'abiPreservedState'], [inst.extra, 'abiPreservedStateEvidence']], history);
    replaceLegacyArg(inst, unknown, reaching);
    inst.extra.abiPreservedState = true;
    inst.extra.abiPreservedStateEvidence = evidence;
    retainFacadeArgumentWrites(fields, history);
    recordPreservedStateEvent(inst, unknown, reaching, call, reg, selection, {
      kind:'state-read-mov', argument, beforeBits, afterBits:argument.bits,
      partialVectorPreserved:partial,
    });
  }

  // 2. PHI incoming edges across block.phis and OP.PHI in block.insts / projected.instructions.
  const phiSet = new Set();
  for (const block of projected.blocks ?? []) {
    for (const phi of block?.phis ?? []) if (phi) phiSet.add(phi);
    for (const inst of block?.insts ?? []) if (inst?.op === LEGACY_OP.PHI) phiSet.add(inst);
  }
  for (const inst of projected.instructions ?? []) {
    if (inst?.op === LEGACY_OP.PHI) phiSet.add(inst);
  }
  for (const phi of phiSet) {
    if (!Array.isArray(phi.incoming)) continue;
    for (let edgeIdx = 0; edgeIdx < phi.incoming.length; edgeIdx += 1) {
      const edge = phi.incoming[edgeIdx];
      const unknown = edge?.value;
      const call = unknown?.def;
      if (unknown?.kind !== LEGACY_VK.UNDEF || call?.op !== LEGACY_OP.CALL) continue;
      const reg = String(unknown.reg || phi.dst?.reg || phi.reg || '');
      const partial = callerSavedSet.has(reg) ? (partialPreservedByPhysicalId.get(reg) ?? null) : null;
      if (!reg || callExplicitlyWritesRegister(call, reg) || (callerSavedSet.has(reg) && !(partial && isValueUsedOnlyWithinPreservedLowBits(phi.dst, partial.preservedLowBits)))) continue;
      const selection = { candidates:[], unavailable:observer.records.length >= 1024 || callerSavedSet.size > 512 };
      const reaching = selectPreservedValue(call, reg, phi.dst?.bits ?? unknown.bits, unknown, selection);
      if (!reaching) continue;
      ensureSelection();
      if (!phi.extra) phi.extra = {};
      const matchingArg = (phi.args?.[edgeIdx]?.value === unknown)
        ? phi.args[edgeIdx]
        : (phi.args ?? []).find((arg) => arg?.value === unknown) ?? null;
      const beforeBits = matchingArg?.bits;
      const snapshotPairs = [[edge, 'value'], [unknown, 'uses'], [reaching, 'uses'],
        [phi.extra, 'abiPreservedState'], [phi.extra, 'abiPreservedStateEvidence']];
      if (matchingArg) snapshotPairs.push([matchingArg, 'value'], [matchingArg, 'bits']);
      const fields = captureFieldSnapshots(snapshotPairs, history);
      edge.value = reaching;
      if (matchingArg) {
        matchingArg.value = reaching;
        matchingArg.bits = reaching.bits || matchingArg.bits;
      }
      if (Array.isArray(unknown.uses) && !valueStillUsedByInstruction(phi, unknown)) {
        unknown.uses = unknown.uses.filter((use) => use !== phi);
      }
      if (!Array.isArray(reaching.uses)) reaching.uses = [];
      if (!reaching.uses.includes(phi)) reaching.uses.push(phi);
      phi.extra.abiPreservedState = true;
      phi.extra.abiPreservedStateEvidence = evidence;
      retainFacadeArgumentWrites(fields, history);
      recordPreservedStateEvent(phi, unknown, reaching, call, reg, selection, {
        kind:'phi-edge', edge, argument:matchingArg, beforeBits, afterBits:matchingArg?.bits,
        partialVectorPreserved:partial,
      });
    }
  }

  // 3. Direct uses of call-clobbered callee-saved UNDEF values in other instructions.
  for (const inst of projected.instructions ?? []) {
    if (!inst || inst.op === LEGACY_OP.PHI) continue;
    for (const argument of inst.args ?? []) {
      const unknown = argument?.value;
      const call = unknown?.def;
      if (unknown?.kind !== LEGACY_VK.UNDEF || call?.op !== LEGACY_OP.CALL) continue;
      const reg = String(unknown.reg || '');
      const partial = callerSavedSet.has(reg) ? (partialPreservedByPhysicalId.get(reg) ?? null) : null;
      const argBits = argument.bits ?? unknown.bits;
      const isBfxExtract = inst.op === LEGACY_OP.BFX && inst.sub === 'extract';
      const partialAllowed = Boolean(partial && (
        isBfxExtract
          ? isExtractWithinPreservedLowBits(inst, unknown, partial.preservedLowBits)
          : (Number.isSafeInteger(argBits) && argBits > 0 && argBits <= partial.preservedLowBits)
      ));
      if (!reg || callExplicitlyWritesRegister(call, reg) || (callerSavedSet.has(reg) && !partialAllowed)) continue;
      const selection = { candidates:[], unavailable:observer.records.length >= 1024 || callerSavedSet.size > 512 };
      const reaching = selectPreservedValue(call, reg, argument.bits ?? unknown.bits, unknown, selection);
      if (!reaching) continue;
      ensureSelection();
      if (!inst.extra) inst.extra = {};
      const beforeBits = argument.bits;
      const fields = captureFieldSnapshots([[argument, 'value'], [argument, 'bits'], [unknown, 'uses'],
        [reaching, 'uses'], [inst.extra, 'abiPreservedState'], [inst.extra, 'abiPreservedStateEvidence']], history);
      argument.value = reaching;
      argument.bits = (partial && !isBfxExtract && Number.isSafeInteger(argBits) && argBits > 0)
        ? Math.min(argBits, reaching.bits || argBits)
        : (reaching.bits || argument.bits);
      if (Array.isArray(unknown.uses) && !valueStillUsedByInstruction(inst, unknown)) {
        unknown.uses = unknown.uses.filter((use) => use !== inst);
      }
      if (!Array.isArray(reaching.uses)) reaching.uses = [];
      if (!reaching.uses.includes(inst)) reaching.uses.push(inst);
      inst.extra.abiPreservedState = true;
      inst.extra.abiPreservedStateEvidence = evidence;
      retainFacadeArgumentWrites(fields, history);
      recordPreservedStateEvent(inst, unknown, reaching, call, reg, selection, {
        kind:'direct-arg', argument, beforeBits, afterBits:argument.bits,
        partialVectorPreserved:partial,
      });
    }
    if (inst.addr) {
      for (const addrKey of ['base', 'index']) {
        const unknown = inst.addr[addrKey];
        const call = unknown?.def;
        if (unknown?.kind !== LEGACY_VK.UNDEF || call?.op !== LEGACY_OP.CALL) continue;
        const reg = String(unknown.reg || '');
        if (!reg || callExplicitlyWritesRegister(call, reg) || callerSavedSet.has(reg)) continue;
        const selection = { candidates:[], unavailable:observer.records.length >= 1024 || callerSavedSet.size > 512 };
        const reaching = selectPreservedValue(call, reg, unknown.bits, unknown, selection);
        if (!reaching) continue;
        ensureSelection();
        if (!inst.extra) inst.extra = {};
        const fields = captureFieldSnapshots([[inst.addr, addrKey], [unknown, 'uses'],
          [reaching, 'uses'], [inst.extra, 'abiPreservedState'], [inst.extra, 'abiPreservedStateEvidence']], history);
        inst.addr[addrKey] = reaching;
        if (Array.isArray(unknown.uses) && !valueStillUsedByInstruction(inst, unknown)) {
          unknown.uses = unknown.uses.filter((use) => use !== inst);
        }
        if (!Array.isArray(reaching.uses)) reaching.uses = [];
        if (!reaching.uses.includes(inst)) reaching.uses.push(inst);
        inst.extra.abiPreservedState = true;
        inst.extra.abiPreservedStateEvidence = evidence;
        retainFacadeArgumentWrites(fields, history);
        recordPreservedStateEvent(inst, unknown, reaching, call, reg, selection, {
          kind:'direct-addr', addrKey,
        });
      }
    }
  }
  return observer;
}

// Only the actual private restoration writer supplies these before-images.
// The final seal observes later facade output, never reconstructs a restoration
// from public ABI flags, and does not certify scalar/ABI semantic equivalence.
function sealFacadePreservedStateHistory(projected, observer, constants, typedResults = null) {
  expectedFacadePreservedState.set(projected, observer);
  if (!observer.count) return;
  try {
    if (!observer.selection?.(typedResults)) return;
    const written = new Map(constants.records.map(event => [event.output, event.afterConstant]));
    const explicitlyWritten = explicitlyWrittenCallRegisters(projected);
    const valid = observer.records.filter(event => event.source.op === event.op && event.source.sub === event.sub
      && event.source.dst === event.output
      && (event.kind === 'phi-edge'
        ? (event.edge?.value === event.after && (!event.argument || (event.argument.value === event.after && event.argument.bits === event.afterBits)))
        : event.kind === 'direct-addr'
          ? (event.source.addr?.[event.addrKey] === event.after)
          : event.kind === 'direct-arg'
            ? (event.source.args?.includes(event.argument) && event.argument.value === event.after && event.argument.bits === event.afterBits)
            : (event.source.args?.length === 1 && event.source.args[0] === event.argument
              && event.argument.value === event.after && event.argument.bits === event.afterBits))
      && event.source.extra?.abiPreservedState === true && event.source.extra?.abiPreservedStateEvidence === event.evidence
      && event.before.def === event.call && event.call.op === LEGACY_OP.CALL
      && !callExplicitlyWritesRegister(event.call, event.registerId)
      && (!explicitlyWritten.has(event.registerId) ||
        !hasInterveningExplicitRegisterWrite(projected, event.after, event.call, event.registerId))
      && event.inputs.every(input => input.value.def === input.definition)
      && event.candidates[0]?.value === event.after
      && (!event.callerSaved.includes(event.registerId)
        || (event.partialVectorPreserved?.physicalId === event.registerId
          && Number.isSafeInteger(event.partialVectorPreserved?.preservedLowBits)
          && event.partialVectorPreserved.preservedLowBits > 0
          && (event.kind === 'direct-arg'
            ? (event.source.op === LEGACY_OP.BFX && event.source.sub === 'extract'
              ? isExtractWithinPreservedLowBits(event.source, event.after, event.partialVectorPreserved.preservedLowBits)
              : (Number.isSafeInteger(event.afterBits) && event.afterBits > 0 && event.afterBits <= event.partialVectorPreserved.preservedLowBits))
            : isValueUsedOnlyWithinPreservedLowBits(event.output, event.partialVectorPreserved.preservedLowBits))))
      && event.candidates.every(input => input.value.def === input.definition && input.value.reg === input.reg
        && input.value.kind === input.kind && input.value.bits === input.bits
        && (input.value.const === input.constant || written.has(input.value) && written.get(input.value) === input.value.const)));
    const output = observeProjectedOperationData(projected, valid);
    const isCurrent = Object.freeze(Object.assign(() => observer.selection(typedResults) && output(), {
      matchesThroughWrites:writes => observer.selection(typedResults) && output.matchesThroughWrites(writes),
    }));
    const events = Object.freeze(valid), history = Object.freeze({ events, isCurrent,
      completeness:valid.length === observer.count ? 'complete' : 'incomplete' });
    facadePreservedStateHistories.set(projected, { history, bySource:new Map(valid.map(event => [event.source,
      Object.freeze({ events:Object.freeze([event]), isCurrent })])) });
  } catch { recordFallback('ir-core:catch_L1235'); }
}

const EXACT_LEGACY_CONST_MAX_DEPTH = 128;
const EXACT_LEGACY_CONST_MAX_DEPS = 512;

function mergeExactConstantDeps(root, childA, childB) {
  const deps = [];
  const seen = new Set();
  const append = (v) => {
    if (!v || seen.has(v)) return true;
    if (deps.length >= EXACT_LEGACY_CONST_MAX_DEPS) return false;
    seen.add(v);
    deps.push(v);
    return true;
  };
  if (!append(root)) return { deps: null, depsOverflow: true };
  for (const child of [childA, childB]) {
    if (!child) continue;
    if (child.depsOverflow) return { deps: null, depsOverflow: true };
    if (child.deps) {
      for (const d of child.deps) {
        if (!append(d)) return { deps: null, depsOverflow: true };
      }
    }
  }
  return { deps, depsOverflow: false };
}

function exactLegacyConstantEntry(value, active, observation, depth, memo) {
  const alreadyObserved = Boolean(value && observation && !observation.unavailable && observation.seen.has(value));
  observeExactConstantRead(value, observation);
  if (!value) return { result: null, deps: null, depsOverflow: false, cutOff: false };
  if (value.const != null) {
    try {
      return { result: BigInt(value.const), deps: [value], depsOverflow: false, cutOff: false };
    } catch {
      return { result: null, deps: null, depsOverflow: false, cutOff: false };
    }
  }
  if (depth > EXACT_LEGACY_CONST_MAX_DEPTH || active.has(value.id)) {
    return { result: null, deps: null, depsOverflow: false, cutOff: true };
  }
  const cacheKey = memo && value.id != null ? value.id : null;
  if (cacheKey != null && memo.has(cacheKey)) {
    const cached = memo.get(cacheKey);
    if (cached.result != null && observation && !observation.unavailable && !alreadyObserved) {
      if (cached.depsOverflow) {
        observation.unavailable = true;
      } else if (cached.deps) {
        for (const dep of cached.deps) {
          observeExactConstantRead(dep, observation);
          if (observation.unavailable) break;
        }
      }
    }
    return cached;
  }
  const def = value.def;
  if (!def) {
    const entry = { result: null, deps: null, depsOverflow: false, cutOff: false };
    if (cacheKey != null) memo.set(cacheKey, entry);
    return entry;
  }
  active.add(value.id);
  let result = null;
  let cutOff = false;
  let childA = null;
  let childB = null;
  const applyArgModifier = (raw, arg, dstBits) => {
    if (raw == null) return null;
    if (!arg || (arg.shift == null && arg.extend == null)) return raw;
    if (!Number.isSafeInteger(dstBits) || dstBits < 1 || dstBits > 64) return null;
    let v = raw;
    if (arg.extend != null) {
      const extOp = String(typeof arg.extend === 'string' ? arg.extend : arg.extend.op ?? '').toLowerCase();
      const extAmt = typeof arg.extend === 'object' && arg.extend.amount != null ? Number(arg.extend.amount) : 0;
      if (!Number.isSafeInteger(extAmt) || extAmt < 0 || extAmt >= dstBits) return null;
      const wMap = { uxtb: [8, false], uxth: [16, false], uxtw: [32, false], uxtx: [64, false], sxtb: [8, true], sxth: [16, true], sxtw: [32, true], sxtx: [64, true] };
      const spec = wMap[extOp];
      if (!spec) return null;
      v = spec[1] ? BigInt.asIntN(spec[0], v) : BigInt.asUintN(spec[0], v);
      v = BigInt.asUintN(dstBits, v << BigInt(extAmt));
    }
    if (arg.shift != null) {
      const shOp = String(arg.shift.op ?? '').toLowerCase();
      const shAmt = Number(arg.shift.amount ?? 0);
      if (!Number.isSafeInteger(shAmt) || shAmt < 0 || shAmt >= dstBits) return null;
      const u = BigInt.asUintN(dstBits, v);
      const amt = BigInt(shAmt);
      if (shOp === 'lsl') v = BigInt.asUintN(dstBits, u << amt);
      else if (shOp === 'lsr') v = u >> amt;
      else if (shOp === 'asr') v = BigInt.asUintN(dstBits, BigInt.asIntN(dstBits, u) >> amt);
      else if (shOp === 'ror') v = amt === 0n ? u : BigInt.asUintN(dstBits, (u >> amt) | (u << (BigInt(dstBits) - amt)));
      else return null;
    }
    return v;
  };
  const valueBits = Number(value.bits ?? 64);
  const validValueBits = Number.isSafeInteger(valueBits) && valueBits > 0 && valueBits <= 128;
  if (!validValueBits) {
    result = null;
  } else if (def.op === LEGACY_OP.CONST || def.op === LEGACY_OP.ADDR) {
    try { result = BigInt(def.extra?.value ?? def.extra?.target); } catch { result = null; }
  } else if (def.op === LEGACY_OP.MOV && def.args?.length === 1) {
    childA = exactLegacyConstantEntry(def.args[0]?.value, active, observation, depth + 1, memo);
    cutOff = childA.cutOff;
    const inner = applyArgModifier(childA.result, def.args[0], valueBits);
    if (inner != null) {
      if (def.sub === 'trunc') result = BigInt.asUintN(valueBits, inner);
      else if (def.sub === 'zext') {
        const dstBits = valueBits;
        const srcBits = Number(def.args[0]?.bits || def.args[0]?.value?.bits || def.extra?.srcBits || 0);
        if (Number.isInteger(srcBits) && srcBits > 0 && srcBits <= dstBits) {
          result = BigInt.asUintN(dstBits, BigInt.asUintN(srcBits, inner));
        }
      }
      else if (def.sub == null || def.sub === 'copy' || def.sub === 'bitcast') result = inner;
    }
  } else if (def.op === LEGACY_OP.BIN && def.args?.length >= 2) {
    childA = exactLegacyConstantEntry(def.args[0]?.value, active, observation, depth + 1, memo);
    childB = exactLegacyConstantEntry(def.args[1]?.value, active, observation, depth + 1, memo);
    cutOff = childA.cutOff || childB.cutOff;
    const left = applyArgModifier(childA.result, def.args[0], valueBits);
    const right = applyArgModifier(childB.result, def.args[1], valueBits);
    if (left != null && right != null) {
      if (def.sub === 'add') result = left + right;
      else if (def.sub === 'sub') result = left - right;
      else if (def.sub === 'mul') result = left * right;
      else if (def.sub === 'and') result = left & right;
      else if (def.sub === 'or') result = left | right;
      else if (def.sub === 'xor') result = left ^ right;
      else if (def.sub === 'shl' || def.sub === 'lshr') {
        if (right >= 0n && right < BigInt(valueBits)) {
          result = def.sub === 'shl' ? (left << right) : (BigInt.asUintN(valueBits, left) >> right);
        }
      }
      if (result != null) result = BigInt.asUintN(valueBits, result);
    }
  }
  active.delete(value.id);
  const depInfo = result != null ? mergeExactConstantDeps(value, childA, childB) : { deps: null, depsOverflow: false };
  const entry = { result, deps: depInfo.deps, depsOverflow: depInfo.depsOverflow, cutOff: result == null && cutOff };
  if (cacheKey != null && (result != null || !cutOff)) {
    memo.set(cacheKey, entry);
  }
  return entry;
}

function exactLegacyConstant(value, active = new Set(), observation = null, depth = 0, memo = new Map()) {
  return exactLegacyConstantEntry(value, active, observation, depth, memo).result;
}

// The existing evaluator describes only reads it actually makes. Recursive
// evaluations are dependencies, not invented writes to their intermediate values.
function observeExactConstantRead(value, observation) {
  if (!value || !observation || observation.unavailable || observation.seen.has(value)) return;
  if (observation.inputs.length >= 512) { observation.unavailable = true; return; }
  try {
    observation.seen.add(value);
    const definition = value.def;
    if ((definition?.args?.length || 0) > 512) { observation.unavailable = true; return; }
    observation.inputs.push(Object.freeze({ value, definition, constant:value.const, bits:value.bits,
      op:definition?.op, sub:definition?.sub, extra:definition?.extra,
      literal:definition?.extra?.value, target:definition?.extra?.target,
      args:Object.freeze((definition?.args || []).map(argument => Object.freeze({ argument, value:argument?.value }))) }));
  } catch { observation.unavailable = true; }
}

export function propagateExactLegacyConstants(projected, history = null) {
  const observer = { records:[], expected:new WeakSet(), unavailable:new WeakSet() };
  const memo = new Map();
  for (const value of projected.values ?? []) {
    if (value.const != null) continue;
    const observation = { inputs:[], seen:new WeakSet(), unavailable:observer.records.length >= 1024 };
    const valueBits = Number(value.bits ?? 64);
    if (!Number.isSafeInteger(valueBits) || valueBits <= 0 || valueBits > 128) continue;
    const constant = exactLegacyConstant(value, new Set(), observation, 0, memo);
    if (constant != null) {
      const beforeConstant = value.const;
      value.const = BigInt.asUintN(valueBits, constant);
      if (history && !history.unavailable) {
        if (history.writes.length >= 4096) history.unavailable = true;
        else history.writes.push(Object.freeze({ object:value, key:'const', before:beforeConstant, after:value.const }));
      }
      const source = value.def;
      if (!source) continue;
      observer.expected.add(source);
      if (observation.unavailable) { observer.unavailable.add(source); continue; }
      observer.records.push(Object.freeze({ source, output:value, op:source.op, sub:source.sub, bits:value.bits,
        stage:'facade-exact-constants', round:0, ordinal:observer.records.length,
        beforeConstant, afterConstant:value.const, inputs:Object.freeze(observation.inputs),
        beforeInputs:Object.freeze(observation.inputs.map(input => input.value)) }));
    }
  }
  return observer;
}

// Only buildV2CompatFromLegacyModel can issue this facade's finalized records.
// A pure-data observer, a public constant, or copied event is not an issuer.
function sealFacadeConstantTransitions(projected, observer) {
  expectedFacadeConstantTransitions.set(projected, observer.expected);
  if (!observer.records.length) return;
  try {
    const written = new Map(observer.records.map(event => [event.output, event]));
    const valid = observer.records.filter(event => !observer.unavailable.has(event.source)
      && event.source.dst === event.output && event.output.const === event.afterConstant
      && event.inputs.every(input => input.value.def === input.definition && input.value.bits === input.bits
        && (input.value.const === input.constant || written.get(input.value)?.afterConstant === input.value.const)
        && input.definition?.op === input.op && input.definition?.sub === input.sub
        && input.definition?.extra === input.extra && input.definition?.extra?.value === input.literal
        && input.definition?.extra?.target === input.target
        && (input.definition?.args?.length || 0) === input.args.length
        && input.args.every((arg, index) => input.definition.args[index] === arg.argument && arg.argument?.value === arg.value)));
    const isCurrent = observeProjectedOperationData(projected, valid);
    facadeConstantTransitions.set(projected, new Map(valid.map(event => [event.source,
      Object.freeze({ source:event.source, events:Object.freeze([event]), isCurrent })])));
  } catch { recordFallback('ir-core:catch_L1418'); }
}

function canonicalAddressBase(value, active = new Set()) {
  if (!value || active.has(value.id)) return value;
  active.add(value.id);
  const def = value.def;
  if (def?.op === LEGACY_OP.MOV && def.args?.length === 1
      && (def.extra?.stateRead || def.extra?.stateWrite || def.sub == null || def.sub === 'copy' || def.sub === 'memory-forward')) {
    const inner = canonicalAddressBase(def.args[0]?.value, active);
    active.delete(value.id);
    return inner || value;
  }
  active.delete(value.id);
  return value;
}

/*
 * MemorySSA alias conclusions remain authoritative. This restores only the
 * legacy public location shape from already-proven precise address metadata.
 */
function publicLocationIdentity(location) {
  return Object.freeze({ key:location?.key ?? null, kind:location?.kind ?? null,
    disp:location?.disp ?? null, size:location?.size ?? null, baseId:location?.base?.id ?? null,
    regionId:location?.regionId ?? null, aliasUncertain:location?.aliasUncertain === true,
    compatibilityShapeOnly:location?.compatibilityShapeOnly === true });
}

function beforePublicLocation(projected, source, key) {
  try {
    const locations = projected.locations;
    if (Object.getPrototypeOf(locations) !== Map.prototype) return null;
    return { location:source.loc, identity:publicLocationIdentity(source.loc), extra:source.extra, locations, key,
      mapBeforePresent:Map.prototype.has.call(locations, key), mapBefore:Map.prototype.get.call(locations, key) };
  } catch { return null; }
}

function retainPublicLocation(observer, projected, source, before, details, history) {
  observer.sources.add(source); observer.count++;
  if (before) retainFacadeArgumentWrites([{ object:source, key:'loc', before:before.location },
    { object:source, key:'extra', before:before.extra }], history);
  else if (history) history.unavailable = true;
  if (!before || observer.records.length >= 1024 || (source.args?.length || 0) > 512) return;
  const values = [...new Set([source.addr?.base, details.base, ...source.args.map(arg => arg.value)].filter(Boolean))];
  const memorySources = details.memory?.provenance?.sourceEntityIds || [];
  if (memorySources.length > 512) return;
  let related = [];
  if (memorySources.length) {
    const byNodeId = instructionsBySemanticNodeIdFor(projected);
    for (let i = 0; i < memorySources.length; i += 1) {
      if (!byNodeId.has(memorySources[i])) return;
    }
    if (memorySources.length === 1) {
      related = byNodeId.get(memorySources[0]).map((item) => item.inst);
    } else {
      const seenIds = new Set();
      const matched = [];
      for (let i = 0; i < memorySources.length; i += 1) {
        const id = memorySources[i];
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const list = byNodeId.get(id);
        if (list) for (let j = 0; j < list.length; j += 1) matched.push(list[j]);
      }
      matched.sort((a, b) => a.pos - b.pos);
      related = matched.map((item) => item.inst);
    }
  }
  observer.records.push(Object.freeze({ source, output:source.dst, input:source.addr?.base,
    stage:'facade-public-location', ordinal:observer.count - 1, op:source.op, sub:source.sub,
    operation:details.operation, before:before.identity, after:publicLocationIdentity(source.loc),
    previousLocation:before.location, location:source.loc, extra:source.extra, address:source.addr,
    locations:before.locations, mapKey:before.key, mapBeforePresent:before.mapBeforePresent, mapBefore:before.mapBefore,
    mapAfter:Map.prototype.get.call(before.locations, before.key), mapWrite:details.mapWrite,
    base:details.base, stack:details.stack ? Object.freeze({ ...details.stack }) : null,
    memory:details.memory ?? null, proofContext:details.proofContext ?? null, related:Object.freeze(related),
    inputs:Object.freeze(values.map(value => Object.freeze({ value, definition:value.def }))),
    beforeInputs:Object.freeze(values),
    object:Object.freeze({ before:before.location, after:source.loc, displaced:before.mapBefore ?? null,
      related:Object.freeze(related) }),
  }));
}

function sealFacadeLocationHistory(projected, observer, escapes = null) {
  expectedFacadeLocations.set(projected, observer);
  if (!observer.count) return;
  try {
    const locations = projected.locations, size = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;
    if (Object.getPrototypeOf(locations) !== Map.prototype || Reflect.ownKeys(locations).length || size.call(locations) > 1024) return;
    const bindings = [...Map.prototype.entries.call(locations)];
    const following = (escapes?.records || []).filter(event => event.source.extra === event.afterExtra
      && event.source.memUse === event.afterUse && event.source.reachingStore === undefined);
    const valid = observer.records.filter(event => event.locations === locations && event.source.op === event.op
      && event.source.sub === event.sub && event.source.loc === event.location
      && (event.source.extra === event.extra || following.some(next => next.source === event.source && next.beforeExtra === event.extra))
      && event.source.addr === event.address && event.source.dst === event.output
      && event.inputs.every(input => input.value.def === input.definition));
    const output = observeProjectedOperationData(projected, [...valid.flatMap(event => [event,
      ...event.related.map(source => ({ source, beforeInputs:[] }))]), ...following]);
    const proofsCurrent = () => valid.every(event => !event.memory || event.base?.def?.op === LEGACY_OP.LOAD
      && event.base.def.memoryForwarding === event.memory && isCanonicalExactMemoryForwarding(event.memory,
        canonicalMemoryForwardingContextForLoad(event.memory, event.base.def, event.proofContext)));
    const bindingsCurrent = () => Object.getOwnPropertyDescriptor(projected, 'locations')?.value === locations
      && Object.getPrototypeOf(locations) === Map.prototype && !Reflect.ownKeys(locations).length
      && size.call(locations) === bindings.length && bindings.every(([key, value]) => Map.prototype.has.call(locations, key)
        && Map.prototype.get.call(locations, key) === value)
      && proofsCurrent();
    const isCurrent = Object.freeze(Object.assign(() => bindingsCurrent() && output(), {
      matchesThroughWrites:writes => bindingsCurrent() && output.matchesThroughWrites(writes),
    }));
    if (!isCurrent()) return;
    const history = Object.freeze({ events:Object.freeze(valid), isCurrent,
      completeness:valid.length === observer.count ? 'complete' : 'incomplete' });
    facadeLocationHistories.set(projected, { history, bySource:new Map(valid.map(event => [event.source,
      Object.freeze({ events:Object.freeze([event]), isCurrent })])) });
  } catch { recordFallback('ir-core:catch_L1533'); }
}

function restoreAapcs64PublicLocations(projected, history = null) {
  const observer = { records:[], sources:new WeakSet(), count:0 };
  for (const inst of projected.instructions ?? []) {
    if (inst.op !== LEGACY_OP.LOAD && inst.op !== LEGACY_OP.STORE) continue;
    if ((inst.loc?.kind !== LEGACY_MK.UNKNOWN && inst.loc?.kind !== LEGACY_MK.STACK) || inst.addr?.precise !== true || inst.addr.index != null) continue;
    const stack = legacyStackPointerProvenanceOf(inst.addr.base);
    if (stack?.must === true) {
      const offset = BigInt(stack.offset ?? 0n) + BigInt(inst.addr.disp ?? 0n);
      const size = inst.addr.size ?? inst.extra?.size ?? null;
      const existing = inst.loc?.kind === LEGACY_MK.STACK && inst.loc.disp != null && BigInt(inst.loc.disp) === offset
        && (inst.loc.size == null || size == null || Number(inst.loc.size) === Number(size)) ? inst.loc : null;
      const key = existing?.key ?? `stack:${offset.toString()}`;
      const before = beforePublicLocation(projected, inst, key);
      const loc = existing ?? {
        key,
        kind: LEGACY_MK.STACK,
        disp: offset,
        size,
        regionId: inst.loc?.regionId ?? null,
        origin: inst.loc?.origin ?? inst.addr?.origin ?? null,
        compatAbiPreservedAddress: true,
      };
      if (!existing) projected.locations?.set?.(key, loc);
      inst.loc = loc;
      inst.extra = { ...(inst.extra ?? {}), compatAbiPreservedAddress: true };
      retainPublicLocation(observer, projected, inst, before, { operation:existing ? 'reuse-stack-location' : 'replace-stack-location',
        base:inst.addr.base, stack, mapWrite:!existing }, history);
      continue;
    }
    const base = canonicalAddressBase(inst.addr.base);
    const traversedMemoryForward = (v) => {
      const seen = new Set();
      let cur = v;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        const def = cur.def;
        if (def?.op === LEGACY_OP.MOV && def.args?.length === 1) {
          if (def.sub === 'memory-forward') return true;
          if (def.extra?.stateRead || def.extra?.stateWrite || def.sub == null || def.sub === 'copy') {
            cur = def.args[0]?.value;
            continue;
          }
        }
        break;
      }
      return false;
    };
    const isForwardedArgBase = base?.kind === 'arg' && traversedMemoryForward(inst.addr.base);
    if (!isForwardedArgBase && (base?.def?.op !== LEGACY_OP.LOAD
        || !isCanonicalExactMemoryForwarding(base.def.memoryForwarding,
          canonicalMemoryForwardingContextForLoad(base.def.memoryForwarding, base.def,
            base.def.memoryForwardingContext ?? base.def.extra?.memoryForwardingContext)))) continue;
    const disp = BigInt(inst.addr.disp ?? 0n);
    const size = inst.addr.size ?? inst.extra?.size ?? null;
    const key = isForwardedArgBase
      ? `field:arg:${base.reg ?? base.id}+${disp.toString()}:s${size ?? '?'}`
      : `field:loaded:${base.id}+${disp.toString()}:s${size ?? '?'}`;
    const before = beforePublicLocation(projected, inst, key);
    const loc = {
      key,
      kind: LEGACY_MK.FIELD,
      base,
      disp,
      size,
      regionId: inst.loc?.regionId ?? null,
      origin: inst.loc?.origin ?? inst.addr?.origin ?? null,
      aliasUncertain: true,
      compatibilityShapeOnly: true,
    };
    projected.locations?.set?.(key, loc);
    inst.loc = loc;
    inst.extra = { ...(inst.extra ?? {}), compatibilityShapeOnly: true };
    retainPublicLocation(observer, projected, inst, before, { operation:'replace-field-location', base, mapWrite:true,
      memory: isForwardedArgBase ? null : base.def.memoryForwarding,
      proofContext: isForwardedArgBase ? null : (base.def.memoryForwardingContext ?? base.def.extra?.memoryForwardingContext) }, history);
  }
  return observer;
}

function abiBindingObserver(projected) {
  const observer = { records:[], sources:new WeakSet(), count:0, selection:null, batchObservation:null };
  try { observer.selection = observePreservedStateSelection(projected); } catch { recordFallback('ir-core:catch_L1617'); }
  return observer;
}

function beginAbiBinding(inst, descriptors, observer) {
  return { beforeArguments:inst.args, beforeExtra:inst.extra, descriptors, selections:[], remaining:512,
    available:!!observer.selection && observer.records.length < 1024
      && Array.isArray(inst.args) && inst.args.length <= 512 && Array.isArray(descriptors) && descriptors.length <= 512 };
}

function retainAbiSelection(binding, descriptor, index, reg, bits, selection, value, outcome) {
  if (!binding.available) return;
  binding.remaining -= (selection?.candidates.length || 0) + 1;
  if (binding.remaining < 0 || selection?.unavailable) { binding.available = false; return; }
  binding.selections.push(Object.freeze({ descriptor, index, reg, bits, value, outcome,
    candidates:selection?.candidates || Object.freeze([]) }));
}

function retainAbiBinding(projected, inst, binding, observer, history, direction, outcome) {
  observer.count++; observer.sources.add(inst);
  if (!binding.available || !history || history.unavailable) return;
  try {
    const values = [...new Set([...binding.beforeArguments.map(arg => arg?.value), ...inst.args.map(arg => arg?.value),
      ...binding.selections.flatMap(selection => selection.candidates.map(candidate => candidate.value))].filter(Boolean))];
    if (values.length > 512) return;
    const event = Object.freeze({ stage:'facade-abi-binding', source:inst, output:inst.dst, op:inst.op, sub:inst.sub,
      ordinal:observer.count - 1, direction, outcome,
      operation:direction === 'call' ? 'attach-canonical-call-arguments' : 'attach-canonical-function-return',
      beforeArguments:binding.beforeArguments, afterArguments:inst.args,
      beforeExtra:binding.beforeExtra, afterExtra:inst.extra, descriptors:binding.descriptors,
      selections:Object.freeze(binding.selections), returnReg:inst.returnReg ?? null, evidence:inst.returnEvidence ?? null,
      inputs:Object.freeze(values.map(value => Object.freeze({ value, definition:value.def }))), beforeInputs:Object.freeze(values),
      object:Object.freeze({ beforeArguments:binding.beforeArguments, beforeExtra:binding.beforeExtra,
        afterArguments:inst.args, afterExtra:inst.extra, descriptors:binding.descriptors, selections:Object.freeze(binding.selections) }) });
    observer.records.push(event);
  } catch { recordFallback('ir-core:catch_L1652'); }
}

function observeAbiBindingBatch(projected, observer, history) {
  if (!observer.records.length || !history || history.unavailable) return;
  try {
    const current = observeProjectedOperationData(projected, observer.records);
    observer.batchObservation = { current, offset:history.writes.length };
  } catch { recordFallback('ir-core:catch_L1660'); }
}

function sealFacadeAbiBindings(projected, calls, returns, typedResults, writes) {
  const expected = { count:calls.count + returns.count, sources:new WeakSet() };
  for (const inst of projected.instructions) if (calls.sources.has(inst) || returns.sources.has(inst)) expected.sources.add(inst);
  expectedFacadeAbiBindings.set(projected, expected);
  if (!expected.count || !writes || writes.unavailable) return;
  try {
    const valid = [], checks = [];
    for (const [observer, following, needsBatch] of [[calls, typedResults, true], [returns, null, false]]) {
      if (!observer.selection || !observer.records.length || !observer.selection(following)) continue;
      let batchCheck = null;
      if (needsBatch) {
        const observed = observer.batchObservation;
        if (!observed) continue;
        const chain = Object.freeze(writes.writes.slice(observed.offset));
        const current = Object.freeze(Object.assign(() => observed.current.matchesThroughWrites(chain), {
          matchesThroughWrites:followingWrites => Array.isArray(followingWrites) && followingWrites.length + chain.length <= PROJECTION_LIMITS.nodes
            && observed.current.matchesThroughWrites(combinedWriteList(chain, followingWrites)),
        }));
        if (!current()) continue;
        batchCheck = current;
      }
      checks.push(() => observer.selection(following));
      if (batchCheck) checks.push(batchCheck);
      for (const event of observer.records) valid.push(event);
    }
    if (!valid.length) return;
    const uses = [...new Set(valid.flatMap(event => event.beforeInputs))].map(value => value.uses);
    const output = observeProjectedOperationData(projected, [...valid, { beforeInputs:[], object:{ finalUses:uses } }]);
    const isCurrent = Object.freeze(Object.assign(() => output() && checks.every(check => check()), {
      matchesThroughWrites:followingWrites => output.matchesThroughWrites(followingWrites)
        && checks.every(check => check.matchesThroughWrites ? check.matchesThroughWrites(followingWrites) : check()),
    }));
    if (!output()) return;
    const history = Object.freeze({ events:Object.freeze(valid), isCurrent, completeness:valid.length === expected.count ? 'complete' : 'incomplete' });
    facadeAbiBindings.set(projected, { history, bySource:new Map(valid.map(event => [event.source,
      Object.freeze({ events:Object.freeze([event]), isCurrent })])) });
  } catch { recordFallback('ir-core:catch_L1699'); }
}

function attachCanonicalCallArguments(projected, history = null) {
  const observer = abiBindingObserver(projected);
  for (const inst of projected.instructions ?? []) {
    if (inst.op !== LEGACY_OP.CALL || !Array.isArray(inst.callArguments)) continue;
    const binding = beginAbiBinding(inst, inst.callArguments, observer);
    const before = observeFacadeArguments(inst, history);
    detachLegacyArguments(inst);
    const seen = new Set();
    const uncertainValueIds = [];
    let index = -1;
    for (const descriptor of inst.callArguments) {
      index++;
      const reg = descriptor?.reg == null ? null : String(descriptor.reg);
      if (!reg) { retainAbiSelection(binding, descriptor, index, reg, null, null, null, 'no-register'); continue; }
      const selection = binding.available ? { candidates:[], unavailable:false } : null;
      const bits = descriptor.bits ?? null;
      const value = selectReachingRegisterValue(projected, inst, reg, bits, null, selection);
      const duplicate = !!value && seen.has(value.id);
      retainAbiSelection(binding, descriptor, index, reg, bits, selection, value, !value ? 'no-reaching-value' : duplicate ? 'duplicate-value' : 'selected');
      if (!value || duplicate) continue;
      seen.add(value.id);
      inst.args.push({ value, bits:value.bits || descriptor.bits || 64 });
      if (!Array.isArray(value.uses)) value.uses = [];
      if (!value.uses.includes(inst)) value.uses.push(inst);
      if (descriptor?.possible === true || descriptor?.mustUse === false || descriptor?.exact === false) {
        uncertainValueIds.push(value.semanticSsaValueId ?? value.semanticValueId ?? value.id);
      }
    }
    inst.extra = {
      ...(inst.extra ?? {}),
      abiProjectedArgumentValueIds: inst.args.map((arg) => arg.value?.semanticSsaValueId ?? arg.value?.semanticValueId ?? arg.value?.id),
      abiPossibleArgumentValueIds: uncertainValueIds,
    };
    retainFacadeArgumentWrites(before, history);
    retainAbiBinding(projected, inst, binding, observer, history, 'call', inst.args.length ? 'bound' : 'empty');
  }
  observeAbiBindingBatch(projected, observer, history);
  return observer;
}

function typedResultIdentity(value) {
  if (!value) return null;
  return Object.freeze({ id:value.id, kind:value.kind, reg:value.reg ?? null, bits:value.bits ?? null,
    sourceEntityId:value.sourceEntityId ?? null, compatDerived:value.compatDerived ?? null,
    unknown:value.unknown === true, compatibilityShapeOnly:value.compatibilityShapeOnly === true });
}

function observeTypedResultSelection(projected) {
  const own = (object, key) => {
    const descriptor = object == null ? null : Object.getOwnPropertyDescriptor(object, key);
    if (descriptor && !Object.hasOwn(descriptor, 'value')) throw Error('typed-result-selection-accessor');
    return descriptor?.value;
  };
  const values = own(projected, 'values'), length = own(values, 'length');
  if (!Array.isArray(values) || !Number.isSafeInteger(length) || length > ABI_SELECTION_DIRECTORY_LIMIT) throw Error('typed-result-selection-budget');
  const fields = ['id', 'reg', 'sourceEntityId', 'def', 'version'];
  const facts = Array.from({ length }, (_, index) => {
    const value = own(values, String(index));
    return { value, fields:fields.map(key => own(value, key)) };
  });
  return () => {
    try { return own(projected, 'values') === values && own(values, 'length') === length
      && facts.every((fact, index) => own(values, String(index)) === fact.value
        && fields.every((key, i) => own(fact.value, key) === fact.fields[i])); }
    catch { return false; }
  };
}

function sealFacadeTypedResultHistory(projected, observer) {
  expectedFacadeTypedResults.set(projected, observer);
  if (!observer.count) return;
  try {
    const selection = observeTypedResultSelection(projected);
    const valid = observer.records.filter(event => event.source.op === LEGACY_OP.CALL && event.source.dst === event.output
      && event.output.def === event.source && event.output.reg === event.registerId && event.output.bits === event.bits
      && event.output.unknown === true && event.output.compatDerived === 'typed-abi-call-result'
      && event.source.returnReg === event.registerId && event.source.returnBits === event.bits
      && event.source.returnEvidence === event.evidence);
    const output = observeProjectedOperationData(projected, valid);
    const isCurrent = Object.freeze(Object.assign(() => selection() && output(), {
      matchesThroughWrites:writes => selection() && output.matchesThroughWrites(writes),
    }));
    if (!isCurrent()) return;
    const history = Object.freeze({ events:Object.freeze(valid), isCurrent,
      completeness:valid.length === observer.count ? 'complete' : 'incomplete' });
    facadeTypedResultHistories.set(projected, { history, bySource:new Map(valid.map(event => [event.source,
      Object.freeze({ events:Object.freeze([event]), isCurrent })])) });
  } catch { recordFallback('ir-core:catch_L1789'); }
}

function attachCanonicalTypedCallResults(projected, instructionByRow, adapter, options = {}, history = null) {
  const observer = { records:[], sources:new WeakSet(), count:0 };
  for (const inst of projected.instructions ?? []) {
    if (inst.op !== LEGACY_OP.CALL || inst.dst) continue;
    const decoded = instructionByRow.get(inst.row) ?? null;
    const prototype = (() => {
      try { return decoded == null ? null : options.callPrototypeFor?.(decoded.callTarget ?? null, decoded) ?? options.callPrototype ?? null; }
      catch { return null; }
    })();
    const result = adapter?.classifyCall?.({
      call:{ target:decoded?.callTarget ?? null, callPrototype:prototype },
    }) ?? null;
    // A legacy scalar destination is valid only for one complete canonical
    // register location. Aggregate/multi-register returns stay in the full
    // returnLocations metadata carried by the call node.
    const returnLocations = Array.isArray(result?.returnLocations) ? result.returnLocations : [];
    if (result?.unsupported === true
      || returnLocations.length !== 1
      || returnLocations[0]?.kind !== 'register'
      || returnLocations[0]?.aggregate === true
      || !result?.returnReg
      || String(returnLocations[0]?.reg ?? '') !== String(result.returnReg)) continue;
    const reg = String(result.returnReg);
    const bits = Number(result.returnBits || 64);
    const regValues = valuesByRegFor(projected).get(reg) ?? [];
    const candidates = [];
    let priorVersion = -1;
    for (let i = 0; i < regValues.length; i += 1) {
      const candidate = regValues[i];
      if (candidate?.reg !== reg) continue;
      const version = Number(candidate.version ?? -1);
      if (version > priorVersion) priorVersion = version;
      if (candidate.sourceEntityId === inst.semanticNodeId && candidate.def == null) {
        candidates.push(candidate);
      }
    }
    candidates.sort((left, right) => Number(right.id ?? -1) - Number(left.id ?? -1));
    const available = observer.records.length < 1024 && (projected.values?.length || 0) <= ABI_SELECTION_DIRECTORY_LIMIT
      && candidates.length <= 512 && (inst.args?.length || 0) <= 512;
    const before = available ? typedResultIdentity(candidates[0]) : null;
    const candidateHistory = available ? Object.freeze(candidates.map(value => Object.freeze({ value, before:typedResultIdentity(value) }))) : null;
    const value = candidates[0] ?? {
      id: (projected.values ?? []).length,
      vid: (projected.values ?? []).length + 1,
      kind: LEGACY_VK.DEF,
      reg,
      stateKey: null,
      version: priorVersion + 1,
      bits,
      def: null,
      uses: [],
      const: null,
      range: null,
      signed: null,
      nullable: null,
      type: null,
      label: reg,
      semanticValueId: null,
      semanticSsaValueId: null,
      sourceEntityId: inst.semanticNodeId,
      machineType: null,
      origin: inst.origin ?? null,
      compatibilityShapeOnly: true,
    };
    const valueList = projected.values, valueLengthBefore = valueList.length;
    const fields = available || history && !history.unavailable ? [
      ...['dst', 'returnReg', 'returnBits', 'returnEvidence', 'extra'].map(key => [inst, key]),
      ...['kind', 'reg', 'bits', 'def', 'unknown', 'undefined', 'clobbered', 'compatDerived'].map(key => [value, key]),
      ...(!candidates[0] ? [[valueList, String(valueLengthBefore)], [valueList, 'length']] : []),
    ].map(([object, key]) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      return { object, key, before:descriptor?.value, beforePresent:descriptor != null };
    }) : null;
    const removedFields = available ? Object.freeze(['undefined', 'clobbered'].filter(key => Object.hasOwn(value, key))) : null;
    if (!candidates[0]) projected.values.push(value);
    value.kind = LEGACY_VK.DEF;
    value.reg = reg;
    value.bits = bits;
    value.def = inst;
    value.unknown = true;
    delete value.undefined;
    delete value.clobbered;
    value.compatDerived = 'typed-abi-call-result';
    inst.dst = value;
    inst.returnReg = reg;
    inst.returnBits = bits;
    inst.returnEvidence = result.returnEvidence || `canonical-${adapter?.id || 'abi'}-call`;
    inst.extra = {
      ...(inst.extra ?? {}),
      compatTypedCallResult: true,
      compatTypedCallResultEvidence: inst.returnEvidence,
      returnLocations,
      returnPieces:result.returnPieces ?? null,
    };
    retainFacadeArgumentWrites(fields, history);
    observer.sources.add(inst); observer.count++;
    if (available) {
      const inputs = Object.freeze([...new Set(inst.args.map(arg => arg.value).filter(Boolean))]);
      observer.records.push(Object.freeze({ stage:'facade-typed-call-result', ordinal:observer.count - 1,
        source:inst, output:value, op:inst.op, sub:inst.sub,
        operation:candidates[0] ? 'attach-existing-typed-call-result' : 'attach-new-typed-call-result',
        before, after:typedResultIdentity(value), registerId:reg, bits, abiId:String(adapter?.id || 'abi'),
        evidence:inst.returnEvidence, candidates:candidateHistory, priorVersion, removedFields,
        valueList, valueLengthBefore, valueLengthAfter:valueList.length,
        valueWrites:Object.freeze(fields.filter(field => field.object === value).map(field => {
          const descriptor = Object.getOwnPropertyDescriptor(value, field.key);
          return Object.freeze({ ...field, after:descriptor?.value, afterPresent:descriptor != null });
        })),
        inputs:Object.freeze(inputs.map(value => Object.freeze({ value, definition:value.def }))), beforeInputs:inputs,
        object:Object.freeze({ candidates:candidateHistory, returnLocations, returnPieces:result.returnPieces ?? null }) }));
    }
  }
  return observer;
}

function valueMayCarryStackAddress(value, observation = null) {
  const proof = legacyStackPointerProvenanceOf(value);
  if (observation) observation.proof = proof ? Object.freeze({ ...proof }) : null;
  return proof?.must === true || proof?.may === true;
}

/*
 * Invalidate a legacy compatibility store link when an intervening call receives
 * a stack address. Canonical MemorySSA/forwarding evidence is not rewritten; this
 * conservative public-view clobber cannot issue a new alias or numeric theorem.
 */

function stackEscapeMemoryIdentity(memory) {
  return Object.freeze({ kind:memory?.kind ?? null, definitionId:memory?.definitionId ?? null,
    regionId:memory?.regionId ?? null, clobberingInstructionId:memory?.clobberingInstructionId ?? null,
    previousDefinitionId:memory?.previousDefinitionId ?? null, compatibilityDerived:memory?.compatibilityDerived === true,
    evidence:memory?.evidence ?? null });
}

function sealFacadeStackEscapeHistory(projected, observer) {
  expectedFacadeStackEscapes.set(projected, observer);
  if (!observer.count) return;
  try {
    const valid = observer.records.filter(event => event.source.op === LEGACY_OP.LOAD && event.source.dst === event.output
      && event.source.reachingStore === undefined && event.source.memUse === event.afterUse && event.source.extra === event.afterExtra
      && event.source.memoryForwarding === event.memory && event.call.op === LEGACY_OP.CALL
      && event.call.args[event.argumentIndex] === event.argument && event.argument.value === event.input
      && (event.proof?.must === true || event.proof?.may === true));
    if (!valid.length) return;
    const scanned = [...new Set(valid.flatMap(event => event.selection))];
    const output = observeProjectedOperationData(projected, [...valid,
      ...scanned.map(source => ({ source, beforeInputs:[] }))]);
    if (!output()) return;
    const history = Object.freeze({ events:Object.freeze(valid), isCurrent:output,
      completeness:valid.length === observer.count ? 'complete' : 'incomplete' });
    facadeStackEscapeHistories.set(projected, { history, bySource:new Map(valid.map(event => [event.source,
      Object.freeze({ events:Object.freeze([event]), isCurrent:output })])) });
  } catch { recordFallback('ir-core:catch_L1944'); }
}

function invalidateEscapedStackForwarding(projected, history = null) {
  const observer = { records:[], sources:new WeakSet(), count:0 };
  for (const load of projected.instructions ?? []) {
    if (load.op !== LEGACY_OP.LOAD || load.loc?.kind !== LEGACY_MK.STACK || !load.reachingStore) continue;
    const store = load.reachingStore;
    const block = projected.blocks?.[load.block];
    if (!block || store.block !== load.block) continue;
    let available = observer.records.length < 1024 && Array.isArray(block.insts) && block.insts.length <= 512;
    const tested = [];
    for (const inst of block.insts ?? []) {
      if (Number(inst.row) <= Number(store.row) || Number(inst.row) >= Number(load.row)) continue;
      if (inst.op !== LEGACY_OP.CALL) continue;
      if (!(inst.args ?? []).some((arg, index) => {
        const value = arg?.value;
        if (tested.length >= 512) available = false;
        const observed = available ? { call:inst, argument:arg, argumentIndex:index, value } : null;
        const matches = valueMayCarryStackAddress(value, observed);
        if (observed) tested.push(Object.freeze(observed));
        return matches;
      })) continue;
      const priorMemoryUse = load.memUse ?? null;
      const beforeExtra = load.extra;
      const fields = history && !history.unavailable ? ['reachingStore', 'memUse', 'extra'].map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(load, key);
        return { object:load, key, before:descriptor?.value, beforePresent:descriptor != null };
      }) : null;
      load.reachingStore = undefined;
      load.memUse = {
        kind:'clobber',
        definitionId:null,
        regionId:priorMemoryUse?.regionId ?? load.loc?.regionId ?? null,
        clobberingInstructionId:inst.id,
        previousDefinitionId:priorMemoryUse?.definitionId ?? null,
        compatibilityDerived:true,
        evidence:FACADE_STACK_ESCAPE_EVIDENCE,
      };
      load.extra = {
        ...(load.extra ?? {}),
        compatStackEscapeInvalidation:true,
        compatStackEscapeCallInstructionId:inst.id,
        canonicalMemoryUseKind:priorMemoryUse?.kind ?? null,
        canonicalMemoryDefinitionId:priorMemoryUse?.definitionId ?? null,
      };
      retainFacadeArgumentWrites(fields, history);
      observer.sources.add(load); observer.count++;
      if (available) {
        const selected = tested[tested.length - 1];
        const values = [...new Set([load.addr?.base, ...(store.args || []).map(arg => arg.value), ...tested.map(test => test.value)].filter(Boolean))];
        if (values.length <= 512) observer.records.push(Object.freeze({ source:load, output:load.dst, store, call:inst,
          op:load.op, sub:load.sub, stage:'facade-stack-escape', ordinal:observer.count - 1,
          operation:'invalidate-escaped-stack-forwarding', input:selected.value, proof:selected.proof,
          argument:selected.argument, argumentIndex:selected.argumentIndex,
          beforeUse:priorMemoryUse, afterUse:load.memUse, beforeExtra, afterExtra:load.extra,
          before:stackEscapeMemoryIdentity(priorMemoryUse), after:stackEscapeMemoryIdentity(load.memUse),
          memory:load.memoryForwarding, related:Object.freeze([...new Set([store, ...tested.map(test => test.call)])]),
          inputs:Object.freeze(values.map(value => Object.freeze({ value, definition:value.def }))), beforeInputs:Object.freeze(values),
          selection:block.insts, object:Object.freeze({ before:priorMemoryUse, beforeExtra, selection:block.insts, tested:Object.freeze(tested) }),
        }));
      }
      break;
    }
  }
  return observer;
}

function isCalleePreservedForReturn(adapter, reg) {
  if (!reg) return false;
  try {
    if (typeof adapter?.isCalleeSaved === 'function') return Boolean(adapter.isCalleeSaved(reg));
    if (Array.isArray(adapter?.calleeSavedRegisters)) return adapter.calleeSavedRegisters.includes(reg);
  } catch { recordFallback('ir-core:catch_L2017'); }
  return false;
}

function hasInterveningClobberingCall(projected, value, retInst, reg, adapter) {
  if (!projected || !value || !retInst || !reg) return false;
  const def = value.kind === LEGACY_VK.ARG ? null : (value.def ?? null);
  const defIsPhiInRetBlock = Boolean(def && def.op === LEGACY_OP.PHI && def.block === retInst.block);
  const defInRetBlock = Boolean(def && def.block === retInst.block);
  const retBlock = projected.blocks?.[retInst.block];
  const retInsts = Array.isArray(retBlock?.insts) ? retBlock.insts : [];
  const retIdx = retInsts.indexOf(retInst);
  const defIdx = defInRetBlock ? (defIsPhiInRetBlock ? -1 : retInsts.indexOf(def)) : -1;
  const preserved = isCalleePreservedForReturn(adapter, reg);
  const clobbersReg = (call) => {
    if (!call || call.op !== LEGACY_OP.CALL || call === def || call.dst === value) return false;
    if (call.dst?.reg === reg) return true;
    return !preserved;
  };
  for (let i = 0; i < retInsts.length; i += 1) {
    const inst = retInsts[i];
    if (retIdx >= 0 ? i >= retIdx : Number(inst.row) >= Number(retInst.row)) break;
    if (defInRetBlock && !defIsPhiInRetBlock) {
      if (defIdx >= 0 ? i <= defIdx : Number(inst.row) <= Number(def.row)) continue;
    }
    if (clobbersReg(inst)) return true;
  }
  if (defInRetBlock) return false;
  const blocks = Array.isArray(projected.blocks) ? projected.blocks : [];
  const defBlock = def?.block ?? 0;
  // Walk backwards from retInst.block predecessors to defBlock so any path
  // (including non-dominating diamond arms) carrying a clobbering CALL is caught.
  const canReachRet = new Set();
  const backStack = [];
  for (const pred of blocks[retInst.block]?.pred || blocks[retInst.block]?.preds || []) {
    if (!canReachRet.has(pred)) { canReachRet.add(pred); backStack.push(pred); }
  }
  while (backStack.length) {
    const cur = backStack.pop();
    if (cur === defBlock) continue;
    for (const pred of blocks[cur]?.pred || blocks[cur]?.preds || []) {
      if (!canReachRet.has(pred)) { canReachRet.add(pred); backStack.push(pred); }
    }
  }
  const fromDef = new Set([defBlock]);
  const fwdStack = [defBlock];
  while (fwdStack.length) {
    const cur = fwdStack.pop();
    for (const succ of blocks[cur]?.succ || blocks[cur]?.succs || []) {
      if (succ === retInst.block || fromDef.has(succ)) continue;
      if (canReachRet.has(succ)) { fromDef.add(succ); fwdStack.push(succ); }
    }
  }
  for (const blockIdx of fromDef) {
    if (blockIdx === retInst.block) continue;
    if (blockIdx !== defBlock && !canReachRet.has(blockIdx)) continue;
    const domInsts = blocks[blockIdx]?.insts;
    if (!Array.isArray(domInsts)) continue;
    const startIdx = (blockIdx === defBlock && def && def.op !== LEGACY_OP.PHI)
      ? domInsts.indexOf(def)
      : -1;
    for (let i = 0; i < domInsts.length; i += 1) {
      const inst = domInsts[i];
      if (blockIdx === defBlock && def && def.op !== LEGACY_OP.PHI) {
        if (startIdx >= 0 ? i <= startIdx : Number(inst.row) <= Number(def.row)) continue;
      }
      if (clobbersReg(inst)) return true;
    }
  }
  return false;
}

/**
 * Semantic IR return nodes carry the architectural control target (for A64 RET,
 * typically the link register). That is not a source-language return value.
 */
function attachCanonicalFunctionReturns(projected, adapter, options = {}, history = null) {
  const observer = abiBindingObserver(projected);
  const returnEvidence = (() => {
    try {
      const classified = adapter?.classifyFunctionReturn?.({
        functionPrototype:options.functionPrototype ?? null,
        returnType:options.returnType ?? null,
        returnClass:options.returnClass ?? null,
        returnBits:options.returnBits ?? null,
        returnsValue:options.returnsValue,
      });
      return classified?.evidence
        ?? (adapter?.id === 'aapcs64' ? 'prototype-aapcs64' : `canonical-${adapter?.id || 'abi'}-return`);
    } catch { return `canonical-${adapter?.id || 'abi'}-return`; }
  })();
  const locations = adapter?.returnLocations?.({
    functionPrototype:options.functionPrototype ?? null,
    returnType:options.returnType ?? null,
    returnClass:options.returnClass ?? null,
    returnBits:options.returnBits ?? null,
    returnsValue:options.returnsValue,
  }) ?? [];
  for (const inst of projected?.instructions ?? []) {
    if (inst.op !== LEGACY_OP.RET) continue;
    const binding = beginAbiBinding(inst, locations, observer);
    let outcome = 'no-scalar-location';
    const before = observeFacadeArguments(inst, history);
    try {
      detachLegacyArguments(inst);
      inst.returnReg = null;
      inst.returnEvidence = null;
      inst.extra = {
        ...(inst.extra ?? {}),
        abiReturnLocations:locations,
      };
      if (locations.length !== 1 || locations[0]?.kind !== 'register' || locations[0]?.aggregate === true) continue;
      const result = locations[0];
      const selection = binding.available ? { candidates:[], unavailable:false } : null;
      const bits = result.bits ?? null;
      const candidate = selectReachingRegisterValue(projected, inst, result.reg, bits, null, selection);
      const value = candidate && !hasInterveningClobberingCall(projected, candidate, inst, result.reg, adapter)
        ? candidate
        : null;
      outcome = value ? 'bound' : 'no-reaching-value';
      retainAbiSelection(binding, result, 0, result.reg, bits, selection, value, value ? 'selected' : 'no-reaching-value');
      if (!value) continue;
      inst.args = [{ value, bits:value.bits || result.bits || 64 }];
      if (!Array.isArray(value.uses)) value.uses = [];
      if (!value.uses.includes(inst)) value.uses.push(inst);
      inst.returnReg = result.reg;
      inst.returnEvidence = returnEvidence;
      inst.extra = {
        ...(inst.extra ?? {}),
        abiProjectedReturnValueId: value.semanticSsaValueId ?? value.semanticValueId ?? value.id,
        abiProjectedReturnEvidence: inst.returnEvidence,
      };
    } finally {
      retainFacadeArgumentWrites(before, history);
      retainAbiBinding(projected, inst, binding, observer, history, 'return', outcome);
    }
  }
  return observer;
}

function buildV2CompatFromLegacyModel(model, opts = {}) {
  if (!model?.instructions?.length) return null;
  const rowOfAddress = rowResolver(model, opts);
  const legacyCfg = opts.cfg ?? buildCfg(model, { rowOfAddress });
  const instructionByRow = new Map(model.instructions.map((instruction) => [instruction.row, instruction]));
  const rawNodes = [];
  const validNodeIndices = new Set();
  for (const node of legacyCfg.nodes) {
    const instructions = [];
    for (let row = node.startRow; row <= node.endRow; row++) {
      const instruction = instructionByRow.get(row);
      if (!instruction || instruction.data) continue;
      instructions.push({
        decoded: instruction,
        address: instruction.address,
        size: 4,
        mode: 'a64',
      });
    }
    const first = instructions[0]?.decoded?.address;
    if (first == null) continue;
    validNodeIndices.add(node.index);
    rawNodes.push({ node, first, instructions });
  }
  if (!rawNodes.length) return null;
  const machineEffectsContext = opts.machineEffectsContext ?? {
    pacRequested: opts.pacRequested ?? model.pacRequested ?? false,
    pacEnabled: opts.pacEnabled ?? model.pacEnabled ?? false,
  };
  const lastInstructionHasUnknownControl = (instructions) => {
    const last = instructions[instructions.length - 1];
    if (!last?.decoded) return false;
    try {
      const origin = { instructionIds: ['probe'], byteRanges: [{ start: `0x${BigInt(last.address ?? 0n).toString(16)}`, end: `0x${(BigInt(last.address ?? 0n) + 4n).toString(16)}` }] };
      const ctx = { ...machineEffectsContext, instructionId: 'probe', origin, mode: last.mode ?? 'a64' };
      const lifted = ARM64_ARCHITECTURE.liftDecodedExact
        ? ARM64_ARCHITECTURE.liftDecodedExact(last.decoded, ctx)
        : ARM64_ARCHITECTURE.liftExact({ ...last.decoded, instructionId: 'probe', origin, mode: last.mode ?? 'a64' }, ctx);
      return lifted == null || lifted.controlEffect?.kind === 'unknown';
    } catch {
      return false;
    }
  };
  const blocks = rawNodes.map(({ node, first, instructions }) => {
    const unknownTail = node.succ.some((s) => s.to >= 0 && validNodeIndices.has(s.to) && edgeKind(s) === 'fallthrough')
      && lastInstructionHasUnknownControl(instructions);
    return {
      key: `legacy-block-${node.index}`,
      startAddress: first,
      instructions,
      successors: node.succ
        .filter((successor) => successor.to >= 0 && validNodeIndices.has(successor.to))
        .map((successor) => {
          const kind = edgeKind(successor);
          return { to: `legacy-block-${successor.to}`, kind: unknownTail && kind === 'fallthrough' ? 'unknown' : kind };
        }),
    };
  });
  const binaryId = String(opts.binaryId ?? model.binaryId ?? ephemeralBinaryId(model));
  const sliceId = String(opts.sliceId ?? model.sliceId ?? (isLightweightIdentityActive() ? nextLightweightId('migration-slice') : `migration-slice-${stableDigest({ binaryId, architecture: 'arm64' })}`));
  const abiAdapter = opts.abiAdapter ?? canonicalCompatibilityAbiAdapter(opts, binaryId, sliceId);
  const result = buildSemanticV2CompatibilityPipeline({
    architecturePlugin: ARM64_ARCHITECTURE,
    decoderSemanticVersion: String(opts.decoderSemanticVersion ?? 'legacy-model-decoder-v1'),
    binaryId,
    sliceId,
    addressWidthBits: 64,
    canonicalStartIdentity: { address: model.startAddress ?? blocks[0].startAddress },
    entryBlockKey: (legacyCfg.entry >= 0 && validNodeIndices.has(legacyCfg.entry))
      ? `legacy-block-${legacyCfg.entry}`
      : blocks[0]?.key,
    blocks,
    abiAdapter,
    rootDescriptorProvider: aapcs64RegionRootDescriptorProvider(opts, abiAdapter),
    machineEffectsContext,
  }, {
    signal: opts.signal,
    functionReturn: {
      functionPrototype:opts.functionPrototype ?? null,
      returnType:opts.returnType ?? null,
      returnClass:opts.returnClass ?? null,
      returnBits:opts.returnBits ?? null,
      returnsValue:opts.returnsValue,
    },
    semanticIrOptions: opts.semanticIrOptions,
    ssaOptions: opts.ssaOptions,
    memorySsaOptions: opts.memorySsaOptions,
    compatOptions: {
      rowOfNode(node) {
        const address = node?.origin?.virtualRanges?.[0]?.start;
        return address == null ? null : rowOfAddress(address);
      },
      textOfNode(node) {
        const address = node?.origin?.virtualRanges?.[0]?.start;
        const row = address == null ? null : rowOfAddress(address);
        const instruction = row == null ? null : instructionByRow.get(row);
        return instruction ? `${instruction.mnemonic} ${instruction.operands ?? ''}`.trim() : `semantic-v2 ${node.kind}`;
      },
      ...(typeof opts.symbolFor === 'function' ? { symbolFor: opts.symbolFor } : {}),
      ...(opts.compatOptions ?? {}),
    },
  });
  if (typeof process !== 'undefined' && process.env?.HEX_DEBUG_C2_MEM === '1' && typeof process.stderr?.write === 'function') {
    process.stderr.write(JSON.stringify(result.memorySsa?.regions ?? [], null, 2) + '\n');
    process.stderr.write(JSON.stringify((result.memorySsa?.regions ?? []).filter((region) => region.kind === 'unknown').map((region) => {
      const sourceId = region.uncertaintyIdentity?.sourceEntityId;
      const node = result.semanticIr?.nodes?.find((candidate) => String(candidate.id) === String(sourceId));
      const addressId = node?.memory?.addressExpr?.valueId;
      const value = result.semanticIr?.values?.find((candidate) => String(candidate.id) === String(addressId));
      const definition = result.semanticIr?.nodes?.find((candidate) => String(candidate.id) === String(value?.definitionNodeId));
      const addressInputs = (definition?.inputs ?? []).map((inputId) => {
        const inputValue = result.semanticIr?.values?.find((candidate) => String(candidate.id) === String(inputId));
        const inputDefinition = result.semanticIr?.nodes?.find((candidate) => String(candidate.id) === String(inputValue?.definitionNodeId));
        return {
          valueId: inputValue?.id,
          valueKind: inputValue?.kind,
          definitionNodeId: inputValue?.definitionNodeId,
          definitionKind: inputDefinition?.kind,
          variable: inputDefinition?.variable?.physicalIdentity?.registerId ?? null,
        };
      });
      const stateUses = (result.ssa?.uses ?? []).filter((use) => String(use.sourceEntityId) === String(definition?.inputs?.[0] ?? sourceId));
      const readNodeIds = new Set(addressInputs.filter((input) => input.definitionKind === 'state-read').map((input) => String(input.definitionNodeId)));
      const readUses = (result.ssa?.uses ?? []).filter((use) => readNodeIds.has(String(use.sourceEntityId)));
      const readValueIds = new Set(readUses.map((use) => String(use.valueId)));
      const pointerValue = result.semanticIr?.values?.find((candidate) => String(candidate.id) === 'semantic_value_3badd2c473b95936bb72aa67d5fb1655');
      const pointerDefinition = result.semanticIr?.nodes?.find((candidate) => String(candidate.id) === String(pointerValue?.definitionNodeId));
      const scalarUses = (result.ssa?.uses ?? []).filter((use) => String(use.sourceEntityId) === String(node?.id));
      const relevantIds = new Set(scalarUses.map((use) => String(use.valueId)));
      return {
        region: { id: region.id, kind: region.kind, widthBits: region.widthBits },
        node: { id: node?.id, kind: node?.kind, inputs: node?.inputs, address: node?.memory?.addressExpr },
        addressValue: { id: value?.id, definitionNodeId: value?.definitionNodeId },
        addressDefinition: { id: definition?.id, kind: definition?.kind, inputs: definition?.inputs },
        addressInputs,
        scalarSsa: {
          uses: scalarUses.map((use) => ({ sourceEntityId: use.sourceEntityId, valueId: use.valueId, kind: use.proof?.kind, sem: use.proof?.sourceSemanticValueId })),
          definitions: (result.ssa?.definitions ?? []).filter((candidate) => relevantIds.has(String(candidate.valueId))).map((candidate) => ({ valueId: candidate.valueId, kind: candidate.kind, src: candidate.sourceEntityId, proof: candidate.proof?.kind, sem: candidate.proof?.sourceSemanticValueId })),
        },
        readSsa: {
          uses: readUses.map((use) => ({ sourceEntityId: use.sourceEntityId, valueId: use.valueId, kind: use.proof?.kind, sem: use.proof?.sourceSemanticValueId })),
          definitions: (result.ssa?.definitions ?? []).filter((candidate) => readValueIds.has(String(candidate.valueId))).map((candidate) => ({ valueId: candidate.valueId, kind: candidate.kind, src: candidate.sourceEntityId, proof: candidate.proof?.kind, sem: candidate.proof?.sourceSemanticValueId })),
        },
        pointerSource: {
          value: pointerValue ? { id: pointerValue.id, definitionNodeId: pointerValue.definitionNodeId, variableKey: pointerValue.variableKey } : null,
          definition: pointerDefinition ? { id: pointerDefinition.id, kind: pointerDefinition.kind, variable: pointerDefinition.variable?.physicalIdentity?.registerId ?? null, inputs: pointerDefinition.inputs } : null,
        },
        stateUses,
      };
    }), null, 2) + '\n');
    process.stderr.write(JSON.stringify(result.memorySsa?.accessMetadata?.filter((item) => item.entityKind === 'use' && item.sourceKind === 'load').map((item) => ({
      id: item.memorySsaEntityId,
      node: item.nodeId,
      region: item.regionId,
      range: item.byteRange,
      proof: item.rangeProof,
      coverage: result.memorySsa.byteCoverage?.find((coverage) => String(coverage.useId) === String(item.memorySsaEntityId)),
    })), null, 2) + '\n');
  }
  const stateSource = projectedStateTransitionCandidates(result.legacyV1);
  const operationGroups = [
    { read:projectedConstantTransitionCandidate, candidates:new Map(), target:facadeProjectedConstants },
    { read:projectedMemoryOperandTransitionCandidate, candidates:new Map(), target:facadeProjectedMemoryOperands },
    { read:projectedRegisterStateBindingCandidate, candidates:new Map(), target:facadeRegisterStateBindings },
    { read:projectedReturnFaultBindingCandidate, candidates:new Map(), target:facadeReturnFaultBindings },
  ];
  const operationChecks = new Map();
  for (const source of result.legacyV1.instructions) {
    for (const { read, candidates } of operationGroups) {
      const candidate = read(result.legacyV1, source);
      if (!candidate) continue;
      if (!operationChecks.has(candidate.isCurrent)) operationChecks.set(candidate.isCurrent, candidate.isCurrent());
      if (operationChecks.get(candidate.isCurrent)) candidates.set(source, candidate);
    }
  }
  const currentStateSource = stateSource?.isCurrent() ? stateSource : null;
  const stateHistory = { source:currentStateSource, writes:[], unavailable:false };
  const preservedStateObserver = restoreCanonicalPreservedStateReads(result.legacyV1, abiAdapter, stateHistory);
  const locationObserver = restoreAapcs64PublicLocations(result.legacyV1, stateHistory);
  const constantObserver = propagateExactLegacyConstants(result.legacyV1, stateHistory);
  const callBindingObserver = attachCanonicalCallArguments(result.legacyV1, stateHistory);
  const typedResultObserver = attachCanonicalTypedCallResults(result.legacyV1, instructionByRow, abiAdapter, opts, stateHistory);
  const stackEscapeObserver = invalidateEscapedStackForwarding(result.legacyV1, stateHistory);
  const returnBindingObserver = attachCanonicalFunctionReturns(result.legacyV1, abiAdapter, opts, stateHistory);
  sealFacadeStateTransitions(result.legacyV1, stateHistory);
  sealFacadeProjectedOperations(result.legacyV1, stateHistory, operationGroups);
  sealFacadeConstantTransitions(result.legacyV1, constantObserver);
  sealFacadePreservedStateHistory(result.legacyV1, preservedStateObserver, constantObserver, typedResultObserver);
  sealFacadeLocationHistory(result.legacyV1, locationObserver, stackEscapeObserver);
  sealFacadeTypedResultHistory(result.legacyV1, typedResultObserver);
  sealFacadeStackEscapeHistory(result.legacyV1, stackEscapeObserver);
  sealFacadeAbiBindings(result.legacyV1, callBindingObserver, returnBindingObserver, typedResultObserver, stateHistory);
  if (typeof process !== 'undefined' && process.env?.HEX_DEBUG_C2_LEGACY === '1' && typeof process.stderr?.write === 'function') {
    process.stderr.write(JSON.stringify(result.legacyV1.instructions.filter((item) => item.op === 'load').map((item) => ({
      row: item.row,
      loc: item.loc?.key,
      fwd: item.memoryForwarding?.status,
      reason: item.memoryForwarding?.reason,
      reach: item.reachingStore?.row,
      context: item.memoryForwardingContext,
    })), null, 2) + '\n');
  }
  if (result.legacyV1 && abiAdapter) irAbiAdapters.set(result.legacyV1, abiAdapter);
  lastSemanticV2Instrumentation = result.instrumentation;
  return result.legacyV1;
}

/**
 * Explicit semantic-engine dispatch. No v2 exception is caught and rerouted to
 * legacy; semantic-v2-compat either returns its compatibility projection or
 * fails/returns explicit unknowns from the v2 pipeline.
 */
export function buildIR(model, opts = {}) {
  const mode = normalizeMode(opts.semanticMigrationMode);
  if (mode === SEMANTIC_V2_MIGRATION_MODES.LEGACY) return buildLegacyIR(model, opts);
  lastSemanticV2Instrumentation = null;
  return buildV2CompatFromLegacyModel(model, opts);
}
