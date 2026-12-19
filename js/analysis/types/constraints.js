/**
 * P7-4 — type constraint model.
 *
 * The type architecture has four layers, and they are kept apart even when
 * their representations happen to be compatible (§10):
 *
 *   MachineType             — what the hardware moved: width, class, address space
 *   ABIType                 — how a value was passed or returned
 *   RecoveredStructuralType — inferred layout: fields, intervals, arrays
 *   NominalLanguageType     — a named source-language type
 *
 * Collapsing them is tempting because `int32` at the machine layer and `int` at
 * the nominal layer often coincide. They are still different claims with
 * different authority, and a contradiction at one layer says nothing about the
 * others.
 *
 * The other structural rule is P7-INV-005: hard and soft evidence are separate
 * kinds, not two ends of one confidence scale. Soft evidence ranks candidates;
 * it can never erase a hard contradiction, and no amount of it promotes a
 * conclusion to certainty.
 */

import { deepFreeze, stableDigest, stableStringify } from '../../core/identity/index.js';

export const TYPE_CONSTRAINT_SCHEMA_VERSION = 1;

export const TYPE_LAYERS = Object.freeze([
  'machine',
  'abi',
  'structural',
  'nominal',
]);

/**
 * Hard constraint kinds. Each is something the binary or a verified authority
 * *states*, not something an analysis guessed.
 */
export const HARD_CONSTRAINT_KINDS = Object.freeze([
  'access-width',
  'abi-location',
  'debug-type',
  'runtime-metadata-type',
  'pointer-stride',
  'call-prototype',
  'user-declared',
  'structural-field',
  'recursive-pointer',
  'array-stride',
  'nested-aggregate',
  'call-return-type',
  'abi-structural',
]);

/** Soft evidence kinds. These rank candidates and nothing more. */
export const SOFT_EVIDENCE_KINDS = Object.freeze([
  'symbol-spelling',
  'selector-pattern',
  'runtime-library-pattern',
  'use-shape',
  'array-stride-heuristic',
  'signature-candidate',
  'decompiler-hint',
]);

/**
 * Where a constraint's authority comes from. `debug-matched` is deliberately
 * distinct from `debug-unmatched`: only an identity-verified debug source may
 * ever produce a hard constraint (P7-5, FM-7).
 */
export const CONSTRAINT_ORIGINS = Object.freeze([
  'binary-evidence',
  'abi-boundary',
  'debug-matched',
  'debug-unmatched',
  'runtime-verified',
  'runtime-observed',
  'library-model',
  'user-approved',
  'heuristic',
]);

/** Origins permitted to state a hard constraint. */
const HARD_ORIGINS = new Set(['binary-evidence', 'abi-boundary', 'debug-matched', 'runtime-verified', 'user-approved']);

const LAYER_SET = new Set(TYPE_LAYERS);
const HARD_SET = new Set(HARD_CONSTRAINT_KINDS);
const SOFT_SET = new Set(SOFT_EVIDENCE_KINDS);
const ORIGIN_SET = new Set(CONSTRAINT_ORIGINS);
const NUMERIC_DESCRIPTOR_FIELDS = new Set(['widthBits', 'sizeBytes', 'totalSizeBytes', 'alignBytes', 'offset', 'strideBytes', 'length']);

function fail(code) { throw new TypeError(code); }

function nonEmpty(value, code) {
  const text = String(value ?? '').trim();
  if (!text) fail(code);
  return text;
}

function strictNonEmpty(value, code) {
  if (typeof value !== 'string') fail(code);
  const text = value.trim();
  if (!text) fail(code);
  return text;
}

function idList(values, code) {
  if (values == null) return [];
  if (!Array.isArray(values)) fail(code);
  return [...new Set(values.map((value) => nonEmpty(value, code)))].sort();
}

function toBigInt(val, fallback = 0n) {
  if (val == null) return fallback;
  /* Structural integer authority accepts only the same primitive forms used
     by canonicalDescriptorMaterial(). Never invoke BigInt() on a structured
     value: its ToPrimitive step would launder arrays/objects/booleans into
     hard layout evidence. */
  return canonicalInteger(val);
}

function canonicalInteger(val) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return Number.isSafeInteger(val) ? BigInt(val) : null;
  if (typeof val !== 'string' || !val.trim()) return null;
  try { return BigInt(val.trim()); } catch { return null; }
}

// One descriptor bound also limits downstream canonical serialization's tree
// expansion. Unique-node limits alone do not bound a highly shared DAG.
export const TYPE_DESCRIPTOR_LIMITS = Object.freeze({ nodes:4096, expandedNodes:16384, depth:64, stringLength:4096 });
function snapshotDescriptor(descriptor, layer) {
  const seen = new WeakMap(), active = new WeakSet(), costs = new WeakMap(), heights = new WeakMap();
  let nodes = 0, expanded = 0;
  const reserve = (amount) => {
    if (expanded + amount > TYPE_DESCRIPTOR_LIMITS.expandedNodes) fail('type-claim-descriptor-expansion-budget');
    expanded += amount;
  };
  const visit = (value, depth = 0) => {
    if (depth > TYPE_DESCRIPTOR_LIMITS.depth) fail('type-claim-descriptor-depth-budget');
    if (value == null || typeof value !== 'object') {
      if (typeof value === 'string' && value.length > TYPE_DESCRIPTOR_LIMITS.stringLength) fail('type-claim-descriptor-string-budget');
      if (typeof value === 'bigint' && value.toString(16).length > 1024) fail('type-claim-descriptor-integer-budget');
      if (typeof value === 'function' || typeof value === 'symbol' || (typeof value === 'number' && !Number.isFinite(value))) fail('type-claim-descriptor-invalid');
      reserve(1); return value;
    }
    if (active.has(value)) fail('type-claim-descriptor-cycle');
    if (seen.has(value)) {
      if (depth + heights.get(value) > TYPE_DESCRIPTOR_LIMITS.depth) fail('type-claim-descriptor-depth-budget');
      reserve(costs.get(value)); return seen.get(value);
    }
    if (nodes >= TYPE_DESCRIPTOR_LIMITS.nodes) fail('type-claim-descriptor-node-budget');
    nodes++;
    let isArray, descriptors;
    try {
      isArray = Array.isArray(value);
      const proto = Object.getPrototypeOf(value);
      if (!isArray && proto !== Object.prototype && proto !== null) fail('type-claim-descriptor-invalid');
      descriptors = Object.getOwnPropertyDescriptors(value);
    } catch { fail('type-claim-descriptor-invalid'); }
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length > TYPE_DESCRIPTOR_LIMITS.nodes) fail('type-claim-descriptor-node-budget');
    if (isArray) {
      const length = descriptors.length?.value;
      if (!Number.isSafeInteger(length) || length > TYPE_DESCRIPTOR_LIMITS.nodes || length !== keys.length - 1) fail('type-claim-descriptor-array-budget');
      for (let i = 0; i < length; i++) if (!Object.hasOwn(descriptors,String(i))) fail('type-claim-descriptor-invalid');
    }
    const start = expanded;reserve(1);
    const out = isArray ? [] : {};seen.set(value,out);active.add(value);
    let height = 0;
    try {
      for (const key of keys) {
        if (isArray && key === 'length') continue;
        const property = descriptors[key];
        if (typeof key !== 'string' || !property.enumerable) fail('type-claim-descriptor-invalid');
        if (!Object.hasOwn(property,'value')) fail('type-claim-descriptor-accessor');
        if (key === 'abiProfile' && property.value != null && typeof property.value !== 'string') fail('abi-profile-invalid');
        if (layer === 'structural' && (key === 'targetEntityId' || key === 'elementEntityId')
            && property.value != null && canonicalDependencyIdentity(property.value) == null) {
          fail('structural-identity-invalid');
        }
        if (layer === 'structural' && NUMERIC_DESCRIPTOR_FIELDS.has(key) && property.value != null
            && canonicalInteger(property.value) == null) {
          fail(`structural-${({sizeBytes:'size',alignBytes:'align',strideBytes:'stride',totalSizeBytes:'total-size',widthBits:'width'})[key] ?? key}-invalid`);
        }
        const child = visit(property.value,depth + 1);
        height = Math.max(height,1 + ((property.value && typeof property.value === 'object') ? heights.get(property.value) : 0));
        Object.defineProperty(out,key,{value:child,enumerable:true,configurable:true,writable:true});
      }
    } finally { active.delete(value); }
    costs.set(value,expanded - start);heights.set(value,height);return out;
  };
  return visit(descriptor);
}

function canonicalDescriptorMaterial(layer, descriptor) {
  if (layer === 'nominal' || descriptor == null || typeof descriptor !== 'object') return descriptor;
  const seen = new WeakMap();
  const visit = (value, field = null) => {
    if (field != null && NUMERIC_DESCRIPTOR_FIELDS.has(field)) {
      const integer = canonicalInteger(value);
      if (integer != null) return integer;
    }
    if (value == null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    const out = Array.isArray(value) ? [] : {};
    seen.set(value, out);
    for (const [key, child] of Object.entries(value)) {
      Object.defineProperty(out, key, {
        value: visit(child, key),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  };
  return visit(descriptor);
}

function numericValuesDiffer(left, right) {
  const a = canonicalInteger(left);
  const b = canonicalInteger(right);
  if (a != null && b != null) return a !== b;
  return left !== right;
}

export function canonicalDescriptorString(layer, descriptor) {
  return stableStringify(canonicalDescriptorMaterial(layer, descriptor));
}

export function canonicalDependencyIdentity(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

const STRUCTURAL_IDENTITY_FIELDS = Object.freeze(['targetEntityId', 'elementEntityId']);

function validateStructuralIdentityFields(node) {
  if (node == null || typeof node !== 'object') return;
  for (const field of STRUCTURAL_IDENTITY_FIELDS) {
    const value = node[field];
    if (value != null && canonicalDependencyIdentity(value) == null) fail('structural-identity-invalid');
  }
}

const NESTED_STRUCTURAL_TYPE_KEYS = Object.freeze(['memberType', 'elementType', 'pointeeType']);

function validateStructuralDescriptorValue(value, seen = new WeakSet()) {
  if (value == null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const child of value) validateStructuralDescriptorValue(child, seen);
    return;
  }

  // Validate semantic type nodes only; unrelated metadata stays outside this contract.
  validateStructuralIdentityFields(value);
  const zeroLengthArray = (value.kind === 'array' && toBigInt(value.length, null) === 0n)
    || (value.memberType?.kind === 'array' && toBigInt(value.memberType?.length, null) === 0n);

  if (value.widthBits != null) {
    const width = toBigInt(value.widthBits, null);
    if (width == null || width <= 0n) fail('structural-width-invalid');
  }
  if (value.offset != null) {
    const offset = toBigInt(value.offset, null);
    if (offset == null || offset < 0n) fail('structural-offset-invalid');
  }
  if (value.sizeBytes != null) {
    const size = toBigInt(value.sizeBytes, null);
    if (size == null || size < 0n || (size === 0n && !zeroLengthArray)) fail('structural-size-invalid');
  }
  if (value.totalSizeBytes != null) {
    const size = toBigInt(value.totalSizeBytes, null);
    if (size == null || size < 0n || (size === 0n && !zeroLengthArray)) fail('structural-total-size-invalid');
  }
  if (value.sizeBytes != null && value.totalSizeBytes != null
    && toBigInt(value.sizeBytes, null) !== toBigInt(value.totalSizeBytes, null)) {
    fail('structural-total-size-conflict');
  }
  if (value.alignBytes != null) {
    const align = toBigInt(value.alignBytes, null);
    if (align == null || align <= 0n) fail('structural-align-invalid');
  }
  if (value.strideBytes != null) {
    const stride = toBigInt(value.strideBytes, null);
    if (stride == null || stride <= 0n) fail('structural-stride-invalid');
  }
  if (value.length != null) {
    const length = toBigInt(value.length, null);
    if (length == null || length < 0n) fail('structural-length-invalid');
  }

  if (value.kind === 'array') {
    const stride = toBigInt(value.strideBytes, null);
    const length = toBigInt(value.length, null);
    const elementSize = toBigInt(value.elementType?.sizeBytes ?? value.elementType?.totalSizeBytes, null);
    if (stride != null && elementSize != null && stride < elementSize) fail('structural-array-stride-conflict');
    const size = toBigInt(value.totalSizeBytes ?? value.sizeBytes, null);
    if (size != null && stride != null && length != null && size !== stride * length) {
      fail('structural-array-size-conflict');
    }
  }
  if (value.members != null) {
    if (!Array.isArray(value.members)) fail('structural-members-invalid');
    for (const member of value.members) {
      if (!member || typeof member !== 'object' || Array.isArray(member)) fail('structural-member-invalid');
    }
  }
  if (value.kind === 'union' && Array.isArray(value.members)) {
    for (const member of value.members) {
      if (toBigInt(member.offset, 0n) !== 0n) fail('structural-union-offset-invalid');
    }
  }

  for (const key of NESTED_STRUCTURAL_TYPE_KEYS) {
    validateStructuralDescriptorValue(value[key], seen);
  }
  if (Array.isArray(value.members)) validateStructuralDescriptorValue(value.members, seen);
}

function canonicalizeStructuralValue(value, seen) {
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (key === 'length') continue;
      const property = descriptors[key];
      if (!Object.prototype.hasOwnProperty.call(property, 'value')) {
        Object.defineProperty(out, key, property);
        continue;
      }
      Object.defineProperty(out, key, {
        ...property,
        value: canonicalizeStructuralValue(property.value, seen),
      });
    }
    if (descriptors.length) Object.defineProperty(out, 'length', descriptors.length);
    return out;
  }

  const out = {};
  seen.set(value, out);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    const property = descriptors[key];
    if (!Object.prototype.hasOwnProperty.call(property, 'value')) {
      Object.defineProperty(out, key, property);
      continue;
    }
    const child = key === 'members' && Array.isArray(property.value)
      ? canonicalizeStructuralMembersInternal(property.value, seen)
      : canonicalizeStructuralValue(property.value, seen);
    Object.defineProperty(out, key, { ...property, value: child });
  }
  return out;
}

function canonicalizeStructuralMembersInternal(members, seen) {
  if (seen.has(members)) return seen.get(members);
  const canonical = [];
  seen.set(members, canonical);

  if (!members.every((member) => member != null && typeof member === 'object' && !Array.isArray(member))) {
    for (const member of members) canonical.push(canonicalizeStructuralValue(member, seen));
    return canonical;
  }

  const sorted = members.map((rawMember) => {
    const member = canonicalizeStructuralValue(rawMember, seen);
    return {
      member,
      offset: canonicalInteger(member.offset ?? 0),
      canonical: canonicalDescriptorString('structural', member),
    };
  }).sort((left, right) => {
    if (left.offset != null && right.offset != null) {
      if (left.offset < right.offset) return -1;
      if (left.offset > right.offset) return 1;
    } else if (left.offset != null) {
      return -1;
    } else if (right.offset != null) {
      return 1;
    }
    return left.canonical < right.canonical ? -1 : left.canonical > right.canonical ? 1 : 0;
  });

  let previous = null;
  for (const entry of sorted) {
    if (entry.canonical === previous) continue;
    canonical.push(entry.member);
    previous = entry.canonical;
  }
  return canonical;
}

export function canonicalizeStructuralMembers(members) {
  if (!Array.isArray(members)) return members;
  return canonicalizeStructuralMembersInternal(members, new WeakMap());
}

function canonicalizeStructuralDescriptor(descriptor) {
  return canonicalizeStructuralValue(descriptor, new WeakMap());
}

function validateDescriptor(layer, descriptor) {
  if (descriptor == null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    fail('type-claim-descriptor-required');
  }
  if (layer === 'structural') validateStructuralDescriptorValue(descriptor);
}

/**
 * A type claim at one layer.
 *
 * `descriptor` is layer-specific and opaque here; two claims are compared by
 * their canonical serialization, so equality means "the same claim", not "the
 * same object".
 */
export function createTypeClaim(input = {}) {
  const layer = strictNonEmpty(input.layer, 'type-claim-layer-required');
  if (!LAYER_SET.has(layer)) fail('type-claim-invalid-layer');
  const descriptor = input.descriptor ?? null;
  if (descriptor == null) fail('type-claim-descriptor-required');
  const snapshot = snapshotDescriptor(descriptor, layer);
  const claim = {
    layer,
    entityId: nonEmpty(input.entityId, 'type-claim-entity-required'),
    descriptor: layer === 'structural' ? canonicalizeStructuralDescriptor(snapshot) : snapshot,
  };
  validateDescriptor(layer, claim.descriptor);
  claim.key = stableDigest({ layer: claim.layer, entityId: claim.entityId, descriptor: canonicalDescriptorMaterial(layer, claim.descriptor) });
  return deepFreeze(claim);
}

function canonicalHardAbiProfile(value) {
  if (value == null) return null;
  const abiProfile = strictNonEmpty(value, 'abi-profile-invalid');
  if (abiProfile.startsWith('unsupported')) fail(`abi-profile-unsupported:${abiProfile}`);
  return abiProfile;
}

function bindClaimAbiProfile(claim, abiProfile) {
  if (abiProfile == null) return claim;
  const hasClaimProfile = Object.hasOwn(claim.descriptor, 'abiProfile');
  if (!hasClaimProfile && claim.layer !== 'abi') return claim;
  if (hasClaimProfile && claim.descriptor.abiProfile === abiProfile) return claim;

  const properties = Object.getOwnPropertyDescriptors(claim.descriptor);
  properties.abiProfile = { value: abiProfile, enumerable: true, configurable: true, writable: true };
  const descriptor = Array.isArray(claim.descriptor) ? [] : {};
  Object.defineProperties(descriptor, properties);
  return createTypeClaim({ layer: claim.layer, entityId: claim.entityId, descriptor });
}

export function createHardConstraint(input = {}) {
  const kind = strictNonEmpty(input.kind, 'hard-constraint-kind-required');
  if (!HARD_SET.has(kind)) fail('hard-constraint-invalid-kind');
  const origin = strictNonEmpty(input.origin, 'hard-constraint-origin-required');
  if (!ORIGIN_SET.has(origin)) fail('hard-constraint-invalid-origin');
  // The structural guard against FM-7: a heuristic or an unmatched debug file
  // cannot state a hard fact no matter how confident it sounds.
  if (!HARD_ORIGINS.has(origin)) fail(`hard-constraint-origin-not-authoritative:${origin}`);

  const claim = createTypeClaim(input.claim ?? {});
  const constraintAbiProfile = canonicalHardAbiProfile(input.abiProfile);
  const claimAbiProfile = canonicalHardAbiProfile(
    Object.hasOwn(claim.descriptor, 'abiProfile') ? claim.descriptor.abiProfile : null,
  );
  if (constraintAbiProfile != null && claimAbiProfile != null && constraintAbiProfile !== claimAbiProfile) {
    fail('abi-profile-conflict');
  }
  const abiProfile = constraintAbiProfile ?? claimAbiProfile;
  const canonicalClaim = bindClaimAbiProfile(claim, abiProfile);

  return deepFreeze({
    kind,
    origin,
    claim: canonicalClaim,
    evidenceIds: idList(input.evidenceIds, 'hard-constraint-invalid-evidence-ids'),
    providerVersion: input.providerVersion == null ? null : String(input.providerVersion),
    buildIdentity: input.buildIdentity == null ? null : String(input.buildIdentity),
    abiProfile,
  });
}

export function createSoftEvidence(input = {}) {
  const kind = strictNonEmpty(input.kind, 'soft-evidence-kind-required');
  if (!SOFT_SET.has(kind)) fail('soft-evidence-invalid-kind');
  const origin = strictNonEmpty(input.origin ?? 'heuristic', 'soft-evidence-origin-required');
  if (!ORIGIN_SET.has(origin)) fail('soft-evidence-invalid-origin');
  const rawWeight = input.weight ?? 0.5;
  if (typeof rawWeight !== 'number' || !Number.isFinite(rawWeight) || rawWeight < 0 || rawWeight > 1) {
    fail('soft-evidence-invalid-weight');
  }
  const weight = rawWeight;
  return deepFreeze({
    kind,
    origin,
    claim: createTypeClaim(input.claim ?? {}),
    weight,
    evidenceIds: idList(input.evidenceIds, 'soft-evidence-invalid-evidence-ids'),
  });
}

function intervalsOverlap(a, b) {
  if (a.offset == null || b.offset == null || a.sizeBytes == null || b.sizeBytes == null) return true;
  const aStart = toBigInt(a.offset, 0n);
  const bStart = toBigInt(b.offset, 0n);
  const aSize = toBigInt(a.sizeBytes, 0n);
  const bSize = toBigInt(b.sizeBytes, 0n);
  if (aStart == null || bStart == null || aSize == null || bSize == null || aSize < 0n || bSize < 0n) return true;
  if (aSize === 0n && bSize === 0n) return aStart === bStart;
  if (aSize === 0n) return aStart >= bStart && aStart < bStart + bSize;
  if (bSize === 0n) return bStart >= aStart && bStart < aStart + aSize;
  return aStart < bStart + bSize && bStart < aStart + aSize;
}

function memberTypesConflict(aType, bType) {
  if (aType == null || bType == null) return false;
  if (typeof aType !== 'object' || typeof bType !== 'object') {
    return stableStringify(aType) !== stableStringify(bType);
  }
  const aKind = aType.kind ?? null;
  const bKind = bType.kind ?? null;
  if (aKind != null && bKind != null && aKind !== bKind) return true;

  if (aKind === 'pointer' || bKind === 'pointer') {
    const aTarget = aType.targetEntityId != null ? (canonicalDependencyIdentity(aType.targetEntityId) ?? aType.targetEntityId) : null;
    const bTarget = bType.targetEntityId != null ? (canonicalDependencyIdentity(bType.targetEntityId) ?? bType.targetEntityId) : null;
    if (aTarget != null && bTarget != null && aTarget !== bTarget) return true;
    if (aType.pointeeType != null && bType.pointeeType != null && memberTypesConflict(aType.pointeeType, bType.pointeeType)) return true;
    if (aType.addressSpace != null && bType.addressSpace != null && aType.addressSpace !== bType.addressSpace) return true;
    if (aType.nullable != null && bType.nullable != null && aType.nullable !== bType.nullable) return true;
    if (aType.widthBits != null && bType.widthBits != null && numericValuesDiffer(aType.widthBits, bType.widthBits)) return true;
    if (aType.sizeBytes != null && bType.sizeBytes != null && numericValuesDiffer(aType.sizeBytes, bType.sizeBytes)) return true;
    if (aType.alignBytes != null && bType.alignBytes != null && numericValuesDiffer(aType.alignBytes, bType.alignBytes)) return true;
    return false;
  }

  if (aKind === 'array' || bKind === 'array') {
    if (aType.strideBytes != null && bType.strideBytes != null && numericValuesDiffer(aType.strideBytes, bType.strideBytes)) return true;
    if (aType.length != null && bType.length != null && numericValuesDiffer(aType.length, bType.length)) return true;
    if (aType.elementType != null && bType.elementType != null && memberTypesConflict(aType.elementType, bType.elementType)) return true;
    return false;
  }

  if (aType.name != null && bType.name != null && aType.name !== bType.name) return true;
  if (aType.widthBits != null && bType.widthBits != null && numericValuesDiffer(aType.widthBits, bType.widthBits)) return true;
  if (aType.signed != null && bType.signed != null && aType.signed !== bType.signed) return true;

  return canonicalDescriptorString('structural', aType) !== canonicalDescriptorString('structural', bType);
}

function memberFactsConflict(left, right, key = null) {
  if (stableStringify(left) === stableStringify(right)) return false;
  if (key != null && NUMERIC_DESCRIPTOR_FIELDS.has(key)) {
    const a = canonicalInteger(left);
    const b = canonicalInteger(right);
    return a == null || b == null || a !== b;
  }
  if (left == null || right == null
    || typeof left !== 'object' || typeof right !== 'object'
    || Array.isArray(left) || Array.isArray(right)) return true;

  // Missing keys are additive partial facts. A key present on both sides must
  // carry recursively compatible evidence, matching graph.js reconstruction.
  for (const [childKey, value] of Object.entries(right)) {
    if (!Object.hasOwn(left, childKey)) continue;
    if (memberFactsConflict(left[childKey], value, childKey)) return true;
  }
  return false;
}

function aggregateMembersConflict(aMembers, bMembers, { isUnion = false } = {}) {
  // Preserve exact/canonically-equivalent member sets, including legacy
  // descriptors whose nested layout is incomplete. Once the sets differ,
  // however, compatibility needs interval evidence; an unknown interval must
  // fail closed rather than mint compatibility from absence of proof.
  if (!Array.isArray(aMembers) || !Array.isArray(bMembers)) {
    return canonicalDescriptorString('structural', aMembers) !== canonicalDescriptorString('structural', bMembers);
  }
  if (aMembers.every((member) => member != null && typeof member === 'object' && !Array.isArray(member))
    && bMembers.every((member) => member != null && typeof member === 'object' && !Array.isArray(member))) {
    const aCanonicalSet = canonicalizeStructuralMembers(aMembers)
      .map((member) => canonicalDescriptorString('structural', member));
    const bCanonicalSet = canonicalizeStructuralMembers(bMembers)
      .map((member) => canonicalDescriptorString('structural', member));
    if (aCanonicalSet.length === bCanonicalSet.length
      && aCanonicalSet.every((entry, index) => entry === bCanonicalSet[index])) return false;
  }

  const prepare = (members) => {
    const prepared = [];
    const seen = new Set();
    for (const member of members) {
      if (member == null || typeof member !== 'object' || Array.isArray(member)) return null;
      const canonical = canonicalDescriptorString('structural', member);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      if ((!isUnion && member.offset == null) || member.sizeBytes == null) return null;
      const start = member.offset == null ? 0n : toBigInt(member.offset, null);
      const size = toBigInt(member.sizeBytes, null);
      const isFlexZero = size === 0n && member.memberType?.kind === 'array' && toBigInt(member.memberType?.length, null) === 0n;
      if (start == null || size == null || start < 0n || (size <= 0n && !isFlexZero)) return null;
      prepared.push({ member, canonical, start, size, end: start + size });
    }
    prepared.sort((left, right) => {
      if (left.start < right.start) return -1;
      if (left.start > right.start) return 1;
      if (left.end < right.end) return -1;
      if (left.end > right.end) return 1;
      return left.canonical < right.canonical ? -1 : left.canonical > right.canonical ? 1 : 0;
    });

    if (!isUnion) {
      // A differing aggregate claim cannot safely add facts to an already
      // internally-overlapping set without a union/overlay model. Exact-equal
      // sets returned above; otherwise keep the previous fail-closed behavior.
      for (let index = 1; index < prepared.length; index += 1) {
        if (prepared[index - 1].end > prepared[index].start || (prepared[index - 1].start === prepared[index].start && prepared[index - 1].size === 0n)) return null;
      }
    }
    return prepared;
  };

  const aPrepared = prepare(aMembers);
  const bPrepared = prepare(bMembers);
  if (aPrepared == null || bPrepared == null) return true;

  if (isUnion) {
    // Union alternatives legitimately overlap at offset 0. Only members that
    // claim the same member identity (fieldName/name) can conflict with each
    // other on offset, size, alignment, memberType, or member facts.
    const byName = new Map();
    for (const entry of [...aPrepared, ...bPrepared]) {
      const name = entry.member.fieldName ?? entry.member.name ?? null;
      if (name == null) continue;
      const seenEntries = byName.get(name);
      if (!seenEntries) {
        byName.set(name, [entry]);
        continue;
      }
      let duplicate = false;
      for (const existing of seenEntries) {
        if (existing.canonical === entry.canonical) {
          duplicate = true;
          continue;
        }
        if (existing.start !== entry.start) return true;
        if (existing.size !== entry.size) return true;
        if (existing.member.alignBytes != null && entry.member.alignBytes != null
          && numericValuesDiffer(existing.member.alignBytes, entry.member.alignBytes)) return true;
        if (memberFactsConflict(existing.member, entry.member)) return true;
        if (existing.member.memberType != null && entry.member.memberType != null
          && memberTypesConflict(existing.member.memberType, entry.member.memberType)) return true;
      }
      if (!duplicate) seenEntries.push(entry);
    }
    return false;
  }

  // Both lists are now canonical, deduplicated, and non-overlapping within
  // themselves, so a two-pointer sweep checks every cross-list overlap in
  // O(n log n + m log m) rather than bypassing graph comparison budgets with
  // an unbounded quadratic member-pair loop.
  let aIndex = 0;
  let bIndex = 0;
  while (aIndex < aPrepared.length && bIndex < bPrepared.length) {
    const aEntry = aPrepared[aIndex];
    const bEntry = bPrepared[bIndex];
    if (aEntry.end < bEntry.start || (aEntry.end === bEntry.start && aEntry.size > 0n)) {
      aIndex += 1;
      continue;
    }
    if (bEntry.end < aEntry.start || (bEntry.end === aEntry.start && bEntry.size > 0n)) {
      bIndex += 1;
      continue;
    }

    if (aEntry.canonical !== bEntry.canonical) {
      if (aEntry.start !== bEntry.start) return true;
      if (aEntry.size !== bEntry.size) return true;
      if (aEntry.member.alignBytes != null && bEntry.member.alignBytes != null
        && numericValuesDiffer(aEntry.member.alignBytes, bEntry.member.alignBytes)) return true;
      // Same-slot members are merged recursively by graph.js. Make the
      // contradiction detector reject exactly the overlapping fact keys
      // that merger cannot reconcile, while still allowing one-sided facts.
      if (memberFactsConflict(aEntry.member, bEntry.member)) return true;

      if (aEntry.member.memberType == null || bEntry.member.memberType == null) return true;
      if (memberTypesConflict(aEntry.member.memberType, bEntry.member.memberType)) return true;
    }

    if (aEntry.end <= bEntry.end) aIndex += 1;
    if (bEntry.end <= aEntry.end) bIndex += 1;
  }
  return false;
}

/**
 * Do two claims at the same layer conflict?
 *
 * Equality is not the same as representational compatibility. Two claims that
 * describe the same storage differently are compatible; two that describe it
 * *incompatibly* conflict. Anything the comparison cannot decide is reported as
 * a conflict rather than waved through, because an undetected contradiction is
 * how false certainty gets published.
 */
export function claimsConflict(left, right) {
  if (left.layer !== right.layer) return false;
  if (left.entityId !== right.entityId) return false;
  if (left.key === right.key) return false;

  const a = left.descriptor;
  const b = right.descriptor;
  if (a == null || b == null) return true;

  if (left.layer === 'machine') {
    const machineDescriptorsConflict = (x, y, depth = 0) => {
      if (depth > 8) return true;
      if (x == null || y == null || typeof x !== 'object' || typeof y !== 'object') return true;
      if (x.widthBits != null && y.widthBits != null && numericValuesDiffer(x.widthBits, y.widthBits)) return true;
      if (x.class != null && y.class != null && x.class !== y.class) return true;
      if (x.kind != null && y.kind != null && x.kind !== y.kind) return true;
      if (x.format != null && y.format != null && x.format !== y.format) return true;
      if (x.addressSpace != null && y.addressSpace != null && x.addressSpace !== y.addressSpace) return true;
      if (x.laneCount != null && y.laneCount != null && numericValuesDiffer(x.laneCount, y.laneCount)) return true;
      if (x.elementType != null && y.elementType != null && machineDescriptorsConflict(x.elementType, y.elementType, depth + 1)) return true;
      return false;
    };
    return machineDescriptorsConflict(a, b);
  }
  if (left.layer === 'abi') {
    const abiDescriptorsConflict = (x, y, depth = 0) => {
      if (depth > 8) return true;
      if (x == null || y == null || typeof x !== 'object' || typeof y !== 'object') return true;
      if (x.kind != null && y.kind != null && x.kind !== y.kind) return true;
      if (x.location != null && y.location != null) {
        if (typeof x.location === 'object' && typeof y.location === 'object') {
          if (abiDescriptorsConflict(x.location, y.location, depth + 1)) return true;
        } else if (x.location !== y.location) {
          return true;
        }
      }
      if (x.register != null && y.register != null && x.register !== y.register) return true;
      if (x.reg != null && y.reg != null && x.reg !== y.reg) return true;
      if (x.name != null && y.name != null && x.name !== y.name) return true;
      if (x.passingClass != null && y.passingClass != null && x.passingClass !== y.passingClass) return true;
      if (x.abiProfile != null && y.abiProfile != null && x.abiProfile !== y.abiProfile) return true;
      if (x.widthBits != null && y.widthBits != null && numericValuesDiffer(x.widthBits, y.widthBits)) return true;
      if (x.sizeBytes != null && y.sizeBytes != null && numericValuesDiffer(x.sizeBytes, y.sizeBytes)) return true;
      if (x.alignBytes != null && y.alignBytes != null && numericValuesDiffer(x.alignBytes, y.alignBytes)) return true;
      if (x.offset != null && y.offset != null && numericValuesDiffer(x.offset, y.offset)) return true;
      if (x.pieces != null && y.pieces != null) {
        if (!Array.isArray(x.pieces) || !Array.isArray(y.pieces) || x.pieces.length !== y.pieces.length) return true;
        for (let i = 0; i < x.pieces.length; i += 1) {
          if (abiDescriptorsConflict(x.pieces[i], y.pieces[i], depth + 1)) return true;
        }
      }
      return false;
    };
    return abiDescriptorsConflict(a, b);
  }
  if (left.layer === 'structural') {
    // Check kind mismatch
    const aKind = a.kind ?? (a.offset != null ? 'field' : null);
    const bKind = b.kind ?? (b.offset != null ? 'field' : null);
    if (aKind != null && bKind != null && aKind !== bKind && aKind !== 'field' && bKind !== 'field') {
      return true;
    }

    const SIZE_CONFLICT = Symbol('structural-size-conflict');
    const normalizedTotalSize = (descriptor) => {
      const hasSize = descriptor.sizeBytes != null;
      const hasTotal = descriptor.totalSizeBytes != null;
      if (hasSize && hasTotal && numericValuesDiffer(descriptor.sizeBytes, descriptor.totalSizeBytes)) {
        return SIZE_CONFLICT;
      }
      return hasTotal ? descriptor.totalSizeBytes : (hasSize ? descriptor.sizeBytes : null);
    };

    // Top-level array claims are complete structural candidates, not field
    // fragments. Keep their identity intact and compare the array contract
    // directly before the aggregate interval rules below.
    if (aKind === 'array' || bKind === 'array') {
      if (aKind !== bKind) return true;
      if (a.strideBytes != null && b.strideBytes != null && numericValuesDiffer(a.strideBytes, b.strideBytes)) return true;
      if (a.length != null && b.length != null && numericValuesDiffer(a.length, b.length)) return true;
      const aArraySize = normalizedTotalSize(a);
      const bArraySize = normalizedTotalSize(b);
      if (aArraySize === SIZE_CONFLICT || bArraySize === SIZE_CONFLICT) return true;
      if (aArraySize != null && bArraySize != null && numericValuesDiffer(aArraySize, bArraySize)) return true;
      const aStride = a.strideBytes != null ? toBigInt(a.strideBytes, null) : null;
      const bStride = b.strideBytes != null ? toBigInt(b.strideBytes, null) : null;
      const aLength = a.length != null ? toBigInt(a.length, null) : null;
      const bLength = b.length != null ? toBigInt(b.length, null) : null;
      const stride = aStride ?? bStride;
      const length = aLength ?? bLength;
      const arraySizeRaw = aArraySize ?? bArraySize;
      if (stride != null && length != null && arraySizeRaw != null) {
        const arraySize = toBigInt(arraySizeRaw, null);
        if (arraySize != null && stride * length !== arraySize) return true;
      }
      const aElementSize = a.elementType != null && typeof a.elementType === 'object' ? normalizedTotalSize(a.elementType) : null;
      const bElementSize = b.elementType != null && typeof b.elementType === 'object' ? normalizedTotalSize(b.elementType) : null;
      if (aElementSize === SIZE_CONFLICT || bElementSize === SIZE_CONFLICT) return true;
      if (aElementSize != null && bElementSize != null && numericValuesDiffer(aElementSize, bElementSize)) return true;
      const elementSizeRaw = aElementSize ?? bElementSize;
      if (stride != null && elementSizeRaw != null) {
        const elementSize = toBigInt(elementSizeRaw, null);
        if (elementSize != null && stride < elementSize) return true;
      }
      if (a.alignBytes != null && b.alignBytes != null && numericValuesDiffer(a.alignBytes, b.alignBytes)) return true;
      const aElemId = typeof a.elementEntityId === 'string' ? a.elementEntityId.trim() : a.elementEntityId;
      const bElemId = typeof b.elementEntityId === 'string' ? b.elementEntityId.trim() : b.elementEntityId;
      if (aElemId != null && bElemId != null && aElemId !== bElemId) return true;
      if (a.elementType != null && b.elementType != null && memberTypesConflict(a.elementType, b.elementType)) return true;
      return false;
    }

    // Top-level pointer claims are complete structural candidates, not
    // aggregate field fragments. Reject incompatible kinds (including pointer
    // vs field/members) and check pointer-specific contract fields directly.
    if (aKind === 'pointer' || bKind === 'pointer') {
      if (aKind !== bKind) return true;
      if (a.offset != null || b.offset != null || a.members != null || b.members != null) return true;
      const aPointerSize = normalizedTotalSize(a);
      const bPointerSize = normalizedTotalSize(b);
      if (aPointerSize === SIZE_CONFLICT || bPointerSize === SIZE_CONFLICT) return true;
      if (aPointerSize != null && bPointerSize != null && numericValuesDiffer(aPointerSize, bPointerSize)) return true;
      if (a.widthBits != null && b.widthBits != null && numericValuesDiffer(a.widthBits, b.widthBits)) return true;
      if (a.alignBytes != null && b.alignBytes != null && numericValuesDiffer(a.alignBytes, b.alignBytes)) return true;
      const aTarget = a.targetEntityId != null ? (canonicalDependencyIdentity(a.targetEntityId) ?? a.targetEntityId) : null;
      const bTarget = b.targetEntityId != null ? (canonicalDependencyIdentity(b.targetEntityId) ?? b.targetEntityId) : null;
      if (aTarget != null && bTarget != null && aTarget !== bTarget) return true;
      if (a.pointeeType != null && b.pointeeType != null && memberTypesConflict(a.pointeeType, b.pointeeType)) return true;
      if (a.addressSpace != null && b.addressSpace != null && a.addressSpace !== b.addressSpace) return true;
      if (a.nullable != null && b.nullable != null && a.nullable !== b.nullable) return true;
      if (a.const != null && b.const != null && a.const !== b.const) return true;
      return false;
    }

    // Check total size or alignment mismatch (normalizing both sizeBytes and totalSizeBytes)
    if (a.offset == null && b.offset == null) {
      const aTotalSize = normalizedTotalSize(a);
      const bTotalSize = normalizedTotalSize(b);
      if (aTotalSize === SIZE_CONFLICT || bTotalSize === SIZE_CONFLICT) return true;
      if (aTotalSize != null && bTotalSize != null && numericValuesDiffer(aTotalSize, bTotalSize)) return true;
      if (a.alignBytes != null && b.alignBytes != null && numericValuesDiffer(a.alignBytes, b.alignBytes)) return true;
    }

    // A member extent must fit inside a co-claimed whole-aggregate size (#5819):
    // hard aggregate size N + hard field [offset, offset+size) with
    // offset+size > N are hard facts that cannot both hold.
    // Only an explicitly typed aggregate can supply a whole-object bound.
    // Offset-less structural-field metadata is member evidence, not a bound.
    const isExplicitAggregateDescriptor = (descriptor) => (
      (descriptor.kind === 'struct' || descriptor.kind === 'union')
      && descriptor.offset == null
      && descriptor.fieldName == null
      && descriptor.memberType == null
    );
    const memberExceedsTotal = (member, total, isUnion = false) => {
      if (member == null || typeof member !== 'object') return false;
      const start = member.offset == null ? (isUnion ? 0n : null) : toBigInt(member.offset, null);
      if (start == null) return false;
      const memberSizeRaw = member.sizeBytes ?? member.totalSizeBytes;
      if (memberSizeRaw == null) return start > total;
      const size = toBigInt(memberSizeRaw, null);
      if (size == null) return false;
      return start + size > total;
    };
    const extentBeyondAggregate = (aggregate, field) => {
      if (!isExplicitAggregateDescriptor(aggregate)) return false;
      const totalRaw = normalizedTotalSize(aggregate);
      if (totalRaw === SIZE_CONFLICT) return true;
      if (totalRaw == null) return false;
      const total = toBigInt(totalRaw, null);
      if (total == null) return false;
      if (Array.isArray(field.members)) {
        const isUnion = aggregate.kind === 'union' || field.kind === 'union';
        return field.members.some((member) => memberExceedsTotal(member, total, isUnion));
      }
      return memberExceedsTotal(field, total);
    };
    if (extentBeyondAggregate(a, b) || extentBeyondAggregate(b, a)) return true;

    // Aggregate alignment bound vs member alignment
    const alignExceedsAggregate = (aggregate, field) => {
      if (!isExplicitAggregateDescriptor(aggregate) || aggregate.alignBytes == null) return false;
      const aggAlign = toBigInt(aggregate.alignBytes, null);
      if (aggAlign == null) return false;
      const checkMemberAlign = (m) => {
        if (!m || typeof m !== 'object' || m.alignBytes == null) return false;
        const mAlign = toBigInt(m.alignBytes, null);
        return mAlign != null && mAlign > aggAlign;
      };
      if (Array.isArray(field.members)) return field.members.some(checkMemberAlign);
      return checkMemberAlign(field);
    };
    if (alignExceedsAggregate(a, b) || alignExceedsAggregate(b, a)) return true;

    // Overlapping byte intervals with incompatible member types conflict;
    // disjoint intervals coexist happily in one aggregate.
    // A same-offset field is the same storage slot even when its member type
    // is compatible. Its extent and alignment are still hard layout facts;
    // compare those before the member-type early return so a width mismatch
    // cannot be laundered as a compatible type claim (#4423).
    const isUnion = aKind === 'union' || bKind === 'union';
    if (isUnion) {
      // Bare fields and untagged lists may only learn they belong to a union
      // here. Check their origin before allowing differently named alternatives.
      const displaced = member => member?.offset != null && numericValuesDiffer(member.offset, 0);
      if (displaced(a) || displaced(b)
        || (Array.isArray(a.members) && a.members.some(displaced))
        || (Array.isArray(b.members) && b.members.some(displaced))) return true;
    }
    if (isUnion && a.offset != null && b.offset != null) {
      const aName = a.fieldName ?? a.name ?? null;
      const bName = b.fieldName ?? b.name ?? null;
      if (aName != null && bName != null && aName !== bName) return false;
      if (aName == null && bName == null) return false;
    }
    const sameOffset = a.offset != null && b.offset != null
      && !numericValuesDiffer(a.offset, b.offset);
    if (sameOffset) {
      if (a.sizeBytes != null && b.sizeBytes != null
        && numericValuesDiffer(a.sizeBytes, b.sizeBytes)) return true;
      if (a.alignBytes != null && b.alignBytes != null
        && numericValuesDiffer(a.alignBytes, b.alignBytes)) return true;
      if (a.fieldName != null && b.fieldName != null
        && a.fieldName !== b.fieldName) return true;
      // A shared type alone does not reconcile conflicting names or metadata
      // on the same field. Keep one-sided facts additive, as for member lists.
      if (!isUnion && memberFactsConflict(a, b)) return true;
    }
    const overlap = intervalsOverlap(a, b);
    if (!overlap) return false;
    if (a.offset != null && b.offset != null && numericValuesDiffer(a.offset, b.offset)) return true;

    if (a.memberType != null && b.memberType != null) {
      if (memberTypesConflict(a.memberType, b.memberType)) return true;
      return false;
    }
    if (a.members != null && b.members != null) {
      return aggregateMembersConflict(a.members, b.members, { isUnion });
    }
    if (a.members != null && b.offset != null) {
      if (Array.isArray(a.members) && a.members.length === 0) return false;
      return aggregateMembersConflict(a.members, [b], { isUnion });
    }
    if (b.members != null && a.offset != null) {
      if (Array.isArray(b.members) && b.members.length === 0) return false;
      return aggregateMembersConflict([a], b.members, { isUnion });
    }
    if (a.offset != null && b.offset != null && !numericValuesDiffer(a.offset, b.offset)) {
      return canonicalDescriptorString('structural', a) !== canonicalDescriptorString('structural', b);
    }
    return false;
  }
  // Nominal types: two different names for one entity is a conflict unless one
  // is declared an alias of the other.
  if (a.name != null && b.name != null) {
    let namesCompatible = a.name === b.name;
    if (!namesCompatible) {
      if (Array.isArray(a.aliases) && a.aliases.includes(b.name)) {
        namesCompatible = true;
      } else if (Array.isArray(b.aliases) && b.aliases.includes(a.name)) {
        namesCompatible = true;
      }
    }
    if (!namesCompatible) return true;
    for (const key in a) {
      if (key === 'name' || key === 'aliases' || !Object.hasOwn(a, key)) continue;
      if (!Object.hasOwn(b, key)) continue;
      const aVal = a[key];
      const bVal = b[key];
      if (aVal === bVal) continue;
      const aType = typeof aVal;
      if (aType === typeof bVal) {
        if (aType === 'string' || aType === 'boolean') return true;
        if (aType === 'number' && Number.isFinite(aVal) && Number.isFinite(bVal)) return true;
      }
      if (stableStringify(aVal) !== stableStringify(bVal)) return true;
    }
    return false;
  }
  return true;
}

/** A recorded contradiction. It is a first-class result, not an error. */
export function createContradiction(input = {}) {
  return deepFreeze({
    layer: nonEmpty(input.layer, 'contradiction-layer-required'),
    entityId: nonEmpty(input.entityId, 'contradiction-entity-required'),
    left: input.left,
    right: input.right,
    detail: input.detail == null ? null : String(input.detail),
  });
}
