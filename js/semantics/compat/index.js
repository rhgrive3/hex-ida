import {
  canonicalAddress,
  createBlockId,
  createFunctionId,
  createInstructionId,
  deepFreeze,
  isLightweightIdentityActive,
  nextLightweightId,
  stableDigest,
  stableStringify,
} from '../../core/identity/index.js';
import { appendTransform, createTransformRecord, createOriginSet, mergeOriginSets } from '../../core/identity/origin.js';
import { abiResultInvalidState, canonicalAbiEvidence } from '../../targets/abi/evidence.js';
import { createPhysicalStateVariable } from '../ir/normalize-effects.js';
import { classifySemanticMemoryRegion, canonicalMemoryPointerRegionEvidence } from '../../analysis/alias/regions-v2.js';
import { createPhase7AliasSolver } from '../../analysis/alias/solver.js';
import { createSemanticCfg } from '../cfg/index.js';
import {
  createMachineEffectBundle,
  validateMachineEffectBundle,
} from '../effects/index.js';
import {
  SEMANTIC_IR_SCHEMA_VERSION,
  SEMANTIC_IR_DEFAULT_BUDGET,
  createSemanticIrFunction,
  lowerMachineEffectBundleToSemanticIr,
  lowerMachineEffectBundleToSemanticIrFragment,
} from '../ir/index.js';
import {
  SEMANTIC_SSA_BUILD_VERSION,
  buildSemanticSsa,
  canonicalSemanticSsaProducerBinding,
  validateSemanticSsa,
} from '../ssa/index.js';
import {
  MEMORY_SSA_BUILD_VERSION,
  buildMemorySsa,
  canonicalSnapshotId,
  validateMemorySsa,
} from '../memoryssa/index.js';
import { projectSemanticIrV2ToLegacyV1, observeProjectedOperationData, projectedStateTransitionCandidates } from './semantic-ir-v2-to-v1.js';
import { buildStateProjectionIndex, legacyPublicStateIdentity } from './semantic-ir-v2-to-v1-core.js';

export {
  MACHINE_EFFECTS_V1_COMPAT,
  lowerMachineEffectsToLegacyV1,
} from './machine-effects-to-v1.js';
export {
  SEMANTIC_IR_V2_V1_COMPAT,
  projectSemanticIrV2ToLegacyV1,
} from './semantic-ir-v2-to-v1.js';

export const SEMANTIC_V2_MIGRATION_MODES = Object.freeze({
  LEGACY: 'legacy-v1',
  V2_COMPAT: 'semantic-v2-compat',
  SHADOW_DIFFERENTIAL: 'semantic-v2-shadow-differential',
});

export const SEMANTIC_V2_COMPAT_PIPELINE_VERSION = '1.7.0';
export const SEMANTIC_V2_COMPAT_PATH = Object.freeze([
  'machine-effects',
  'semantic-ir-v2',
  'scalar-ssa',
  'region-resolver',
  'memoryssa',
  'v1-compat',
]);

const COMPLETENESS_RANK = Object.freeze({ complete: 0, partial: 1, unknown: 2 });
const UNKNOWN_CATEGORIES = Object.freeze(['registers', 'flags', 'memory', 'control', 'faults', 'other']);

// Only this pipeline computes and validates the canonical SSA before issuing
// these local assignment bindings. A public projector given copied SSA cannot
// acquire them by copying proof descriptions or matching semantic IDs.
const registerStateBindings = new WeakMap();
const registerStateContexts = new WeakMap();
const canonicalStateObligations = new WeakMap();
const returnFaultBindings = new WeakMap();
const canonicalFaultObligations = new WeakMap();
// Private producer association: only a legacy projection issued by this exact
// compatibility pipeline can recover the canonical Semantic IR source and the
// digest that was already authority-bound by the SSA producer. Copies/forgeries
// have no WeakMap entry.
const legacySemanticSourceBindings = new WeakMap();

export function canonicalLegacySemanticSourceBinding(projected) {
  return projected != null && typeof projected === 'object'
    ? legacySemanticSourceBindings.get(projected) ?? null
    : null;
}
export function projectedCanonicalFaultObligations(projected) {
  return canonicalFaultObligations.get(projected) ?? null;
}
export function projectedReturnFaultBindingCandidate(projected, instruction) {
  return returnFaultBindings.get(projected)?.get(instruction) ?? null;
}
export function projectedReturnFaultBindingCandidates(projected) {
  return Object.freeze([...(returnFaultBindings.get(projected)?.values() ?? [])]);
}

// A bundle association issued where canonical nodes and their actual projection
// coexist. This is not a no-fault proof; the executor and solver still own that.
function isSafeJsonPrimitive(value) {
  if (value === null || value === undefined) return true;
  const t = typeof value;
  return t === 'boolean' || t === 'string' || (t === 'number' && Number.isFinite(value));
}
function isUnsafeJsonValue(value) {
  const t = typeof value;
  return t === 'bigint' || t === 'symbol' || t === 'function' || (t === 'number' && !Number.isFinite(value));
}
function sameCanonicalJson(a, b, depth = 0) {
  if (isSafeJsonPrimitive(a) && isSafeJsonPrimitive(b)) return a === b;
  if (isUnsafeJsonValue(a) || isUnsafeJsonValue(b)) return stableStringify(a) === stableStringify(b);
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (depth > 32 || typeof a.toJSON === 'function' || typeof b.toJSON === 'function') {
    return stableStringify(a) === stableStringify(b);
  }
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) {
    const protoA = Object.getPrototypeOf(a);
    const protoB = Object.getPrototypeOf(b);
    if ((!aArr && protoA !== Object.prototype && protoA !== null) || (!bArr && protoB !== Object.prototype && protoB !== null)) {
      return stableStringify(a) === stableStringify(b);
    }
    return false;
  }
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const av = a[i];
      const bv = b[i];
      if (isUnsafeJsonValue(av) || isUnsafeJsonValue(bv)) return stableStringify(a) === stableStringify(b);
      if (!sameCanonicalJson(av === undefined ? null : av, bv === undefined ? null : bv, depth + 1)) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  const protoB = Object.getPrototypeOf(b);
  if ((protoA !== Object.prototype && protoA !== null) || (protoB !== Object.prototype && protoB !== null)) {
    return stableStringify(a) === stableStringify(b);
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  let aCount = 0;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i];
    const av = a[k];
    if (av === undefined) continue;
    if (isUnsafeJsonValue(av)) return stableStringify(a) === stableStringify(b);
    aCount += 1;
    if (!Object.hasOwn(b, k)) return false;
    const bv = b[k];
    if (isUnsafeJsonValue(bv)) return stableStringify(a) === stableStringify(b);
    if (bv === undefined) return false;
    if (!sameCanonicalJson(av, bv, depth + 1)) return false;
  }
  let bCount = 0;
  for (let i = 0; i < bKeys.length; i += 1) {
    const bv = b[bKeys[i]];
    if (bv === undefined) continue;
    if (isUnsafeJsonValue(bv)) return stableStringify(a) === stableStringify(b);
    bCount += 1;
  }
  return aCount === bCount;
}
function sealReturnFaultBindings(projected, ir, ssa, context, loweredSources) {
  const obligations = ir.nodes.filter(node => node.attributes?.machineEffects?.possibleFaults?.length);
  canonicalFaultObligations.set(projected, Object.freeze(obligations));
  if (!obligations.length || ir.completeness !== 'complete' || projected.functionId !== ir.functionId) return;
  try {
    const groups = new Map(), sources = new Map(), records = [], returnUses = new Map(), expectedCounts = new Map();
    for (const { bundle } of loweredSources.values()) expectedCounts.set(bundle, (expectedCounts.get(bundle) ?? 0) + 1);
    for (const use of ssa.uses) if (use.proof?.roles?.includes('return-target')) {
      if (!returnUses.has(use.sourceEntityId)) returnUses.set(use.sourceEntityId, []);
      returnUses.get(use.sourceEntityId).push(use);
    }
    for (const node of ir.nodes) {
      const lowering = loweredSources.get(node.id);
      if (!lowering || !sameCanonicalJson(node.attributes?.machineEffects, lowering.node.attributes?.machineEffects)
          || !sameCanonicalJson(node.sourceEffectIds, lowering.node.sourceEffectIds)) continue;
      if (!groups.has(lowering.bundle)) groups.set(lowering.bundle, []);
      groups.get(lowering.bundle).push(node);
    }
    for (const source of projected.instructions) {
      if (!sources.has(source.semanticNodeId)) sources.set(source.semanticNodeId, []);
      sources.get(source.semanticNodeId).push(source);
    }
    for (const [machineBundle, nodes] of groups) {
      if (nodes.length !== expectedCounts.get(machineBundle) || machineBundle.controlEffect.kind !== 'return'
          || machineBundle.completeness !== 'exact') continue;
      const returns = nodes.filter(node => node.kind === 'return');
      if (returns.length !== 1) continue;
      const canonicalReturn = returns[0], metadata = canonicalReturn.metadata?.returnControlTarget;
      const machine = canonicalReturn.attributes?.machineEffects;
      if (metadata?.state !== 'resolved' || !machine?.possibleFaults?.length
          || !sameCanonicalJson(canonicalReturn.attributes?.machineControlEffect, machineBundle.controlEffect)
          || !sameCanonicalJson(metadata, loweredSources.get(canonicalReturn.id).node.metadata?.returnControlTarget)
          || !sameCanonicalJson(machine.possibleFaults, machineBundle.possibleFaults)) continue;
      const uses = returnUses.get(canonicalReturn.id);
      if (uses?.length !== 1 || uses[0].proof.sourceSemanticValueId !== metadata.valueId) continue;
      const faultIdentity = stableStringify(machine.possibleFaults), members = [];
      for (const node of nodes) {
        const candidates = sources.get(node.id), effect = node.attributes?.machineEffects;
        const source = candidates?.length === 1 ? candidates[0] : null;
        const op = { 'state-read':'mov', 'state-write':'mov', const:'const', return:'ret' }[node.kind];
        if (!source || !op || source.op !== op || node.blockId !== canonicalReturn.blockId
            || node.completeness !== 'complete' || effect?.bundleCompleteness !== 'exact'
            || effect.architectureId !== machine.architectureId || effect.mode !== machine.mode
            || !sameCanonicalJson(effect.possibleFaults, machine.possibleFaults)
            || source.extra?.semanticNodeId !== node.id || source.extra?.completeness !== 'complete'
            || !sameCanonicalJson(source.extra.attributes, node.attributes)) break;
        members.push(Object.freeze({ source, canonicalNode:node }));
      }
      if (members.length !== nodes.length) continue;
      const source = members.find(member => member.canonicalNode === canonicalReturn).source;
      const target = source.returnTargetValue, binding = source.extra.returnControlTarget;
      if (!target || !sameCanonicalJson(binding, metadata)
          || source.extra.returnControlTargetValueId !== metadata.valueId) continue;
      // Compaction already recorded the actual target replacement. Consume that
      // issued transition instead of resolving register/temporary names again.
      const aliases = projectedStateTransitionCandidates(projected);
      const alias = aliases?.get(source)?.events.find(event => event.kind === 'resolve-state-alias'
        && event.object === source && event.key === 'returnTargetValue' && event.path === 'returnTargetValue'
        && event.before?.semanticValueId === metadata.valueId && event.after === target);
      if (target.semanticValueId !== metadata.valueId && !(alias && aliases.isCurrent())) continue;
      const bundle = Object.freeze({ machineBundle, canonicalReturn, source, target, sourceValueId:metadata.valueId,
        ssaUse:uses[0], instructionId:machine.instructionId, faultIdentity, members:Object.freeze(members) });
      const bindingCurrent = () => source.returnTargetValue === target && source.extra?.returnControlTarget === binding
        && source.extra?.returnControlTargetValueId === metadata.valueId;
      for (const member of members) records.push({ schemaVersion:'hex-projected-return-fault/v1', context,
        ...member, bundle, beforeInputs:member.source === source ? [target] : [], bindingCurrent });
    }
    if (!records.length) return;
    const isCurrent = observeProjectedOperationData(projected, records);
    returnFaultBindings.set(projected, new Map(records.map(record => [record.source,
      Object.freeze({ ...record, beforeInputs:Object.freeze(record.beforeInputs), isCurrent })])));
  } catch { /* Missing association retains the original canonical fault obligation. */ }
}
export function projectedCanonicalStateObligations(projected) {
  return canonicalStateObligations.get(projected) ?? null;
}
export function projectedRegisterStateContext(projected) {
  return registerStateContexts.get(projected) ?? null;
}
export function projectedRegisterStateBindingCandidate(projected, instruction) {
  return registerStateBindings.get(projected)?.get(instruction) ?? null;
}
export function projectedRegisterStateBindingCandidates(projected) {
  return Object.freeze([...(registerStateBindings.get(projected)?.values() ?? [])]);
}
function sealRegisterStateBindings(projected, ir, ssa, context) {
  // Capture the complete canonical read/write inventory before eligibility
  // filtering. In particular, a flag-only projection must not look stateless
  // merely because no register binding can be issued for it.
  canonicalStateObligations.set(projected, Object.freeze(ir.nodes.filter(node =>
    ['state-read', 'state-write'].includes(node.kind))));
  try {
    if (ir.completeness !== 'complete' || projected.functionId !== ir.functionId) return;
    const nodes = new Map(ir.nodes.map(node => [node.id, node]));
    const index = buildStateProjectionIndex(ssa), records = [];
    for (const source of projected.instructions) {
      const node = nodes.get(source.semanticNodeId), extra = source.extra;
      if (!node || !['state-read','state-write'].includes(node.kind)
          || node.variable?.kind !== 'physical-state' || node.variable.physicalIdentity?.kind !== 'register'
          || source.op !== 'mov' || source.sub != null || source.args?.length !== 1
          || extra?.completeness !== 'complete' || !source.dst || source.dst.def !== source) continue;
      const read = node.kind === 'state-read', key = read ? 'stateRead' : 'stateWrite';
      if (node.inputs.length !== (read ? 0 : 1) || node.outputs.length !== (read ? 1 : 0)) continue;
      const fact = read ? index.readUseByNodeId.get(node.id) : index.writeDefinitionByNodeId.get(node.id);
      const input = source.args[0]?.value, output = source.dst;
      const proofKey = read ? 'stateReadProof' : 'stateWriteProof';
      const identity = legacyPublicStateIdentity(node.variable);
      const machine = node.attributes?.machineEffects;
      if (!fact || !input || !Number.isSafeInteger(input.bits) || input.bits < 1 || input.bits > 64
          || output.bits !== input.bits || fact.proof?.machineType?.widthBits !== input.bits
          || source.args[0].bits != null && source.args[0].bits !== input.bits
          || extra.publicStateIdentity !== identity || extra.semanticNodeId !== node.id
          || !sameCanonicalJson(extra[key], node.variable)
          || !sameCanonicalJson(extra[proofKey], fact.proof)
          || !sameCanonicalJson(extra.attributes, node.attributes)
          || machine?.bundleCompleteness !== 'exact'
          || machine.operationKind !== (read ? 'register-read' : 'register-write')) continue;
      const stateAliases = read && input.semanticSsaValueId !== fact.valueId ? projectedStateTransitionCandidates(projected) : null;
      const ssaAlias = stateAliases?.get(source)?.events.find(event => event.kind === 'resolve-state-alias'
        && event.object === source.args[0] && event.key === 'value' && event.path === 'args:0'
        && event.before?.semanticSsaValueId === fact.valueId && event.after === input);
      if (read ? input.semanticSsaValueId !== fact.valueId && !(ssaAlias && stateAliases.isCurrent()) || output.semanticValueId !== node.outputs[0]
          || extra.reachingStateSsaValueId !== fact.valueId || extra.localPhysicalViewProjection === true
        : fact.kind !== 'definition' || input.semanticValueId !== node.inputs[0]
          || output.semanticSsaValueId !== fact.valueId || extra.stateSsaDefinitionId !== fact.definitionId) continue;
      const state = extra[key], proof = extra[proofKey], attributes = extra.attributes, bits = input.bits;
      // Actual facade writes may change unrelated presentation or ABI fields;
      // they cannot replace the state assignment's original operands or facts.
      const bindingCurrent = () => source.op === 'mov' && source.sub == null && source.dst === output
        && output.def === source && source.args?.length === 1 && source.args[0]?.value === input
        && input.bits === bits && output.bits === bits && source.extra?.[key] === state
        && source.extra?.[proofKey] === proof && source.extra?.attributes === attributes
        && source.extra?.publicStateIdentity === identity && source.extra?.completeness === 'complete';
      records.push({ schemaVersion:'hex-projected-register-state/v1', context,
        source, input, output, beforeInputs:[...new Set([input, output, ...(ssaAlias?.beforeInputs ?? [])])], kind:node.kind,
        state, canonicalNode:node, ssaFact:fact, ssaAlias:ssaAlias ?? null, bindingCurrent });
    }
    if (!records.length) return;
    const isCurrent = observeProjectedOperationData(projected, records);
    registerStateBindings.set(projected, new Map(records.map(record => [record.source,
      Object.freeze({ ...record, beforeInputs:Object.freeze(record.beforeInputs), isCurrent })])));
    registerStateContexts.set(projected, context);
  } catch { /* Missing bounded producer observation never authorizes state effects. */ }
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
function array(value, code) {
  if (!Array.isArray(value)) fail(code);
  return value;
}
function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('semantic-v2-integration-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}
function integerBytes(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}
function instructionAddress(item) {
  const raw = item.address ?? item.decoded?.address;
  if (raw == null) fail('semantic-v2-integration-instruction-address-required');
  try { return BigInt(raw); }
  catch { fail('semantic-v2-integration-invalid-instruction-address'); }
}
function instructionLength(item, architecturePlugin) {
  return integerBytes(item.size ?? item.decoded?.size ?? architecturePlugin.fixedInstructionSize) ?? null;
}
function originWithInstruction(item, instructionId, architecturePlugin) {
  const address = instructionAddress(item);
  const length = instructionLength(item, architecturePlugin);
  const generated = createOriginSet({
    instructionIds: [instructionId],
    ...(length == null ? {} : { virtualRanges: [{ start: address, end: address + BigInt(length) }] }),
  });
  return mergeOriginSets(item.origin ?? item.decoded?.origin ?? createOriginSet({}), generated);
}
function unknownBundle({ architecturePlugin, instructionId, mode, origin }) {
  return createMachineEffectBundle({
    instructionId,
    architectureId: architecturePlugin.id,
    mode,
    operations: [],
    controlEffect: { kind: 'unknown', reason: 'architecture-lifter-returned-no-exact-effects' },
    possibleFaults: [],
    origin,
    completeness: 'unknown',
    unknownEffects: {
      categories: UNKNOWN_CATEGORIES,
      reason: 'architecture-lifter-returned-no-exact-effects',
      preservation: 'not-assumed',
    },
    metadata: { phase: 3, explicitUnknown: true },
  });
}
function mergeById(map, item, code) {
  const prior = map.get(item.id);
  if (!prior) {
    map.set(item.id, item);
    return;
  }
  if (stableStringify(prior) !== stableStringify(item)) fail(code);
}
function promotedCompleteness(current, next) {
  return COMPLETENESS_RANK[next] > COMPLETENESS_RANK[current] ? next : current;
}
function targetAddress(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
  if (String(target.kind ?? '') !== 'absolute-address' || target.value == null) return null;
  try { return canonicalAddress(target.value); }
  catch { return null; }
}
function bundleTargets(bundle) {
  const control = bundle.controlEffect;
  const targets = [];
  if (control.target != null) targets.push(control.target);
  for (const target of control.targets ?? []) targets.push(target);
  if (control.fallthrough != null) targets.push(control.fallthrough);
  return targets;
}
function conditionalFallthroughTarget(control, instructionId) {
  if (control.fallthrough != null) return control.fallthrough;
  if (Array.isArray(control.targets) && control.targets.length === 2) return control.targets[1];
  return { kind: 'fallthrough-continuation', instructionId };
}
function semanticEdgeKind(node, index) {
  if (node.kind === 'branch') return 'branch';
  if (node.kind === 'conditional-branch') return index === 0 ? 'conditional-true' : 'conditional-false';
  if (node.kind === 'switch') return 'switch-case';
  if (node.kind === 'unknown-control-effect'
      && node.attributes?.indirectControl?.targetState === 'candidate') return 'indirect-candidate';
  return 'unknown';
}

function filterUnresolvedConditionalFallthrough(fragment, bundle, controlTargets, blockByAddress, context = {}) {
  const control = bundle.controlEffect;
  if (control.kind !== 'conditional-branch' || !Array.isArray(fragment.nodes)) return fragment;
  const rawTargets = control.targets?.length
    ? [...control.targets]
    : control.target == null ? [] : [control.target];
  if (control.fallthrough != null || rawTargets.length < 2) {
    rawTargets.push(conditionalFallthroughTarget(control, bundle.instructionId));
  }
  const fallthrough = rawTargets[rawTargets.length - 1];
  const fallthroughAddress = targetAddress(fallthrough);
  const resolved = fallthroughAddress != null
    && blockByAddress.has(fallthroughAddress)
    && controlTargets.some((entry) => stableStringify(entry?.target) === stableStringify(fallthrough));
  if (resolved) return fragment;

  const unknown = {
    reason: 'semantic-cfg-missing-fallthrough',
    categories: ['control'],
    detail: {
      ...(context.blockKey == null ? {} : { blockKey: String(context.blockKey) }),
      ...(context.instructionAddress == null ? {} : { instructionAddress: String(context.instructionAddress) }),
      expectedAddress: fallthroughAddress == null ? null : String(fallthroughAddress),
    },
  };
  const unknowns = [...(fragment.unknowns ?? [])];
  if (!unknowns.some((item) => item?.reason === unknown.reason && item?.detail?.blockKey === unknown.detail?.blockKey)) {
    unknowns.push(unknown);
  }
  let changed = false;
  const nodes = fragment.nodes.map((node) => {
    if (node?.kind !== 'conditional-branch' || !Array.isArray(node.targets) || node.targets.length < 2) return node;
    const targets = node.targets.slice(0, -1);
    if (!targets.length) return node;
    changed = true;
    // A missing fallthrough must not leave a 1-target conditional-branch
    // (#4585 rejects that cardinality). It must not be laundered into an
    // ordinary `branch` either: `semanticEdgeKind()` would then publish the
    // taken target as exact, unconditional control, erasing the unresolved
    // condition from CFG edge authority. Publish a partial
    // `unknown-control-effect` projection that keeps the known taken target,
    // the condition, and the missing-fallthrough evidence, so downstream
    // reachability/dominance observe unresolved control rather than
    // fabricated certainty (#8922).
    return {
      ...node,
      kind: 'unknown-control-effect',
      inputs: [],
      targets,
      completeness: 'partial',
      unknown: {
        reason: 'semantic-cfg-missing-fallthrough',
        categories: ['control'],
        knownParts: {
          takenTargets: targets,
          conditionInputs: Array.isArray(node.inputs) ? node.inputs : [],
          expectedFallthroughAddress: fallthroughAddress == null ? null : String(fallthroughAddress),
        },
      },
    };
  });
  return {
    ...fragment,
    ...(changed ? { nodes } : {}),
    completeness: fragment.completeness === 'unknown' ? 'unknown' : 'partial',
    unknowns,
  };
}
function normalizeSuccessor(input) {
  if (typeof input === 'string') return { to: input, kind: 'fallthrough' };
  input = object(input, 'semantic-v2-integration-invalid-successor');
  return {
    to: nonEmpty(input.to, 'semantic-v2-integration-successor-target-required'),
    kind: nonEmpty(input.kind ?? 'fallthrough', 'semantic-v2-integration-successor-kind-required'),
    ...(input.metadata == null ? {} : { metadata: input.metadata }),
  };
}

function architectureRegisterDescriptors(architecturePlugin) {
  if (typeof architecturePlugin.registerFile !== 'function') return [];
  let descriptors;
  try { descriptors = architecturePlugin.registerFile(); }
  catch { return []; }
  return Array.isArray(descriptors) ? descriptors : [];
}

function createRegionRootDescriptorProvider(architecturePlugin, architectureId, input, options) {
  const explicitProvider = input.rootDescriptorProvider
    ?? options.regionOptions?.rootDescriptorProvider
    ?? options.rootDescriptorProvider
    ?? null;
  const stackRegisterIds = new Set(architectureRegisterDescriptors(architecturePlugin)
    .filter((descriptor) => descriptor && String(descriptor.kind ?? '') === 'stack-pointer' && descriptor.id != null)
    .map((descriptor) => String(descriptor.id)));

  if (typeof explicitProvider !== 'function' && !stackRegisterIds.size) return null;
  return (request) => {
    if (typeof explicitProvider === 'function') {
      const supplied = explicitProvider(request);
      if (supplied != null) return supplied;
    }
    const identity = request?.variable?.physicalIdentity;
    if (identity?.kind !== 'register' || !stackRegisterIds.has(String(identity.registerId ?? ''))) return null;
    return {
      kind: 'stack-like',
      addressSpace: request.expectedAddressSpace ?? 'memory',
      baseOffset: 0,
      linearOffsets: true,
      rootIdentity: {
        kind: 'architecture-register-role',
        architectureId,
        role: 'stack-pointer',
        registerId: String(identity.registerId),
      },
    };
  };
}

/**
 * Build the explicit Phase 3 migration route. There is deliberately no legacy
 * fallback here: callers either request this route and get a complete/partial/
 * explicit-unknown v2 result, or the call fails.
 *
 * Input blocks are discovery facts supplied by the caller. This function does
 * not rediscover CFG structure or parse mnemonics. Stable FunctionId, BlockId,
 * and InstructionId values are minted only through the canonical identity API.
 */
/**
 * Observe a declared scalar ABI result before SSA, not by searching rendered
 * register names after projection. The architectural return target stays in
 * its original control attributes. This adds a value observation, not a claim
 * about that value's root, a callee's effects, or aggregate reconstruction.
 */
function declaredValuesObservable(ir) {
  if (ir.completeness === 'complete' && ir.unknowns.length === 0) return true;
  // A typed call's normal-return value can be observed without settling any
  // of its memory, control or other state effects. Every other frontier stays
  // closed, and the original partial status/unknowns are never removed.
  return ir.completeness === 'partial' && ir.unknowns.length > 0
    && ir.unknowns.every(item => item.reason === 'call-context-effects-not-enriched')
    && ir.nodes.filter(node => node.kind === 'call').every(node => node.attributes?.abiCallBinding != null);
}

// AAPCS64's existing classifier spells a declared argument with the explicit
// possible/mustUse pair; other registered ABIs also publish exact. Preserve
// both positive contracts without treating a missing/false flag as authority.
function declaredExactArgument(argument) {
  return argument?.possible !== true && argument?.mustUse !== false
    && (argument?.exact === true || argument?.exact === undefined
      && argument?.possible === false && argument?.mustUse === true);
}

function bindDeclaredScalarReturns(ir, input, options) {
  const prototype = input.functionPrototype ?? options.functionReturn?.functionPrototype;
  if (!prototype) return ir;
  const adapter = input.abiAdapter ?? options.abiAdapter ?? options.compatOptions?.abiAdapter;
  if (!adapter || !declaredValuesObservable(ir)
    || !ir.nodes.some(node => node.kind === 'return' && node.inputs.length === 0)) return ir;
  let classified, locations;
  try {
    adapter.observeFunction?.({ semanticIr:ir });
    classified = adapter.classifyFunctionReturn?.(options.functionReturn ?? {});
    if (!canonicalAbiEvidence(classified) || abiResultInvalidState(classified)
      || classified.partial === true || classified.unsupported === true) return ir;
    locations = adapter.returnLocations?.({ ...(options.functionReturn ?? {}), classified });
  } catch { return ir; }
  const identity = classified.abiIdentity;
  const snapshotId = options.memorySsaOptions?.snapshotId ?? options.snapshotId;
  if (identity.architectureId !== input.architecturePlugin.id
    || (identity.binaryId != null && identity.binaryId !== input.binaryId)
    || (identity.sliceId != null && identity.sliceId !== input.sliceId)
    || (identity.functionId != null && identity.functionId !== ir.functionId)
    || (snapshotId != null && identity.snapshotId !== snapshotId)) return ir;
  if (!Array.isArray(locations) || locations.length !== 1) return ir;
  const location = locations[0];
  if (location.kind !== 'register' || location.aggregate === true) return ir;
  const descriptor = architectureRegisterDescriptors(input.architecturePlugin)
    .find(reg => reg.id === location.reg && reg.kind === 'gp');
  const widthBits = descriptor?.physicalBits ?? descriptor?.bits;
  if (!Number.isSafeInteger(widthBits) || widthBits <= 0
    || !Number.isSafeInteger(location.bits) || location.bits <= 0 || location.bits > widthBits) return ir;
  const variable = createPhysicalStateVariable({ kind:'register', registerId:descriptor.physicalId ?? descriptor.id });
  const nodes = [], values = [...ir.values], before = new Map();
  for (const node of ir.nodes) {
    assertNotAborted(options);
    if (node.kind !== 'return' || node.inputs.length) { nodes.push(node); continue; }
    const fact = { kind:'abi-return-location', version:1, functionId:ir.functionId,
      returnNodeId:node.id, abiIdentity:identity, location };
    const key = isLightweightIdentityActive() ? nextLightweightId('abi_ret') : stableDigest(fact);
    const readId = `abi_return_read_${key}`, valueId = `abi_return_value_${key}`;
    const narrow = location.bits !== widthBits;
    const truncId = `abi_return_trunc_${key}`, resultId = narrow ? `abi_return_result_${key}` : valueId;
    const addedIds = narrow ? [readId, truncId] : [readId];
    const origin = appendTransform(node.origin, createTransformRecord({
      passId:'semantic-abi-return-binding', passVersion:'1.0.0', ruleId:'declared-scalar-result',
      proofKind:'canonical-abi-location', consumedEntityIds:[node.id],
      producedEntityIds:[...addedIds, valueId, ...(narrow ? [resultId] : [])], preconditions:[fact],
    }));
    nodes.push({ id:readId, kind:'state-read', blockId:node.blockId,
      inputs:[], outputs:[valueId], variable, origin });
    values.push({ id:valueId, kind:'definition', definitionNodeId:readId,
      machineType:{ kind:'bitvector', widthBits }, origin });
    if (narrow) {
      nodes.push({ id:truncId, kind:'trunc', blockId:node.blockId,
        inputs:[valueId], outputs:[resultId], origin });
      values.push({ id:resultId, kind:'definition', definitionNodeId:truncId,
        machineType:{ kind:'bitvector', widthBits:location.bits }, origin });
    }
    before.set(node.id, addedIds);
    nodes.push({ ...node, inputs:[resultId], origin,
      attributes:{ ...node.attributes, abiReturnBinding:{ ...fact, valueId:resultId } } });
  }
  return createSemanticIrFunction({ ...ir, nodes, values,
    blocks:ir.blocks.map(block => ({ ...block,
      nodeIds:block.nodeIds.flatMap(id => [...(before.get(id) ?? []), id]) })),
  }, options.semanticIrOptions ?? {});
}

/** Exact full-register formal arguments seed the existing SSA entry model. */
function bindDeclaredEntryArguments(ir, input, options) {
  const prototype = input.functionPrototype ?? options.functionReturn?.functionPrototype;
  const adapter = input.abiAdapter ?? options.abiAdapter ?? options.compatOptions?.abiAdapter;
  if (!prototype || !adapter || !declaredValuesObservable(ir)) return ir;
  let classified;
  try { classified = adapter.classifyArguments?.({ functionPrototype:prototype }); }
  catch { return ir; }
  if (!canonicalAbiEvidence(classified) || abiResultInvalidState(classified)
    || classified.partial === true || !Array.isArray(classified.arguments)) return ir;
  const identity = classified.abiIdentity;
  const snapshotId = options.memorySsaOptions?.snapshotId ?? options.snapshotId;
  if (identity.architectureId !== input.architecturePlugin.id
    || (identity.binaryId != null && identity.binaryId !== input.binaryId)
    || (identity.sliceId != null && identity.sliceId !== input.sliceId)
    || (identity.functionId != null && identity.functionId !== ir.functionId)
    || (snapshotId != null && identity.snapshotId !== snapshotId)) return ir;
  const descriptors = architectureRegisterDescriptors(input.architecturePlugin);
  const values = [...ir.values];
  for (const argument of classified.arguments) {
    assertNotAborted(options);
    if (argument.location !== 'register' || !declaredExactArgument(argument) || argument.possible === true
      || argument.aggregate === true || argument.pieces?.length || argument.regs?.length > 1
      || !Number.isSafeInteger(argument.index) || argument.index < 0) continue;
    const descriptor = descriptors.find(reg => reg.id === argument.reg && reg.kind === 'gp');
    const widthBits = descriptor?.physicalBits ?? descriptor?.bits;
    if (!Number.isSafeInteger(widthBits) || argument.bits !== widthBits) continue;
    // A duplicated physical location is a contradiction, not two formals.
    if (classified.arguments.filter(item => item.reg === argument.reg).length !== 1) continue;
    const variable = createPhysicalStateVariable({ kind:'register', registerId:descriptor.physicalId ?? descriptor.id });
    if (!ir.nodes.some(node => node.variable?.key === variable.key)
      || ir.values.some(value => value.variableKey === variable.key
        && ['entry', 'undef', 'unknown'].includes(value.kind))) continue;
    const fact = { kind:'abi-entry-argument', version:1, functionId:ir.functionId,
      abiIdentity:identity, argumentIndex:argument.index, variableKey:variable.key,
      location:{ reg:argument.reg, bits:argument.bits, abiClass:argument.abiClass } };
    const id = isLightweightIdentityActive() ? nextLightweightId('abi_entry_value') : `abi_entry_value_${stableDigest(fact)}`;
    const origin = appendTransform(ir.origin, createTransformRecord({
      passId:'semantic-abi-entry-binding', passVersion:'1.0.0', ruleId:'declared-register-argument',
      proofKind:'canonical-abi-location', consumedEntityIds:[ir.functionId], producedEntityIds:[id], preconditions:[fact],
    }));
    values.push({ id, kind:'entry', variableKey:variable.key,
      machineType:{ kind:'bitvector', widthBits }, origin,
      metadata:{ argumentIndex:argument.index, abiArgumentBinding:fact } });
  }
  return values.length === ir.values.length ? ir : createSemanticIrFunction({ ...ir, values }, options.semanticIrOptions ?? {});
}

/** Bind normal-return scalar values; do not resolve targets or callee effects. */
function bindDeclaredCallValues(ir, input, options) {
  const adapter = input.abiAdapter ?? options.abiAdapter ?? options.compatOptions?.abiAdapter;
  if (!adapter || !ir.nodes.some(node => node.kind === 'call')) return ir;
  const descriptors = architectureRegisterDescriptors(input.architecturePlugin);
  const physical = location => {
    if (location?.aggregate === true) return null;
    const descriptor = descriptors.find(reg => reg.id === location?.reg && reg.kind === 'gp');
    const widthBits = descriptor?.physicalBits ?? descriptor?.bits;
    if (!Number.isSafeInteger(widthBits) || widthBits <= 0 || location.bits !== widthBits) return null;
    return { widthBits, variable:createPhysicalStateVariable({ kind:'register', registerId:descriptor.physicalId ?? descriptor.id }) };
  };
  const nodes = [], values = [...ir.values], replacements = new Map();
  let addedNodes = 0;
  for (const node of ir.nodes) {
    assertNotAborted(options);
    let raw = null;
    if (node.kind === 'call' && !node.outputs.length && !node.call.arguments.length && !node.call.returns.length) {
      try { raw = adapter.classifyCall?.({ node, call:node.call, semanticIr:ir }); } catch { /* unknown */ }
    }
    if (!raw || !canonicalAbiEvidence(raw) || abiResultInvalidState(raw) || raw.partial === true
      || raw.noreturn === true || raw.returnAggregate === true || raw.returnIndirect === true
      || raw.returnLocations?.length !== 1 || raw.returnLocations[0].kind !== 'register'
      || !Array.isArray(raw.explicitArguments) || raw.explicitArguments.length > 64
      || raw.implicitInputs?.length || raw.stackArguments?.length || raw.stackArgsUnknown !== false) {
      nodes.push(node); continue;
    }
    const identity = raw.abiIdentity, snapshotId = options.memorySsaOptions?.snapshotId ?? options.snapshotId;
    if (identity.architectureId !== input.architecturePlugin.id
      || (identity.binaryId != null && identity.binaryId !== input.binaryId)
      || (identity.sliceId != null && identity.sliceId !== input.sliceId)
      || (identity.functionId != null && identity.functionId !== ir.functionId)
      || (snapshotId != null && identity.snapshotId !== snapshotId)) { nodes.push(node); continue; }
    const returned = physical(raw.returnLocations[0]);
    const args = raw.explicitArguments.map((argument, index) => argument.index === index
      && argument.location === 'register' && declaredExactArgument(argument) && argument.possible !== true
      && !argument.pieces?.length && !(argument.regs?.length > 1) ? physical(argument) : null);
    if (!returned || args.some(argument => !argument)
      || new Set(args.map(argument => argument.variable.key)).size !== args.length) { nodes.push(node); continue; }
    // Charge before allocating the expanded graph, not after building an
    // arbitrarily large set of register observations for the constructor.
    const growth = args.length + 1;
    if (ir.nodes.length + addedNodes + growth > (options.semanticIrOptions?.budget?.maxNodes ?? SEMANTIC_IR_DEFAULT_BUDGET.maxNodes)) {
      fail('semantic-ir-budget-exceeded-maxNodes');
    }
    if (values.length + growth > (options.semanticIrOptions?.budget?.maxValues ?? SEMANTIC_IR_DEFAULT_BUDGET.maxValues)) {
      fail('semantic-ir-budget-exceeded-maxValues');
    }
    addedNodes += growth;
    const fact = { kind:'abi-call-values', version:1, functionId:ir.functionId, callNodeId:node.id,
      abiIdentity:identity, arguments:raw.explicitArguments, returnLocation:raw.returnLocations[0] };
    const key = isLightweightIdentityActive() ? nextLightweightId('abi_call') : stableDigest(fact), resultId = `abi_call_result_${key}`, writeId = `abi_call_write_${key}`;
    const readIds = args.map((_, index) => `abi_call_read_${key}_${index}`);
    const argumentIds = args.map((_, index) => `abi_call_arg_${key}_${index}`);
    const origin = appendTransform(node.origin, createTransformRecord({
      passId:'semantic-abi-call-binding', passVersion:'1.0.0', ruleId:'declared-scalar-call-values',
      proofKind:'canonical-abi-location', consumedEntityIds:[node.id],
      producedEntityIds:[...readIds, ...argumentIds, resultId, writeId], preconditions:[fact],
    }));
    args.forEach((argument, index) => {
      nodes.push({ id:readIds[index], kind:'state-read', blockId:node.blockId,
        inputs:[], outputs:[argumentIds[index]], variable:argument.variable, origin });
      values.push({ id:argumentIds[index], kind:'definition', definitionNodeId:readIds[index],
        machineType:{ kind:'bitvector', widthBits:argument.widthBits }, origin });
    });
    values.push({ id:resultId, kind:'definition', definitionNodeId:node.id,
      machineType:{ kind:'bitvector', widthBits:returned.widthBits }, origin });
    nodes.push({ ...node, inputs:[...new Set([...node.inputs, ...argumentIds])], outputs:[resultId],
      call:{ ...node.call, arguments:argumentIds, returns:[resultId] }, origin,
      attributes:{ ...node.attributes, abiCallBinding:{ ...fact, argumentValueIds:argumentIds, returnValueId:resultId } } });
    // SSA still applies the CALL's broad unknown-state write first. Only the
    // declared result cell receives the fresh call value on normal continuation.
    nodes.push({ id:writeId, kind:'state-write', blockId:node.blockId,
      inputs:[resultId], outputs:[], variable:returned.variable, origin });
    replacements.set(node.id, [...readIds, node.id, writeId]);
  }
  return replacements.size === 0 ? ir : createSemanticIrFunction({ ...ir, nodes, values,
    blocks:ir.blocks.map(block => ({ ...block,
      nodeIds:block.nodeIds.flatMap(id => replacements.get(id) ?? [id]) })),
  }, options.semanticIrOptions ?? {});
}

export function buildSemanticV2CompatibilityPipeline(input, options = {}) {
  assertNotAborted(options);
  input = object(input, 'semantic-v2-integration-input-required');
  const architecturePlugin = object(input.architecturePlugin, 'semantic-v2-integration-architecture-plugin-required');
  if (typeof architecturePlugin.liftExact !== 'function') fail('semantic-v2-lift-exact-required');
  if (architecturePlugin.liftDecodedExact != null && typeof architecturePlugin.liftDecodedExact !== 'function') {
    fail('semantic-v2-lift-decoded-exact-invalid');
  }
  const architectureId = nonEmpty(architecturePlugin.id, 'semantic-v2-integration-architecture-id-required');
  const architectureSemanticVersion = nonEmpty(architecturePlugin.semanticVersion, 'semantic-v2-integration-architecture-semantic-version-required');
  const decoderSemanticVersion = nonEmpty(input.decoderSemanticVersion, 'semantic-v2-integration-decoder-semantic-version-required');
  const binaryId = nonEmpty(input.binaryId, 'semantic-v2-integration-binary-id-required');
  const sliceId = nonEmpty(input.sliceId, 'semantic-v2-integration-slice-id-required');
  const rawBlocks = array(input.blocks, 'semantic-v2-integration-blocks-required');
  if (!rawBlocks.length) fail('semantic-v2-integration-blocks-required');
  const machineEffectsContext = input.machineEffectsContext == null
    ? {}
    : object(input.machineEffectsContext, 'semantic-v2-integration-machine-effects-context-invalid');

  let canonicalStartIdentity = input.canonicalStartIdentity;
  if (canonicalStartIdentity == null) {
    const firstBlock = object(rawBlocks[0], 'semantic-v2-integration-invalid-block');
    if (firstBlock.startAddress == null) fail('semantic-v2-integration-block-start-address-required');
    canonicalStartIdentity = { address: canonicalAddress(firstBlock.startAddress) };
  }
  const functionId = createFunctionId({ binaryId, sliceId, canonicalStartIdentity });

  const blockRecords = [];
  const blockByKey = new Map();
  const blockByAddress = new Map();
  for (let index = 0; index < rawBlocks.length; index++) {
    assertNotAborted(options);
    const raw = object(rawBlocks[index], 'semantic-v2-integration-invalid-block');
    const key = nonEmpty(raw.key ?? `block-${index}`, 'semantic-v2-integration-block-key-required');
    if (blockByKey.has(key)) fail('semantic-v2-integration-duplicate-block-key');
    if (raw.startAddress == null) fail('semantic-v2-integration-block-start-address-required');
    const startAddress = canonicalAddress(raw.startAddress);
    if (blockByAddress.has(startAddress)) fail('semantic-v2-integration-duplicate-block-address');
    const id = createBlockId({
      functionId,
      canonicalBlockIdentity: raw.canonicalIdentity ?? { startAddress },
    });
    const record = {
      key,
      id,
      startAddress,
      instructions: array(raw.instructions ?? [], 'semantic-v2-integration-invalid-block-instructions'),
      successors: array(raw.successors ?? [], 'semantic-v2-integration-invalid-block-successors').map(normalizeSuccessor),
      origin: raw.origin == null ? null : createOriginSet(raw.origin),
    };
    blockRecords.push(record);
    blockByKey.set(key, record);
    blockByAddress.set(startAddress, record);
  }

  const entryKey = nonEmpty(input.entryBlockKey ?? blockRecords[0].key, 'semantic-v2-integration-entry-block-required');
  const entryRecord = blockByKey.get(entryKey);
  if (!entryRecord) fail('semantic-v2-integration-entry-block-not-found');

  const blocks = new Map(blockRecords.map((record) => [record.id, {
    id: record.id,
    nodeIds: [],
    ...(record.origin == null ? {} : { origin: record.origin }),
  }]));
  const values = new Map();
  const nodes = new Map();
  const initialUnknowns = input.unknowns == null
    ? []
    : array(input.unknowns, 'semantic-v2-integration-invalid-function-unknowns');
  const initialCompleteness = input.completeness
    ?? (initialUnknowns.length ? 'partial' : 'complete');
  if (!Object.hasOwn(COMPLETENESS_RANK, initialCompleteness)) {
    fail('semantic-v2-integration-invalid-function-completeness');
  }
  const issues = new Map(initialUnknowns.map((unknown) => [stableStringify(unknown), unknown]));
  const bundles = [];
  const loweredSources = new Map();
  const instructionTelemetry = [];
  let completeness = initialCompleteness;
  let unsupportedInstructionCount = 0;
  const conditionalFalseTargetByBlock = new Map();

  const blockNodeIdSets = new Map();
  const blockOriginLists = new Map();
  function mergeBlock(fragmentBlock) {
    const prior = blocks.get(fragmentBlock.id);
    if (!prior) {
      const nodeIds = fragmentBlock.nodeIds.slice();
      blocks.set(fragmentBlock.id, {
        id: fragmentBlock.id,
        nodeIds,
        ...(fragmentBlock.origin == null ? {} : { origin: fragmentBlock.origin }),
      });
      blockNodeIdSets.set(fragmentBlock.id, new Set(nodeIds));
      if (fragmentBlock.origin != null) blockOriginLists.set(fragmentBlock.id, [fragmentBlock.origin]);
      return;
    }
    let idSet = blockNodeIdSets.get(fragmentBlock.id);
    if (!idSet) {
      idSet = new Set(prior.nodeIds);
      blockNodeIdSets.set(fragmentBlock.id, idSet);
    }
    for (let i = 0; i < fragmentBlock.nodeIds.length; i += 1) {
      const id = fragmentBlock.nodeIds[i];
      if (!idSet.has(id)) {
        idSet.add(id);
        prior.nodeIds.push(id);
      }
    }
    if (fragmentBlock.origin != null || prior.origin != null || blockOriginLists.has(fragmentBlock.id)) {
      let list = blockOriginLists.get(fragmentBlock.id);
      if (!list) {
        list = prior.origin != null ? [prior.origin] : [createOriginSet({})];
        blockOriginLists.set(fragmentBlock.id, list);
      }
      list.push(fragmentBlock.origin ?? createOriginSet({}));
    }
  }
  function finalizeMergedBlocks() {
    for (const [blockId, list] of blockOriginLists) {
      if (list.length > 1) {
        blocks.get(blockId).origin = mergeOriginSets(...list);
      }
    }
  }

  for (const block of blockRecords) {
    for (const item of block.instructions) {
      assertNotAborted(options);
      object(item, 'semantic-v2-integration-invalid-instruction');
      const address = instructionAddress(item);
      const mode = nonEmpty(item.mode ?? item.decoded?.mode ?? input.mode ?? 'default', 'semantic-v2-integration-instruction-mode-required');
      const instructionId = createInstructionId({
        binaryId,
        sliceId,
        virtualAddress: address,
        decodeMode: mode,
        decoderSemanticVersion,
      });
      const origin = originWithInstruction(item, instructionId, architecturePlugin);
      const decoded = object(item.decoded ?? item, 'semantic-v2-integration-decoded-instruction-required');
      const liftContext = {
        ...machineEffectsContext,
        instructionId,
        origin,
        mode,
        signal: options.signal,
        machineEffectsOptions: options.machineEffectsOptions ?? {},
      };
      // A spread copy cannot carry private receiver/decoder object identity.
      // Let an architecture preserve its original object while binding the
      // canonical metadata itself. Existing liftExact plugins keep their API.
      let bundle = architecturePlugin.liftDecodedExact
        ? architecturePlugin.liftDecodedExact(decoded, liftContext)
        : architecturePlugin.liftExact({ ...decoded, instructionId, origin, mode }, liftContext);
      if (bundle && typeof bundle.then === 'function') fail('semantic-v2-integration-async-lifter-not-supported');
      if (bundle == null) {
        unsupportedInstructionCount++;
        bundle = unknownBundle({ architecturePlugin, instructionId, mode, origin });
      } else {
        bundle = validateMachineEffectBundle(bundle, options.machineEffectsOptions ?? {});
        if (bundle.instructionId !== instructionId) fail('semantic-v2-integration-instruction-id-mismatch');
        if (bundle.architectureId !== architectureId) fail('semantic-v2-integration-architecture-id-mismatch');
      }
      if (item.switchTable) {
        const tableAddress = canonicalAddress(item.switchTable.instructionAddress);
        if (BigInt(tableAddress) !== address || bundle.controlEffect.kind !== 'indirect'
            || !Array.isArray(item.switchTable.targets) || item.switchTable.targets.length === 0) {
          fail('semantic-v2-integration-invalid-resolved-switch-table');
        }
        bundle = createMachineEffectBundle({
          ...bundle,
          controlEffect:{
            ...bundle.controlEffect,
            targets:item.switchTable.targets.map(target => ({ kind:'absolute-address', value:canonicalAddress(target) })),
          },
        }, options.machineEffectsOptions ?? {});
      }
      if (bundle.controlEffect.kind === 'conditional-branch') {
        const fallthrough = conditionalFallthroughTarget(bundle.controlEffect, bundle.instructionId);
        const fallthroughAddress = targetAddress(fallthrough);
        const targetBlock = fallthroughAddress == null ? null : blockByAddress.get(fallthroughAddress);
        conditionalFalseTargetByBlock.set(block.id, targetBlock?.id ?? null);
      }
      bundles.push(bundle);

      const autoTargets = [];
      for (const target of bundleTargets(bundle)) {
        const addressKey = targetAddress(target);
        const targetBlock = addressKey == null ? null : blockByAddress.get(addressKey);
        if (targetBlock) autoTargets.push({ target, blockId: targetBlock.id });
      }
      for (const explicit of item.controlTargets ?? []) {
        const target = object(explicit, 'semantic-v2-integration-invalid-control-target');
        const targetBlock = blockByKey.get(nonEmpty(target.to, 'semantic-v2-integration-control-target-block-required'));
        if (!targetBlock) fail('semantic-v2-integration-control-target-block-not-found');
        autoTargets.push({ target: target.target, blockId: targetBlock.id, ...(target.role == null ? {} : { role: target.role }) });
      }

      const loweredFragment = lowerMachineEffectBundleToSemanticIrFragment(bundle, {
        functionId,
        blockId: block.id,
        entryBlockId: block.id,
        addressWidthBits: input.addressWidthBits,
        controlTargets: autoTargets,
      }, options.semanticIrOptions ?? {});
      const fragment = filterUnresolvedConditionalFallthrough(
        loweredFragment,
        bundle,
        autoTargets,
        blockByAddress,
        { blockKey: block.key, instructionAddress: address.toString() },
      );
      completeness = promotedCompleteness(completeness, fragment.completeness);
      for (const issue of fragment.unknowns) issues.set(stableStringify(issue), issue);
      for (const value of fragment.values) mergeById(values, value, 'semantic-v2-integration-conflicting-value-id');
      for (const node of fragment.nodes) {
        mergeById(nodes, node, 'semantic-v2-integration-conflicting-node-id');
        if (loweredSources.has(node.id) && loweredSources.get(node.id).bundle !== bundle) fail('semantic-v2-integration-conflicting-node-source');
        loweredSources.set(node.id, { bundle, node });
      }
      for (const fragmentBlock of fragment.blocks) mergeBlock(fragmentBlock);
      instructionTelemetry.push(deepFreeze({
        instructionId,
        blockId: block.id,
        address: canonicalAddress(address),
        machineEffectsCompleteness: bundle.completeness,
        semanticIrCompleteness: fragment.completeness,
        explicitUnknown: bundle.completeness === 'unknown',
      }));
    }
  }

  if (!bundles.length) fail('semantic-v2-integration-function-has-no-instructions');
  const functionOrigin = mergeOriginSets(...bundles.map((bundle) => bundle.origin));
  finalizeMergedBlocks();
  for (const block of blockRecords) {
    const merged = blocks.get(block.id);
    if (merged && block.origin != null) merged.origin = mergeOriginSets(merged.origin ?? createOriginSet({}), block.origin);
  }
  const machineIr = createSemanticIrFunction({
    functionId,
    entryBlockId: entryRecord.id,
    blocks: [...blocks.values()],
    values: [...values.values()],
    nodes: [...nodes.values()],
    completeness,
    unknowns: [...issues.values()],
    origin: functionOrigin,
  }, options.semanticIrOptions ?? {});
  const callIr = bindDeclaredCallValues(machineIr, input, options);
  const ir = bindDeclaredEntryArguments(bindDeclaredScalarReturns(callIr, input, options), input, options);

  const nodeById = new Map(ir.nodes.map((node) => [node.id, node]));
  const successorMap = new Map();
  function addSuccessor(from, edge) {
    let list = successorMap.get(from);
    if (!list) { list = new Map(); successorMap.set(from, list); }
    const key = `${edge.to}\u0000${edge.kind}\u0000${stableStringify(edge.metadata ?? null)}`;
    list.set(key, edge);
  }
  for (const block of blockRecords) {
    for (const successor of block.successors) {
      const target = blockByKey.get(successor.to);
      if (!target) fail('semantic-v2-integration-successor-block-not-found');
      if (successor.kind === 'conditional-false'
        && (!conditionalFalseTargetByBlock.has(block.id)
          || conditionalFalseTargetByBlock.get(block.id) !== target.id)) {
        continue;
      }
      addSuccessor(block.id, { to: target.id, kind: successor.kind, ...(successor.metadata == null ? {} : { metadata: successor.metadata }) });
    }
  }
  for (const block of ir.blocks) {
    for (const nodeId of block.nodeIds) {
      const node = nodeById.get(nodeId);
      if (!node?.targets?.length) continue;
      for (let index = 0; index < node.targets.length; index += 1) {
        const to = node.targets[index];
        // A conditional branch whose taken and fallthrough arms resolve to the
        // same block keeps its conditional identity in the IR node; the CFG
        // successor set must not list that block twice.
        if (node.kind === 'conditional-branch' && index > 0 && node.targets[index - 1] === to) continue;
        addSuccessor(block.id, { to, kind: semanticEdgeKind(node, index) });
      }
    }
  }
  const cfg = createSemanticCfg({
    functionId,
    entryBlockId: entryRecord.id,
    blocks: ir.blocks.map((block) => ({
      id: block.id,
      successors: [...(successorMap.get(block.id)?.values() ?? [])],
    })),
  }, options.cfgOptions ?? {});

  const ssa = buildSemanticSsa(ir, cfg, options.ssaOptions ?? {});
  validateSemanticSsa(ssa, ir, cfg, options.ssaValidationOptions ?? {});

  // buildSemanticSsa already computed and authority-bound both digests.
  // Reuse those exact producer digests instead of serializing and hashing the
  // same large Semantic IR and Scalar SSA graphs a second time.
  const ssaBinding = canonicalSemanticSsaProducerBinding(ssa);
  const semanticIrDigest = ssaBinding?.semanticIrDigest ?? stableDigest(ir);
  const scalarSsaDigest = ssaBinding?.scalarSsaDigest ?? stableDigest(ssa);
  // A snapshot id is provenance authority for the MemorySSA artifact and for every
  // later staleness check, so it is validated as a primitive token instead of being
  // `String()`-coerced: an Array, a custom `toString()` object, a number or a boolean
  // must not collapse onto the same snapshot as a real id (#8804).
  const snapshotId = canonicalSnapshotId(
    options.memorySsaOptions?.snapshotId ?? options.snapshotId ?? 'snapshot-unbound',
  );
  const lightweightIds = isLightweightIdentityActive();
  const semanticIrId = options.memorySsaOptions?.identity?.semanticIrId
    ?? (lightweightIds ? nextLightweightId('semantic-ir') : `semantic-ir-${stableDigest({ functionId, semanticIrDigest })}`);
  const scalarSsaId = options.memorySsaOptions?.identity?.scalarSsaId
    ?? (lightweightIds ? nextLightweightId('scalar-ssa') : `scalar-ssa-${stableDigest({ functionId, scalarSsaDigest })}`);
  const memorySsaId = options.memorySsaOptions?.identity?.memorySsaId
    ?? (lightweightIds ? nextLightweightId('memory-ssa') : `memory-ssa-${stableDigest({ functionId, semanticIrDigest, scalarSsaDigest, buildVersion: MEMORY_SSA_BUILD_VERSION })}`);

  const regionOptions = options.regionOptions ?? {};
  const rootDescriptors = input.rootDescriptors ?? regionOptions.rootDescriptors ?? options.rootDescriptors;
  const rootDescriptorProvider = createRegionRootDescriptorProvider(architecturePlugin, architectureId, input, options);
  const aliasSolver = createPhase7AliasSolver({
    ir,
    cfg,
    ssa,
    options: {
      ...(options.aliasOptions ?? {}),
      // The points-to solve must see exactly the root descriptors the region
      // classification sees, or the two would name the same object differently
      // and every refinement would be silently discarded.
      canonicalOptions: {
        ...(rootDescriptors == null ? {} : { rootDescriptors }),
        ...(rootDescriptorProvider == null ? {} : { rootDescriptorProvider }),
        ...(options.aliasOptions?.canonicalOptions ?? {}),
      },
      ...(options.signal == null ? {} : { signal: options.signal }),
    },
  });
  const memorySsaOptionsFor = (canonicalMemorySsa = null) => ({
    ...(options.memorySsaOptions ?? {}),
    ssa,
    rootDescriptorProvider,
    identity: {
      ...(options.memorySsaOptions?.identity ?? {}),
      binaryId,
      sliceId,
      functionId,
      architectureId,
      architectureSemanticVersion,
      decoderSemanticVersion,
      semanticIrContractVersion: ir.contractVersion,
      semanticIrId,
      semanticIrDigest,
      snapshotId,
      scalarSsaId,
      scalarSsaBuildVersion: SEMANTIC_SSA_BUILD_VERSION,
      scalarSsaDigest,
      memorySsaId,
      memorySsaBuildVersion: MEMORY_SSA_BUILD_VERSION,
      analyzerVersion: MEMORY_SSA_BUILD_VERSION,
    },
    snapshotId,
    canonicalIrIdentity: {
      functionId,
      semanticIrId,
      semanticIrContractVersion: ir.contractVersion,
      semanticIrDigest,
    },
    resolveRegion(memory, context) {
      return classifySemanticMemoryRegion(ir, context.node, {
        binaryId,
        ssa,
        ...(rootDescriptors == null ? {} : { rootDescriptors }),
        ...(rootDescriptorProvider == null ? {} : { rootDescriptorProvider }),
        ...(canonicalMemorySsa == null ? {} : { canonicalMemorySsa }),
      });
    },
    // The canonical alias provider. The Phase 7 solver answers region-identity
    // questions through the same conservative floor it always did, and adds a
    // field-sensitive refinement on top when — and only when — the points-to
    // solve proves one. Consumers get the stronger answer here rather than
    // building a private one, which is what keeps a single semantic truth.
    queryAlias: aliasSolver.queryAlias,
  });
  // A first canonical pass supplies only an immutable use/def witness to
  // region classification. The published artifact is rebuilt from the same
  // Semantic IR with pointer-through-stack regions refined by that witness;
  // no projected legacy path participates in either pass.
  const candidateNodes = [];
  const initialMemorySsaOptions = memorySsaOptionsFor();
  const origResolve = initialMemorySsaOptions.resolveRegion;
  initialMemorySsaOptions.resolveRegion = (mem, ctx) => {
    const reg = origResolve(mem, ctx);
    if (reg?.kind === 'unknown' && ctx?.node) {
      candidateNodes.push(ctx.node);
    }
    return reg;
  };
  const initialMemorySsa = buildMemorySsa(ir, cfg, initialMemorySsaOptions);

  // If no candidate node acquires pointer-through-stack reload evidence from
  // the initial pass witness, region classification for every node is identical
  // to the first pass. The initial artifact is therefore bit-for-bit identical
  // to a second build; reuse it directly instead of rebuilding from scratch.
  let hasRefinement = false;
  if (candidateNodes.length > 0) {
    const checkOptions = {
      binaryId,
      ssa,
      ...(rootDescriptors == null ? {} : { rootDescriptors }),
      ...(rootDescriptorProvider == null ? {} : { rootDescriptorProvider }),
      canonicalMemorySsa: initialMemorySsa,
    };
    for (const node of candidateNodes) {
      const evidence = canonicalMemoryPointerRegionEvidence(ir, node, checkOptions);
      if (evidence != null) {
        hasRefinement = true;
        break;
      }
    }
  }

  const memorySsa = hasRefinement
    ? buildMemorySsa(ir, cfg, memorySsaOptionsFor(initialMemorySsa))
    : initialMemorySsa;
  validateMemorySsa(memorySsa, { cfg, ...(options.memorySsaValidationOptions ?? {}) });

  const legacyV1 = projectSemanticIrV2ToLegacyV1(ir, {
    ...(options.compatOptions ?? {}),
    cfg,
    ssa,
    memorySsa,
    abiAdapter: input.abiAdapter ?? options.abiAdapter ?? options.compatOptions?.abiAdapter,
  });
  legacySemanticSourceBindings.set(legacyV1, Object.freeze({
    semanticIr: ir,
    semanticIrDigest,
  }));
  const bindingContext = Object.freeze({ binaryId, functionId, snapshotId,
    architecture:architectureId, semanticsVersion:architectureSemanticVersion });
  sealRegisterStateBindings(legacyV1, ir, ssa, bindingContext);
  sealReturnFaultBindings(legacyV1, ir, ssa, bindingContext, loweredSources);

  // The wrapper object is immutable, and every canonical v2 artifact is already
  // frozen by its contract constructor. The legacy v1 compatibility projection
  // intentionally remains mutable because the existing public js/ir.js facade
  // attaches conservative safety/query caches to it after construction.
  return Object.freeze({
    mode: SEMANTIC_V2_MIGRATION_MODES.V2_COMPAT,
    pipelineVersion: SEMANTIC_V2_COMPAT_PIPELINE_VERSION,
    path: SEMANTIC_V2_COMPAT_PATH,
    semanticSchemaVersion: SEMANTIC_IR_SCHEMA_VERSION,
    architectureId,
    architectureSemanticVersion,
    decoderSemanticVersion,
    scalarSsaPassVersion: SEMANTIC_SSA_BUILD_VERSION,
    memorySsaPassVersion: MEMORY_SSA_BUILD_VERSION,
    binaryId,
    sliceId,
    functionId,
    machineEffects: Object.freeze(bundles.slice()),
    semanticIr: ir,
    cfg,
    ssa,
    regions: memorySsa.regions,
    memorySsa,
    legacyV1,
    instrumentation: deepFreeze({
      v2Executed: true,
      path: SEMANTIC_V2_COMPAT_PATH,
      instructionCount: bundles.length,
      unsupportedInstructionCount,
      semanticUnknownCount: ir.unknowns.length,
      provenanceLossCount: 0,
      instructions: instructionTelemetry,
    }),
  });
}
