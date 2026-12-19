import {
  canonicalAddress,
  deepFreeze,
  jsonSafe,
  stableDigest,
  stableStringify,
} from '../../core/identity/index.js';
import { FLAT_MEMORY_SPACE, canonicalAddressSpace, sameCanonicalAddressSpace } from './address-space.js';

export const CANONICAL_ADDRESS_DERIVATION_VERSION = '1.0.2';
export const GENERIC_ROOT_DESCRIPTOR_KINDS = Object.freeze([
  'stack-like',
  'rooted-object',
  'absolute-address',
  'global-like',
  'heap-like',
  'tls-like',
]);

const ROOT_KINDS = new Set(GENERIC_ROOT_DESCRIPTOR_KINDS);
const MAX_DERIVATION_DEPTH = 128;
const INVALID_ROOT_DESCRIPTOR = Symbol('invalid-root-descriptor');
const CONFLICTING_ROOT_DESCRIPTORS = Symbol('conflicting-root-descriptors');
const PROVEN_SEPARATION_DESCRIPTOR_KINDS = new Set(['global-like', 'heap-like', 'tls-like']);
const ADDRESS_INTEGER_MACHINE_KINDS = new Set(['bitvector', 'address']);
const INTEGER_CONSTANT_KINDS = new Set(['bitvector', 'integer']);

function identityString(value, { trim = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return trim ? value.trim() : value;
}

function allIdentityStrings(values) {
  return Array.isArray(values) && values.every((value) => identityString(value) != null);
}

function identityGraphIsValid(ir, options) {
  if (identityString(ir.functionId) == null) return false;
  const values = Array.isArray(ir.values) ? ir.values : [];
  const nodes = Array.isArray(ir.nodes) ? ir.nodes : [];
  const blocks = Array.isArray(ir.blocks) ? ir.blocks : [];
  const valueIds = new Set();
  for (const value of values) {
    const id = identityString(value?.id);
    if (id == null || valueIds.has(id)) return false;
    valueIds.add(id);
    if (value.definitionNodeId != null && identityString(value.definitionNodeId) == null) return false;
    if (value.variableKey != null && identityString(value.variableKey) == null) return false;
  }
  const nodeIds = new Set();
  for (const node of nodes) {
    const id = identityString(node?.id);
    if (id == null || nodeIds.has(id)) return false;
    nodeIds.add(id);
    if (node.inputs != null && !allIdentityStrings(node.inputs)) return false;
    if (node.outputs != null && !allIdentityStrings(node.outputs)) return false;
    if (node.variable?.key != null && identityString(node.variable.key) == null) return false;
  }
  const blockIds = new Set();
  for (const block of blocks) {
    const id = identityString(block?.id);
    if (id == null || blockIds.has(id) || !allIdentityStrings(block.nodeIds ?? [])) return false;
    blockIds.add(id);
  }
  const ssaDefinitions = Array.isArray(options.ssa?.definitions) ? options.ssa.definitions : [];
  const ssaValueIds = new Set();
  for (const definition of ssaDefinitions) {
    const id = identityString(definition?.valueId);
    if (id == null || ssaValueIds.has(id)) return false;
    ssaValueIds.add(id);
    if (definition.variableKey != null && identityString(definition.variableKey) == null) return false;
    if (definition.proof?.sourceSemanticValueId != null && identityString(definition.proof.sourceSemanticValueId) == null) return false;
    if (definition.proof?.variableIdentity?.key != null && identityString(definition.proof.variableIdentity.key) == null) return false;
    for (const incoming of definition.incoming ?? []) if (identityString(incoming?.valueId) == null) return false;
  }
  for (const use of options.ssa?.uses ?? []) {
    if (identityString(use?.sourceEntityId) == null || identityString(use?.valueId) == null) return false;
    const variableKey = use.proof?.variableIdentity?.key ?? use.proof?.sourceVariableKey;
    if (variableKey != null && identityString(variableKey) == null) return false;
  }
  return true;
}

function parseInteger(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'value')) value = value.value;
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === 'string') {
      const text = value.trim();
      // The declared grammar accepts a leading `-` on hex and decimal
      // literals. `BigInt()` rejects every signed radix-prefixed spelling
      // ('-0x10'), so the sign must be separated before the magnitude parse
      // or an accepted input class silently degrades to "unknown constant"
      // while the semantically identical decimal spelling stays exact (#5011).
      if (/^-?(?:0x[0-9a-f]+|\d+)$/i.test(text)) {
        const negative = text.startsWith('-');
        const parsed = BigInt(negative ? text.slice(1) : text);
        return negative ? -parsed : parsed;
      }
    }
  } catch {}
  return null;
}

function positiveWidth(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function addressWidth(value, node = null) {
  return positiveWidth(value?.machineType?.widthBits)
    ?? positiveWidth(node?.attributes?.widthBits)
    ?? null;
}

function normalizeModulo(value, widthBits) {
  if (widthBits == null) return value;
  return BigInt.asUintN(widthBits, value);
}

function unknown(reason, detail = null) {
  return deepFreeze({
    kind: 'unknown',
    reason: String(reason),
    ...(detail == null ? {} : { detail: jsonSafe(detail) }),
  });
}

function scalarConstant(value, widthBits, sourceEntityId) {
  return deepFreeze({
    kind: 'constant',
    value: normalizeModulo(value, widthBits),
    widthBits,
    sourceEntityId: sourceEntityId == null ? null : String(sourceEntityId),
  });
}

function proofRootKind(root) {
  return root?.kind === 'root-only' ? root.rootKind : root?.kind;
}

function rootIdentityKey(root) {
  const kind = proofRootKind(root);
  if (!root || !['rooted', 'stack-like'].includes(kind)) return null;
  return stableStringify({
    kind,
    addressSpace: root.addressSpace,
    rootIdentity: root.rootIdentity,
    rootEntityId: root.rootEntityId ?? null,
  });
}

function failRootIdentity(message = 'points-to-invalid-root-identity') {
  throw new TypeError(message);
}

/**
 * Canonical, replay-safe root identity (#5172).
 *
 * `rootKey` and canonical proofs are strong same-storage authority: if
 * normalization erases a caller-visible distinction (such as jsonSafe
 * collapsing {source:undefined} to {}), alias analysis can turn that collision
 * into MustAlias. Accept only ordinary JSON-shaped data whose serialization is
 * lossless for the values we retain, and copy it without executing accessors.
 */
const MAX_ROOT_IDENTITY_DEPTH = 64;

export function canonicalRootIdentity(value, seen = new WeakSet(), depth = 0) {
  if (depth > MAX_ROOT_IDENTITY_DEPTH) failRootIdentity('points-to-invalid-root-identity');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))
        || Object.is(value, -0)) failRootIdentity('points-to-invalid-root-identity');
    return value;
  }
  if (typeof value !== 'object' || seen.has(value)) failRootIdentity('points-to-invalid-root-identity');

  let isArray;
  let prototype;
  let descriptors;
  try {
    isArray = Array.isArray(value);
    prototype = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    failRootIdentity('points-to-invalid-root-identity');
  }
  if ((isArray && prototype !== Array.prototype)
      || (!isArray && prototype !== Object.prototype && prototype !== null)) {
    failRootIdentity('points-to-invalid-root-identity');
  }

  seen.add(value);
  try {
    const keys = Reflect.ownKeys(descriptors);
    if (isArray) {
      const length = descriptors.length?.value;
      if (!Number.isSafeInteger(length) || length < 0 || keys.length !== length + 1) {
        failRootIdentity('points-to-invalid-root-identity');
      }
      const out = new Array(length);
      for (let index = 0; index < length; index++) {
        const descriptor = descriptors[String(index)];
        if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          failRootIdentity('points-to-invalid-root-identity');
        }
        out[index] = canonicalRootIdentity(descriptor.value, seen, depth + 1);
      }
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= length) {
          failRootIdentity('points-to-invalid-root-identity');
        }
      }
      return out;
    }

    const out = {};
    for (const key of keys) {
      if (typeof key !== 'string') failRootIdentity('points-to-invalid-root-identity');
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        failRootIdentity('points-to-invalid-root-identity');
      }
      Object.defineProperty(out, key, {
        value: canonicalRootIdentity(descriptor.value, seen, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

// Exported so P7-2's range-valued points-to solver can name exactly the same
// root as the exact canonical derivation. Two spellings of one root identity
// would silently split every A2 refinement away from the A1 answer.
export function normalizeRootIdentity(variable, functionId) {
  const normalizedFunctionId = identityString(functionId);
  const variableKey = identityString(variable?.key);
  const variableKind = variable?.kind == null ? 'unknown-state' : identityString(variable.kind);
  const variableScope = variable?.scope == null ? 'unknown' : identityString(variable.scope);
  if (normalizedFunctionId == null || variableKey == null || variableKind == null || variableScope == null) return null;
  let physicalIdentity;
  if (variable?.physicalIdentity !== undefined && variable?.physicalIdentity !== null) {
    try {
      physicalIdentity = canonicalRootIdentity(variable.physicalIdentity);
    } catch {
      return null;
    }
  }
  const identity = {
    kind: 'semantic-state-root',
    functionId: normalizedFunctionId,
    variable: {
      key: variableKey,
      kind: variableKind,
      scope: variableScope,
      ...(physicalIdentity == null ? {} : { physicalIdentity }),
    },
  };
  return deepFreeze(identity);
}

export function defaultRootEntityId(rootIdentity) {
  if (!rootIdentity || typeof rootIdentity !== 'object' || Array.isArray(rootIdentity)) return null;
  return `entity_memory_root_${stableDigest({
    version: CANONICAL_ADDRESS_DERIVATION_VERSION,
    rootIdentity,
  })}`;
}

function normalizeLinearOffsets(value) {
  if (value == null) return true;
  return typeof value === 'boolean' ? value : null;
}

function normalizeGenericDescriptor(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const kind = identityString(input.kind);
  if (kind == null || !ROOT_KINDS.has(kind)) return null;
  // The address space is stored canonically: it later becomes separation
  // authority and region identity, so a case/whitespace drift must not survive
  // as a second physical domain (#8879).
  const addressSpace = input.addressSpace == null ? null : canonicalAddressSpace(input.addressSpace);
  if (input.addressSpace != null && addressSpace == null) return null;
  if (kind === 'stack-like') {
    const baseOffset = parseInteger(input.baseOffset ?? 0);
    const linearOffsets = normalizeLinearOffsets(input.linearOffsets);
    if (baseOffset == null || linearOffsets == null) return null;
    let rootIdentity;
    if (input.rootIdentity !== undefined && input.rootIdentity !== null) {
      try {
        rootIdentity = canonicalRootIdentity(input.rootIdentity);
      } catch {
        return null;
      }
    }
    return deepFreeze({
      kind,
      baseOffset,
      addressSpace,
      linearOffsets,
      ...(rootIdentity == null ? {} : { rootIdentity }),
    });
  }
  if (kind === 'rooted-object' || kind === 'global-like' || kind === 'heap-like' || kind === 'tls-like') {
    const baseOffset = parseInteger(input.baseOffset ?? 0);
    const linearOffsets = normalizeLinearOffsets(input.linearOffsets);
    if (baseOffset == null || linearOffsets == null) return null;
    const rootEntityId = input.rootEntityId == null ? null : identityString(input.rootEntityId, { trim: true });
    if (input.rootEntityId != null && rootEntityId == null) return null;
    const resolvedSpace = addressSpace ?? (kind === 'tls-like' ? 'tls' : null);
    const separationClass = PROVEN_SEPARATION_DESCRIPTOR_KINDS.has(kind) ? kind : null;
    let rootIdentity;
    if (input.rootIdentity !== undefined && input.rootIdentity !== null) {
      try {
        rootIdentity = canonicalRootIdentity(input.rootIdentity);
      } catch {
        return null;
      }
    }
    return deepFreeze({
      kind: 'rooted-object',
      baseOffset,
      addressSpace: resolvedSpace,
      linearOffsets,
      ...(rootEntityId ? { rootEntityId } : {}),
      ...(separationClass == null ? {} : { separationClass }),
      ...(rootIdentity == null ? {} : { rootIdentity }),
    });
  }
  let address;
  try { address = BigInt(canonicalAddress(input.address)); }
  catch { return null; }
  return deepFreeze({ kind, address, addressSpace });
}

function descriptorLookup(source, keys) {
  if (source == null) return null;
  if (source instanceof Map) {
    for (const key of keys) if (source.has(key)) return source.get(key);
    return null;
  }
  if (typeof source !== 'object' || Array.isArray(source)) return null;
  for (const key of keys) if (Object.prototype.hasOwnProperty.call(source, key)) return source[key];
  return null;
}

function semanticDescriptorCandidates(value, node, variable) {
  return [
    value?.metadata?.canonicalRoot,
    node?.metadata?.canonicalRoot,
    node?.attributes?.canonicalRoot,
    variable?.metadata?.canonicalRoot,
  ].filter((candidate) => candidate != null);
}

function suppliedRootDescriptor(ctx, value, node, variable, expectedAddressSpace) {
  const semantic = semanticDescriptorCandidates(value, node, variable);
  if (semantic.length) {
    /*
     * All proof-grade candidates participate. The old first-match-wins
     * priority made the same contradictory evidence set yield different
     * exact roots depending on which slot (value/node/attributes/variable
     * metadata) each descriptor was stored in (#5802). Malformed candidates
     * invalidate the result; a single valid candidate
     * (or several that normalize identically) is used, and genuinely
     * conflicting candidates fail closed.
     */
    let chosen = null;
    let malformed = false;
    let conflicting = false;
    for (const candidate of semantic) {
      const normalized = normalizeGenericDescriptor(candidate);
      if (normalized == null) { malformed = true; continue; }
      if (chosen == null) { chosen = normalized; continue; }
      if (stableDigest(chosen) !== stableDigest(normalized)) conflicting = true;
    }
    if (malformed) return INVALID_ROOT_DESCRIPTOR;
    if (conflicting) return CONFLICTING_ROOT_DESCRIPTORS;
    return chosen ?? INVALID_ROOT_DESCRIPTOR;
  }

  const keys = [
    ...(variable?.key == null ? [] : [`variable:${String(variable.key)}`, String(variable.key)]),
    ...(value?.id == null ? [] : [`value:${String(value.id)}`, String(value.id)]),
  ];
  const rawFromTable = descriptorLookup(ctx.options.rootDescriptors, keys);
  if (rawFromTable != null) return normalizeGenericDescriptor(rawFromTable) ?? INVALID_ROOT_DESCRIPTOR;

  const provider = ctx.options.rootDescriptorProvider;
  if (typeof provider !== 'function') return null;
  const request = deepFreeze({
    functionId: String(ctx.ir.functionId),
    valueId: value?.id == null ? null : String(value.id),
    machineType: value?.machineType == null ? null : jsonSafe(value.machineType),
    expectedAddressSpace: expectedAddressSpace == null ? null : String(expectedAddressSpace),
    variable: variable == null ? null : jsonSafe({
      key: variable.key,
      kind: variable.kind,
      scope: variable.scope,
      ...(variable.physicalIdentity == null ? {} : { physicalIdentity: variable.physicalIdentity }),
      ...(variable.metadata == null ? {} : { metadata: variable.metadata }),
    }),
  });
  const raw = provider(request);
  if (raw && typeof raw.then === 'function') throw new TypeError('canonical-address-async-root-provider-unsupported');
  if (raw == null) return null;
  return normalizeGenericDescriptor(raw) ?? INVALID_ROOT_DESCRIPTOR;
}

function descriptorSeparationMetadata(descriptor) {
  const separationClass = descriptor?.separationClass;
  if (!PROVEN_SEPARATION_DESCRIPTOR_KINDS.has(separationClass)) return {};
  return { separationClass, separationAuthority: 'root-descriptor' };
}

function proofSeparationMetadata(proofs) {
  const first = proofs[0];
  const separationClass = first?.separationClass;
  if (!PROVEN_SEPARATION_DESCRIPTOR_KINDS.has(separationClass)
      || first?.separationAuthority !== 'root-descriptor'
      || !proofs.every((proof) => (
        proof?.separationAuthority === 'root-descriptor'
        && proof.separationClass === separationClass
      ))) return {};
  return { separationClass, separationAuthority: 'root-descriptor' };
}

function stripSeparationMetadata(proof) {
  const result = { ...proof };
  delete result.separationClass;
  delete result.separationAuthority;
  return result;
}

function rootFromDescriptor(descriptor, fallbackIdentity, expectedAddressSpace, widthBits) {
  if (descriptor === INVALID_ROOT_DESCRIPTOR) return unknown('canonical-root-descriptor-invalid');
  if (descriptor === CONFLICTING_ROOT_DESCRIPTORS) return unknown('canonical-root-descriptor-conflict');
  if (!descriptor) return null;
  const addressSpace = descriptor.addressSpace ?? expectedAddressSpace ?? 'memory';
  if (expectedAddressSpace != null && descriptor.addressSpace != null && !sameCanonicalAddressSpace(expectedAddressSpace, descriptor.addressSpace)) {
    return unknown('canonical-root-address-space-mismatch');
  }
  if (descriptor.kind === 'absolute-address') {
    return deepFreeze({
      kind: 'absolute',
      addressSpace,
      address: descriptor.address,
      widthBits,
    });
  }
  const rootIdentity = descriptor.rootIdentity ?? fallbackIdentity;
  if (descriptor.kind === 'stack-like') {
    return deepFreeze({
      kind: 'stack-like',
      addressSpace,
      rootIdentity,
      // Root-relative offsets are signed mathematical offsets, not machine
      // addresses. Modulo wrapping here makes linear interval aliasing unsound.
      offset: descriptor.baseOffset,
      widthBits,
      separationSafe: descriptor.linearOffsets,
    });
  }
  const rootEntityId = descriptor.rootEntityId ?? defaultRootEntityId(rootIdentity);
  return deepFreeze({
    kind: 'rooted',
    addressSpace,
    rootIdentity,
    rootEntityId,
    offset: descriptor.baseOffset,
    widthBits,
    ...descriptorSeparationMetadata(descriptor),
    separationSafe: descriptor.linearOffsets,
  });
}

// Validity and index construction both scan the whole graph, so re-running
// them for every address query makes multi-query passes (region
// classification over every load/store, pointer analysis over every value)
// quadratic in function size. Built IR/SSA graphs are immutable after
// construction, but each entry is still keyed on the exact `ir` object and
// the `ssa` identity plus array lengths, so any change in graph shape
// revalidates and rebuilds.
const graphStructureMemo = new WeakMap();

function structureShape(ir, ssa) {
  return [
    Array.isArray(ir.values) ? ir.values.length : -1,
    Array.isArray(ir.nodes) ? ir.nodes.length : -1,
    Array.isArray(ir.blocks) ? ir.blocks.length : -1,
    Array.isArray(ssa?.definitions) ? ssa.definitions.length : -1,
    Array.isArray(ssa?.uses) ? ssa.uses.length : -1,
  ];
}

function sameStructureShape(cached, shape) {
  for (let index = 0; index < cached.length; index += 1) {
    if (cached[index] !== shape[index]) return false;
  }
  return true;
}

function getGraphValidity(ir, options) {
  const cached = graphStructureMemo.get(ir) ?? { ssa: null, shape: [], valid: null, core: null };
  graphStructureMemo.set(ir, cached);
  const shape = structureShape(ir, options.ssa);
  if (cached.valid !== null && cached.ssa === options.ssa && sameStructureShape(cached.shape, shape)) {
    return cached.valid;
  }
  cached.ssa = options.ssa;
  cached.shape = shape;
  cached.core = null;
  cached.valid = identityGraphIsValid(ir, options);
  return cached.valid;
}

function buildContext(ir, options) {
  const cached = graphStructureMemo.get(ir) ?? { ssa: null, shape: [], valid: null, core: null };
  graphStructureMemo.set(ir, cached);
  const shape = structureShape(ir, options.ssa);
  if (cached.core !== null && cached.ssa === options.ssa && sameStructureShape(cached.shape, shape)) {
    return { ir, options, ...cached.core };
  }
  const values = new Map((ir.values ?? []).map((value) => [String(value.id), value]));
  const nodes = new Map((ir.nodes ?? []).map((node) => [String(node.id), node]));
  const blocks = new Map((ir.blocks ?? []).map((block) => [String(block.id), block]));
  const nodePosition = new Map();
  for (const block of blocks.values()) {
    (block.nodeIds ?? []).forEach((nodeId, index) => nodePosition.set(String(nodeId), { blockId: String(block.id), index }));
  }
  const ssaDefinitions = new Map((options.ssa?.definitions ?? []).map((definition) => [String(definition.valueId), definition]));
  const ssaUsesByEntity = new Map();
  for (const use of options.ssa?.uses ?? []) {
    const key = String(use.sourceEntityId);
    const list = ssaUsesByEntity.get(key) ?? [];
    list.push(use);
    ssaUsesByEntity.set(key, list);
  }
  for (const list of ssaUsesByEntity.values()) list.sort((a, b) => { const sa = String(a.useId); const sb = String(b.useId); return sa < sb ? -1 : sa > sb ? 1 : 0; });
  cached.ssa = options.ssa;
  cached.shape = shape;
  cached.core = { values, nodes, blocks, nodePosition, ssaDefinitions, ssaUsesByEntity };
  return { ir, options, ...cached.core };
}

function constantFromNode(value, node) {
  const candidates = [
    value?.metadata?.constant,
    node?.attributes?.constant,
    node?.metadata?.constant,
  ];
  // Canonical Semantic IR values are machine-typed. Only integer/address
  // domains may authorize an exact address constant; legacy untyped inputs
  // retain their historical behavior. Structured constant kinds must also be
  // compatible with that domain. Address-typed constants produced by machine
  // effect lowering intentionally carry a bitvector payload (#5228).
  const machineType = value?.machineType;
  let machineKind = null;
  if (machineType != null && typeof machineType === 'object' && !Array.isArray(machineType)
      && Object.hasOwn(machineType, 'kind')) {
    if (!ADDRESS_INTEGER_MACHINE_KINDS.has(machineType.kind)) {
      return unknown('canonical-address-constant-machine-domain-invalid');
    }
    machineKind = machineType.kind;
  }
  for (const candidate of candidates) {
    if (candidate == null || typeof candidate !== 'object' || Array.isArray(candidate)
        || !Object.hasOwn(candidate, 'kind')) continue;
    const kind = candidate.kind;
    const integerKind = INTEGER_CONSTANT_KINDS.has(kind);
    const addressKind = kind === 'address' && (machineKind == null || machineKind === 'address');
    if (!integerKind && !addressKind) return unknown('canonical-address-constant-kind-mismatch');
  }
  // Proof-grade constants must agree across sources (#5727): adopting the
  // first parsed value let source priority alone decide the exact address for
  // contradictory metadata.
  let parsed = null;
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const value0 = parseInteger(candidate);
    if (value0 == null) return unknown('canonical-address-constant-malformed');
    if (parsed != null && parsed !== value0) {
      return unknown('canonical-address-constant-conflict');
    }
    parsed = value0;
  }
  if (parsed == null) return null;
  const widthSource = candidates.find((candidate) => candidate != null && parseInteger(candidate) != null);
  const widthBits = positiveWidth(widthSource?.widthBits) ?? addressWidth(value, node);
  return scalarConstant(parsed, widthBits, node?.id ?? value?.id ?? null);
}

function sameRoot(left, right) {
  const leftKind = proofRootKind(left);
  const rightKind = proofRootKind(right);
  if (!left || !right || leftKind !== rightKind) return false;
  if (!['rooted', 'stack-like'].includes(leftKind)) return false;
  return rootIdentityKey(left) === rootIdentityKey(right);
}

function mergeAlternatives(proofs, reason) {
  if (!proofs.length) return unknown(reason);
  if (proofs.length === 1) return proofs[0];
  if (proofs.some((proof) => proof.kind === 'unknown' || proof.kind === 'constant')) return unknown(reason);
  if (proofs.every((proof) => proof.kind === 'absolute')) {
    const first = proofs[0];
    return proofs.every((proof) => sameCanonicalAddressSpace(proof.addressSpace, first.addressSpace) && proof.address === first.address)
      ? first
      : unknown(reason);
  }
  const first = proofs[0];
  if (!proofs.every((proof) => sameRoot(first, proof) && sameCanonicalAddressSpace(proof.addressSpace, first.addressSpace))) return unknown(reason);
  const exactOffsets = proofs.every((proof) => proof.kind !== 'root-only' && proof.offset === first.offset);
  if (exactOffsets) {
    return deepFreeze({
      ...stripSeparationMetadata(first),
      ...proofSeparationMetadata(proofs),
      separationSafe: proofs.every((proof) => proof.separationSafe === true),
    });
  }
  return deepFreeze({
    kind: 'root-only',
    addressSpace: first.addressSpace,
    rootKind: proofRootKind(first),
    rootIdentity: first.rootIdentity,
    ...(first.rootEntityId == null ? {} : { rootEntityId: first.rootEntityId }),
    widthBits: first.widthBits,
    ...proofSeparationMetadata(proofs),
    reason: String(reason),
  });
}

function stateBarrierMatches(node, variableKey) {
  if (!node) return false;
  if (node.kind === 'unknown-state-write') return true;
  if (node.kind === 'state-write' && String(node.variable?.key ?? '') === variableKey) return true;
  const summary = node.kind === 'call' ? node.call : node.kind === 'intrinsic' ? node.intrinsic : null;
  if (summary?.stateWrites?.some((ref) => String(ref.key) === variableKey)) return true;
  if (node.kind === 'call' && node.call?.unknownEffects?.categories?.some((category) => {
    const text = String(category).toLowerCase();
    return text.includes('state') || text.includes('register');
  })) return true;
  return false;
}

function earlierLocalStateSource(ctx, node, variableKey) {
  const position = ctx.nodePosition.get(String(node.id));
  if (!position) return { kind: 'none' };
  const block = ctx.blocks.get(position.blockId);
  if (!block) return { kind: 'none' };
  for (let index = position.index - 1; index >= 0; index--) {
    const candidate = ctx.nodes.get(String(block.nodeIds[index]));
    if (!stateBarrierMatches(candidate, variableKey)) continue;
    if (candidate.kind === 'state-write'
      && String(candidate.variable?.key ?? '') === variableKey
      && candidate.completeness === 'complete'
      && candidate.inputs?.length === 1) {
      return { kind: 'source', valueId: String(candidate.inputs[0]), node: candidate };
    }
    return { kind: 'barrier', node: candidate };
  }
  return { kind: 'none' };
}

function blockSuccessorsForCycle(ctx, blockId) {
  const out = [];
  const add = (id) => {
    if (id != null && ctx.blocks.has(String(id))) out.push(String(id));
  };
  const block = ctx.blocks.get(blockId);
  if (block) {
    if (Array.isArray(block.successors)) {
      for (const s of block.successors) add(typeof s === 'object' && s !== null ? (s.to ?? s.target ?? s.blockId) : s);
    }
    if (Array.isArray(block.succ)) {
      for (const s of block.succ) add(typeof s === 'object' && s !== null ? (s.to ?? s.target ?? s.blockId) : s);
    }
    for (const nid of block.nodeIds ?? []) {
      const n = ctx.nodes.get(String(nid));
      if (!n) continue;
      if (Array.isArray(n.targets)) {
        for (const t of n.targets) add(typeof t === 'object' && t !== null ? (t.to ?? t.target ?? t.blockId) : t);
      }
      if (n.targetBlockId != null) add(n.targetBlockId);
      if (n.fallthroughBlockId != null) add(n.fallthroughBlockId);
      if (n.trueTarget != null) add(n.trueTarget);
      if (n.falseTarget != null) add(n.falseTarget);
    }
  }
  const cfgBlocks = ctx.ir?.cfg?.blocks;
  if (Array.isArray(cfgBlocks)) {
    const cb = cfgBlocks.find((b) => String(b?.id) === blockId);
    if (cb && Array.isArray(cb.successors)) {
      for (const s of cb.successors) add(typeof s === 'object' && s !== null ? (s.to ?? s.target ?? s.blockId) : s);
    }
  }
  return out;
}

function blockCanReachSelf(ctx, startBlockId) {
  const seen = new Set();
  const work = [startBlockId];
  while (work.length) {
    const b = work.pop();
    for (const s of blockSuccessorsForCycle(ctx, b)) {
      if (s === startBlockId) return true;
      if (!seen.has(s)) {
        seen.add(s);
        work.push(s);
      }
    }
  }
  return false;
}

function hasPotentialEarlierNonlocalMutation(ctx, node, variableKey) {
  const current = ctx.nodePosition.get(String(node.id));
  let selfCyclic = null;
  for (const candidate of ctx.nodes.values()) {
    if (!stateBarrierMatches(candidate, variableKey)) continue;
    const position = ctx.nodePosition.get(String(candidate.id));
    if (current && position && position.blockId === current.blockId) {
      if (position.index >= current.index) {
        if (selfCyclic === null) selfCyclic = blockCanReachSelf(ctx, current.blockId);
        if (selfCyclic) return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

function entryRoot(ctx, value, node, variable, expectedAddressSpace) {
  const identity = normalizeRootIdentity(variable, ctx.ir.functionId);
  if (identity == null) return unknown('canonical-address-root-identity-invalid');
  const descriptor = suppliedRootDescriptor(ctx, value, node, variable, expectedAddressSpace);
  const supplied = rootFromDescriptor(descriptor, identity, expectedAddressSpace, addressWidth(value, node));
  if (supplied) return supplied;
  return deepFreeze({
    kind: 'rooted',
    addressSpace: expectedAddressSpace ?? 'memory',
    rootIdentity: identity,
    rootEntityId: defaultRootEntityId(identity),
    offset: 0n,
    widthBits: addressWidth(value, node),
    separationSafe: false,
  });
}

function deriveSsaValue(ctx, ssaValueId, expectedAddressSpace, state) {
  const id = String(ssaValueId);
  const visitKey = `ssa:${id}`;
  if (state.visiting.has(visitKey)) return unknown('canonical-address-ssa-cycle');
  if (state.depth >= MAX_DERIVATION_DEPTH) return unknown('canonical-address-depth-exceeded');
  const definition = ctx.ssaDefinitions.get(id);
  if (!definition) return unknown('canonical-address-ssa-definition-missing');
  const nextState = { visiting: new Set(state.visiting).add(visitKey), depth: state.depth + 1 };
  if (definition.kind === 'unknown' || definition.kind === 'undef') return unknown('canonical-address-ssa-unknown-definition');
  if (definition.kind === 'phi') {
    const incoming = definition.incoming ?? [];
    if (!incoming.length) return unknown('canonical-address-ssa-phi-empty');
    return mergeAlternatives(
      incoming.map((item) => deriveSsaValue(ctx, item.valueId, expectedAddressSpace, nextState)),
      'canonical-address-ssa-phi-not-exact',
    );
  }
  if (definition.kind === 'entry') {
    const variable = definition.proof?.variableIdentity ?? {
      key: definition.variableKey ?? `ssa-entry:${definition.definitionId}`,
      kind: 'logical-state',
      scope: 'function',
    };
    const semanticValue = definition.proof?.sourceSemanticValueId == null
      ? null
      : ctx.values.get(String(definition.proof.sourceSemanticValueId));
    return entryRoot(ctx, semanticValue, null, variable, expectedAddressSpace);
  }
  const sourceSemanticValueId = definition.proof?.sourceSemanticValueId;
  if (sourceSemanticValueId == null) return unknown('canonical-address-ssa-source-value-missing');
  return deriveValue(ctx, sourceSemanticValueId, expectedAddressSpace, nextState);
}

function isImplicitEntryUndef(ctx, ssaValueId) {
  const definition = ctx.ssaDefinitions.get(String(ssaValueId));
  return definition?.kind === 'undef' && definition.proof?.kind === 'implicit-undef';
}

function deriveStateRead(ctx, value, node, expectedAddressSpace, state) {
  const variable = node.variable;
  const variableKey = String(variable?.key ?? '');
  if (!variableKey) return unknown('canonical-address-state-root-missing');

  if (ctx.ssaDefinitions.size) {
    const uses = (ctx.ssaUsesByEntity.get(String(node.id)) ?? [])
      .filter((use) => String(use.proof?.variableIdentity?.key ?? use.proof?.sourceVariableKey ?? '') === variableKey);
    const reaching = [...new Set(uses.map((use) => String(use.valueId)))].sort();
    if (reaching.length && !reaching.every((ssaValueId) => isImplicitEntryUndef(ctx, ssaValueId))) {
      return mergeAlternatives(
        reaching.map((ssaValueId) => deriveSsaValue(ctx, ssaValueId, expectedAddressSpace, state)),
        'canonical-address-state-ssa-uses-disagree',
      );
    }
    // Generic SSA uses an explicit implicit-undef seed when the IR did not
    // materialize incoming machine state as an entry value. That sentinel
    // means "no earlier semantic definition", not "a clobber occurred". Let
    // the state-read variable identity (and any architecture-neutral root
    // descriptor supplied by the target boundary) establish the incoming root.
    // Any real definition/unknown/phi above still takes the SSA path and keeps
    // conservative clobber behavior.
  }

  const local = earlierLocalStateSource(ctx, node, variableKey);
  if (local.kind === 'source') return deriveValue(ctx, local.valueId, expectedAddressSpace, state);
  if (local.kind === 'barrier') return unknown('canonical-address-state-clobbered-before-read');
  if (hasPotentialEarlierNonlocalMutation(ctx, node, variableKey)) {
    return unknown('canonical-address-state-reaching-definition-needs-ssa');
  }
  return entryRoot(ctx, value, node, variable, expectedAddressSpace);
}

function signedDisplacement(constantProof, targetWidth, subtract = false) {
  if (constantProof?.kind !== 'constant') return null;
  const constWidth = constantProof.widthBits ?? null;
  if (constWidth != null && targetWidth != null && constWidth !== targetWidth) {
    return null;
  }
  const width = targetWidth ?? constWidth;
  let delta = constantProof.value;
  if (width != null) {
    delta = BigInt.asIntN(width, delta);
  }
  return subtract ? -delta : delta;
}

function addToRoot(proof, constantProof, widthBits, preserveSeparation, subtract = false) {
  if (proof.kind === 'root-only') return proof;
  const width = widthBits ?? proof.widthBits ?? null;
  const delta = typeof constantProof === 'bigint'
    ? (subtract ? -constantProof : constantProof)
    : signedDisplacement(constantProof, width, subtract);
  if (delta == null) return unknown('canonical-address-wrap-incompatible');
  if (proof.kind === 'absolute') {
    const address = normalizeModulo(proof.address + delta, width);
    return deepFreeze({ ...proof, address, widthBits: width });
  }
  if (!['rooted', 'stack-like'].includes(proof.kind)) return unknown('canonical-address-nonroot-offset');
  if (proof.widthBits != null && width != null && proof.widthBits !== width) {
    return unknown('canonical-address-wrap-incompatible');
  }
  const nextOffset = proof.offset + delta;
  if (width != null && BigInt.asIntN(width, nextOffset) !== nextOffset) {
    return unknown('canonical-address-offset-wrap');
  }
  return deepFreeze({
    ...proof,
    offset: nextOffset,
    widthBits: width,
    separationSafe: proof.separationSafe === true && preserveSeparation === true,
  });
}

function constantValue(proof) {
  return proof?.kind === 'constant' ? proof.value : null;
}

function deriveArithmetic(ctx, value, node, expectedAddressSpace, state) {
  if (!Array.isArray(node.inputs) || node.inputs.length !== 2) return unknown('canonical-address-arithmetic-arity');
  const left = deriveValue(ctx, node.inputs[0], expectedAddressSpace, state);
  const right = deriveValue(ctx, node.inputs[1], expectedAddressSpace, state);
  const operator = typeof node.operator === 'string' ? node.operator.toLowerCase() : '';
  const widthBits = addressWidth(value, node) ?? left.widthBits ?? right.widthBits ?? null;
  const leftConstant = constantValue(left);
  const rightConstant = constantValue(right);

  if (operator === 'add') {
    if (leftConstant != null && rightConstant != null) {
      return scalarConstant(normalizeModulo(leftConstant + rightConstant, widthBits), widthBits, node.id);
    }
    if (rightConstant != null && left.kind !== 'unknown' && left.kind !== 'constant') {
      if (rightConstant === 0n && (left.widthBits == null || widthBits == null || left.widthBits === widthBits)) return left;
      return addToRoot(left, right, widthBits, node.kind === 'address' || left.kind === 'stack-like', false);
    }
    if (leftConstant != null && right.kind !== 'unknown' && right.kind !== 'constant') {
      if (leftConstant === 0n && (right.widthBits == null || widthBits == null || right.widthBits === widthBits)) return right;
      return addToRoot(right, left, widthBits, node.kind === 'address' || right.kind === 'stack-like', false);
    }
    return unknown('canonical-address-indexed-or-nonconstant-add');
  }
  if (operator === 'sub') {
    if (leftConstant != null && rightConstant != null) {
      return scalarConstant(normalizeModulo(leftConstant - rightConstant, widthBits), widthBits, node.id);
    }
    if (rightConstant != null && left.kind !== 'unknown' && left.kind !== 'constant') {
      if (rightConstant === 0n && (left.widthBits == null || widthBits == null || left.widthBits === widthBits)) return left;
      return addToRoot(left, right, widthBits, node.kind === 'address' || left.kind === 'stack-like', true);
    }
    return unknown('canonical-address-indexed-or-nonconstant-sub');
  }
  return unknown('canonical-address-arithmetic-operator-unsupported');
}

function operationMetadata(node) {
  return node?.attributes?.machineEffects?.operationMetadata ?? {};
}

function deriveAddWithCarry(ctx, value, node, expectedAddressSpace, state) {
  if (!Array.isArray(node.outputs) || node.outputs.length === 0 || String(node.outputs[0]) !== String(value.id)) {
    return unknown('canonical-address-add-with-carry-nonprimary-output');
  }
  if (!Array.isArray(node.inputs) || node.inputs.length < 3) return unknown('canonical-address-add-with-carry-arity');
  const metadata = operationMetadata(node);
  const subtract = metadata.subtract === true;
  const carry = deriveValue(ctx, node.inputs[2], expectedAddressSpace, state);
  const expectedCarry = subtract ? 1n : 0n;
  if (constantValue(carry) !== expectedCarry) return unknown('canonical-address-add-with-carry-noncanonical-carry');

  let rhsId = node.inputs[1];
  if (subtract) {
    const rhsValue = ctx.values.get(String(rhsId));
    const rhsNode = rhsValue?.definitionNodeId == null ? null : ctx.nodes.get(String(rhsValue.definitionNodeId));
    if (rhsNode?.kind !== 'unary' || typeof rhsNode.operator !== 'string' || rhsNode.operator.toLowerCase() !== 'not' || rhsNode.inputs?.length !== 1) {
      return unknown('canonical-address-add-with-carry-subtract-rhs-not-proven');
    }
    rhsId = rhsNode.inputs[0];
  }

  const left = deriveValue(ctx, node.inputs[0], expectedAddressSpace, state);
  const right = deriveValue(ctx, rhsId, expectedAddressSpace, state);
  const widthBits = addressWidth(value, node) ?? left.widthBits ?? right.widthBits ?? null;
  const leftConstant = constantValue(left);
  const rightConstant = constantValue(right);

  if (leftConstant != null && rightConstant != null) {
    const result = subtract ? leftConstant - rightConstant : leftConstant + rightConstant;
    return scalarConstant(normalizeModulo(result, widthBits), widthBits, node.id);
  }
  if (rightConstant != null && left.kind !== 'unknown' && left.kind !== 'constant') {
    if (rightConstant === 0n && (left.widthBits == null || widthBits == null || left.widthBits === widthBits)) return left;
    return addToRoot(left, right, widthBits, true, subtract);
  }
  if (!subtract && leftConstant != null && right.kind !== 'unknown' && right.kind !== 'constant') {
    if (leftConstant === 0n && (right.widthBits == null || widthBits == null || right.widthBits === widthBits)) return right;
    return addToRoot(right, left, widthBits, true, false);
  }
  return unknown('canonical-address-add-with-carry-nonconstant-offset');
}

function deriveValue(ctx, valueId, expectedAddressSpace, state) {
  const id = String(valueId);
  const visitKey = `semantic:${id}`;
  if (state.visiting.has(visitKey)) return unknown('canonical-address-semantic-cycle');
  if (state.depth >= MAX_DERIVATION_DEPTH) return unknown('canonical-address-depth-exceeded');
  const value = ctx.values.get(id);
  if (!value) return unknown('canonical-address-value-missing');
  if (value.kind === 'unknown' || value.kind === 'undef') return unknown('canonical-address-value-unknown');
  const node = value.definitionNodeId == null ? null : ctx.nodes.get(String(value.definitionNodeId));
  const nextState = { visiting: new Set(state.visiting).add(visitKey), depth: state.depth + 1 };

  // Entry roots are resolved through entryRoot exactly once. Keeping this
  // before the generic semantic-descriptor path both preserves the variable
  // identity in provider requests and prevents a null provider response from
  // being queried a second time.
  if (value.kind === 'entry') {
    if (value.variableKey == null) return unknown('canonical-address-entry-root-identity-missing');
    const variable = { key: value.variableKey, kind: 'logical-state', scope: 'function' };
    return entryRoot(ctx, value, null, variable, expectedAddressSpace);
  }
  if (!node) return unknown('canonical-address-definition-node-missing');
  if (node.kind === 'state-read') {
    return deriveStateRead(ctx, value, node, expectedAddressSpace, nextState);
  }

  const semanticDescriptor = suppliedRootDescriptor(ctx, value, node, node?.variable ?? null, expectedAddressSpace);
  if (semanticDescriptor) {
    const identity = deepFreeze({
      kind: 'semantic-value-root',
      functionId: String(ctx.ir.functionId),
      valueIdentity: value.variableKey == null ? String(value.id) : String(value.variableKey),
    });
    const supplied = rootFromDescriptor(semanticDescriptor, identity, expectedAddressSpace, addressWidth(value, node));
    if (supplied) return supplied;
  }

  if (node.kind === 'const') {
    return constantFromNode(value, node) ?? unknown('canonical-address-constant-not-exact');
  }
  if (node.kind === 'copy') {
    if (!Array.isArray(node.inputs) || node.inputs.length !== 1) return unknown('canonical-address-copy-arity');
    const inputValue = ctx.values.get(String(node.inputs[0]));
    const inputNode = inputValue?.definitionNodeId == null
      ? null
      : ctx.nodes.get(String(inputValue.definitionNodeId));
    const inputWidth = addressWidth(inputValue, inputNode);
    const outputWidth = addressWidth(value, node);
    if (inputWidth == null || outputWidth == null || inputWidth !== outputWidth) {
      return unknown('canonical-address-copy-width-not-preserved');
    }
    return deriveValue(ctx, node.inputs[0], expectedAddressSpace, nextState);
  }
  if ((node.kind === 'intrinsic' || node.kind === 'binary') && typeof node.operator === 'string' && node.operator.toLowerCase() === 'add-with-carry') {
    return deriveAddWithCarry(ctx, value, node, expectedAddressSpace, nextState);
  }
  if (node.kind === 'address' || node.kind === 'binary') {
    return deriveArithmetic(ctx, value, node, expectedAddressSpace, nextState);
  }
  return unknown(`canonical-address-transform-not-proven:${String(node.kind ?? 'unknown')}`);
}

function exactAddressRootId(proof) {
  return `entity_memory_address_${stableDigest({
    version: CANONICAL_ADDRESS_DERIVATION_VERSION,
    addressSpace: proof.addressSpace,
    rootKind: proof.kind,
    rootIdentity: proof.rootIdentity,
    rootEntityId: proof.rootEntityId ?? null,
    canonicalOffset: proof.offset.toString(),
    widthBits: proof.widthBits ?? null,
  })}`;
}

function absoluteAddressRootId(proof, address) {
  return `entity_memory_address_${stableDigest({
    version: CANONICAL_ADDRESS_DERIVATION_VERSION,
    addressSpace: proof.addressSpace,
    rootKind: proof.kind,
    canonicalAddress: address,
    widthBits: proof.widthBits ?? null,
  })}`;
}

export function canonicalAddressProofToRegionEvidence(proof) {
  if (!proof || proof.kind === 'unknown' || proof.kind === 'constant' || proof.kind === 'root-only') return null;
  if (proof.kind === 'absolute') {
    const address = canonicalAddress(proof.address);
    // Canonical comparison, not raw equality: `"MEMORY"` is flat memory spelled
    // non-canonically, not a genuine non-memory domain, so it must not be
    // reclassified as a rooted storage domain (#8879).
    const proofSpace = canonicalAddressSpace(proof.addressSpace) ?? FLAT_MEMORY_SPACE;
    if (proofSpace === FLAT_MEMORY_SPACE) return deepFreeze({ kind: 'global-absolute', address });
    return deepFreeze({
      kind: 'rooted-offset',
      rootEntityId: absoluteAddressRootId(proof, address),
      offset: '0',
      addressSpace: proofSpace,
    });
  }
  if (proof.kind === 'stack-like') {
    const proofSpaceCanonical = canonicalAddressSpace(proof.addressSpace);
    const proofSpace = proofSpaceCanonical && proofSpaceCanonical !== FLAT_MEMORY_SPACE
      ? proofSpaceCanonical : null;
    if (proof.separationSafe === false || proofSpace != null) {
      return deepFreeze({
        kind: 'rooted-offset',
        rootEntityId: exactAddressRootId(proof),
        offset: '0',
        ...(proofSpace ? { addressSpace: proofSpace } : {}),
        ...(proof.rootIdentity == null ? {} : { rootIdentity: proof.rootIdentity }),
      });
    }
    return deepFreeze({
      kind: 'stack-fixed',
      offset: proof.offset.toString(),
      ...(proof.rootIdentity == null ? {} : { rootIdentity: proof.rootIdentity }),
    });
  }
  if (proof.kind !== 'rooted') return null;
  // Preserve the proof's proven storage domain into the region layer (#5901).
  // Flat `memory` rooted-offsets keep their historical shape; a rooted proof
  // in `tls`/`io`/etc. must not silently become a flat memory region.
  const proofSpaceCanonical = canonicalAddressSpace(proof.addressSpace);
  const proofSpace = proofSpaceCanonical && proofSpaceCanonical !== FLAT_MEMORY_SPACE
    ? proofSpaceCanonical : null;
  if (proof.separationSafe) {
    return deepFreeze({
      kind: 'rooted-offset',
      rootEntityId: proof.rootEntityId,
      offset: proof.offset.toString(),
      ...(proofSpace ? { addressSpace: proofSpace } : {}),
    });
  }
  return deepFreeze({
    kind: 'rooted-offset',
    rootEntityId: exactAddressRootId(proof),
    offset: '0',
    ...(proofSpace ? { addressSpace: proofSpace } : {}),
  });
}

export function deriveCanonicalAddressProof(ir, addressValueId, options = {}) {
  if (!ir || typeof ir !== 'object' || Array.isArray(ir)) return unknown('canonical-address-ir-required');
  if (addressValueId == null) return unknown('canonical-address-value-id-required');
  const normalizedAddressValueId = identityString(addressValueId);
  if (normalizedAddressValueId == null || !getGraphValidity(ir, options)) return unknown('canonical-address-identity-invalid');
  const expectedAddressSpace = options.addressSpace == null
    ? FLAT_MEMORY_SPACE
    : canonicalAddressSpace(options.addressSpace);
  if (expectedAddressSpace == null) return unknown('canonical-address-address-space-invalid');
  const ctx = buildContext(ir, options);
  let proof = deriveValue(ctx, normalizedAddressValueId, expectedAddressSpace, { visiting: new Set(), depth: 0 });
  if (proof.kind === 'constant') {
    proof = deepFreeze({
      kind: 'absolute',
      addressSpace: expectedAddressSpace,
      address: proof.value,
      widthBits: proof.widthBits,
    });
  }
  return proof;
}

export function deriveCanonicalRegionEvidence(ir, addressValueId, options = {}) {
  return canonicalAddressProofToRegionEvidence(deriveCanonicalAddressProof(ir, addressValueId, options));
}

export function sameCanonicalAddressProof(left, right) {
  if (!left || !right) return false;
  if (left.kind === 'unknown' || right.kind === 'unknown') return false;
  if (left.kind === 'constant' || right.kind === 'constant') return false;
  if (left.kind === 'absolute' || right.kind === 'absolute') {
    return left.kind === 'absolute' && right.kind === 'absolute'
      && sameCanonicalAddressSpace(left.addressSpace, right.addressSpace)
      && left.address === right.address;
  }
  if (left.kind === 'root-only' || right.kind === 'root-only') return false;
  return sameRoot(left, right) && left.offset === right.offset;
}
