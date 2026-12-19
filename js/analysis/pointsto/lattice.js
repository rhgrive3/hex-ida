/**
 * P7-2 — points-to lattice: offset ranges and points-to sets.
 *
 * Everything expensive about A2 lives in this file's join and widening rules,
 * so they are stated explicitly rather than emerging from the solver's control
 * flow.
 *
 * Lattice, top-down:
 *   TOP    = "may point anywhere" (`top: true`) — the conservative answer.
 *   sets   = a finite union of (root, offset-range) targets.
 *   BOTTOM = the empty set — "no value reaches here yet", used only as the
 *            fixed-point seed. It is never a published answer, because an
 *            empty points-to set would falsely prove separation from everything.
 *
 * Offsets are *signed mathematical* offsets relative to a canonical root, which
 * is the same convention `canonical-address-v2-core.js` uses. They are not
 * machine addresses, so they are never reduced modulo the pointer width: a
 * wrapped interval compares as if it were small and would manufacture a false
 * `NoAlias`. Any arithmetic that could wrap is therefore widened to unbounded
 * instead (see `addRange`).
 */

import { canonicalAddress, deepFreeze, stableDigest, stableStringify } from '../../core/identity/index.js';
import { canonicalRootIdentity, isCanonicalRootDescriptorProof } from '../alias/canonical-address-v2.js';

export { canonicalRootIdentity };

export const POINTS_TO_LATTICE_VERSION = '1.0.0';

/** Default iteration/size limits. Termination never relies on these alone. */
export const POINTS_TO_DEFAULT_BUDGET = Object.freeze({
  maxTargetsPerSet: 8,
  maxIterations: 32,
  widenAfterIterations: 3,
  maxValues: 65536,
});

export const PROVENANCE_LOSS_REASONS = Object.freeze([
  'integer-to-pointer',
  'width-overflow',
  'non-linear-arithmetic',
  'unresolved-load',
  'unresolved-call',
  'widened',
  'target-cap',
  'unsupported-operation',
]);
const PROVENANCE_LOSS_REASON_SET = new Set(PROVENANCE_LOSS_REASONS);

function fail(code) { throw new TypeError(code); }

function maxTargetsPerSet(budget) {
  const value = budget?.maxTargetsPerSet ?? POINTS_TO_DEFAULT_BUDGET.maxTargetsPerSet;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail('points-to-invalid-max-targets-per-set');
  }
  return value;
}

function big(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  try { return BigInt(text); }
  catch { return null; }
}

/**
 * Canonical proof-bearing concrete address.
 *
 * Reuse the repository's canonical address grammar as the authority boundary,
 * while preserving valid decimal/hex spelling so existing target identities
 * do not change merely because this proof check was tightened.
 */
export function canonicalPointsToAddress(value) {
  try {
    canonicalAddress(value);
  } catch {
    return null;
  }
  return typeof value === 'string' ? value.trim() : String(value);
}

/**
 * A closed signed interval, or an unbounded end when a bound is `null`.
 * `exact` records that the range is a single proven value, which is what
 * `must` answers require.
 */
export function createOffsetRange(min, max) {
  const lo = big(min);
  const hi = big(max);
  if (lo != null && hi != null && lo > hi) fail('points-to-invalid-offset-range');
  return deepFreeze({ min: lo, max: hi, exact: lo != null && lo === hi });
}

export const UNBOUNDED_RANGE = createOffsetRange(null, null);

/**
 * Canonical offset-range view for a points-to target (#6068).
 *
 * A caller-supplied `{min, max, exact:true}` would otherwise smuggle an
 * internal invariant violation past `rangeRelation()`, which trusts `exact`
 * and ignores `max` — manufacturing strong NoAlias for overlapping ranges or
 * MustAlias for non-single locations. The range is rebuilt through
 * `createOffsetRange`, so `exact` is re-derived from `min === max` instead of
 * being taken on faith. End values pass through unchanged: a `null` end stays
 * unbounded toward that side, so widening results are preserved.
 */
function canonicalOffsetRange(range) {
  if (range == null) return UNBOUNDED_RANGE;
  if (range === UNBOUNDED_RANGE) return range;
  return createOffsetRange(range.min ?? null, range.max ?? null);
}

export function exactRange(value) {
  const v = big(value);
  if (v == null) return UNBOUNDED_RANGE;
  return createOffsetRange(v, v);
}

function rangeIsUnbounded(range) {
  return range.min == null || range.max == null;
}

export function joinRange(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  const min = a.min == null || b.min == null ? null : (a.min < b.min ? a.min : b.min);
  const max = a.max == null || b.max == null ? null : (a.max > b.max ? a.max : b.max);
  return createOffsetRange(min, max);
}

/**
 * Widening: any end that moved outward since the previous iteration is thrown
 * to infinity. This is what guarantees termination for loop-carried pointer
 * phis, and it always loses precision in the safe direction.
 */
export function widenRange(previous, next) {
  if (previous == null) return next;
  let min = next.min;
  let max = next.max;
  if (previous.min == null || min == null || min < previous.min) min = null;
  if (previous.max == null || max == null || max > previous.max) max = null;
  return createOffsetRange(min, max);
}

/**
 * Signed bounds representable at `widthBits`. Used to detect the case where a
 * machine-width add could have wrapped; a wrapped offset cannot be compared as
 * an interval.
 */
function signedBounds(widthBits) {
  if (typeof widthBits !== 'number' || !Number.isSafeInteger(widthBits) || widthBits <= 1 || widthBits > 512) return null;
  const half = 1n << BigInt(widthBits - 1);
  return { min: -half, max: half - 1n };
}

/**
 * Checked range addition.
 *
 * Returns `{ range, lost }`. `lost` is set when the result could have wrapped
 * at the pointer width, in which case the range is unbounded and the caller
 * must record provenance loss instead of silently keeping a small interval.
 */
export function addRange(range, delta, widthBits) {
  const d = big(delta);
  if (d == null) return { range: UNBOUNDED_RANGE, lost: 'non-linear-arithmetic' };
  const bounds = signedBounds(widthBits);
  if (!bounds) {
    return { range: UNBOUNDED_RANGE, lost: 'width-overflow' };
  }
  // PR #9993 audit reconciliation: [0,+inf) + 1 at width 8 may wrap
  // from 127 to -128. A one-sided bound must not survive that possibility.
  // Regression: tests/phase7/pointsto/lattice-laws.test.mjs.
  if ((range.max == null && d > 0n) || (range.min == null && d < 0n)) {
    return { range: UNBOUNDED_RANGE, lost: 'width-overflow' };
  }
  const min = range.min == null ? null : range.min + d;
  const max = range.max == null ? null : range.max + d;
  if ((min != null && (min < bounds.min || min > bounds.max))
      || (max != null && (max < bounds.min || max > bounds.max))) {
    return { range: UNBOUNDED_RANGE, lost: 'width-overflow' };
  }
  return { range: createOffsetRange(min, max), lost: null };
}

/** Adds two ranges (pointer + ranged index). */
export function addRanges(a, b, widthBits) {
  const bounds = signedBounds(widthBits);
  if (!bounds) return { range: UNBOUNDED_RANGE, lost: 'width-overflow' };
  // #9993: [0,+inf) + [1,1] at width 8 can wrap. Interpret an
  // unknown end as the corresponding machine-width extreme for overflow
  // detection; retain the existing conservative unbounded result.
  const min = (a.min ?? bounds.min) + (b.min ?? bounds.min);
  const max = (a.max ?? bounds.max) + (b.max ?? bounds.max);
  if (min < bounds.min || max > bounds.max) {
    return { range: UNBOUNDED_RANGE, lost: 'width-overflow' };
  }
  if (rangeIsUnbounded(a) || rangeIsUnbounded(b)) return { range: UNBOUNDED_RANGE, lost: null };
  return { range: createOffsetRange(min, max), lost: null };
}

/**
 * Interval relation between two accesses at the same root.
 *
 * `sizeA`/`sizeB` are access widths in bytes. Anything unbounded is `may`; an
 * exact match of both position and width is `must`; provable non-overlap is
 * `no`.
 */
export function rangeRelation(a, sizeA, b, sizeB) {
  const wa = big(sizeA);
  const wb = big(sizeB);
  if (wa == null || wb == null || wa <= 0n || wb <= 0n) return 'unknown';
  if (rangeIsUnbounded(a) || rangeIsUnbounded(b)) return 'may';
  if (a.min > a.max || b.min > b.max) return 'may';
  if (a.exact === true && b.exact === true && a.min === a.max && b.min === b.max) {
    if (a.min === b.min && wa === wb) return 'must';
    if (a.min + wa <= b.min || b.min + wb <= a.min) return 'no';
    return 'may';
  }
  // Non-exact ranges: separation needs the whole spans to miss each other.
  if (a.max + wa <= b.min || b.max + wb <= a.min) return 'no';
  return 'may';
}

/** Storage classes whose separation may be proven by a canonical root descriptor. */
export const PROVEN_SEPARATION_CLASSES = Object.freeze(['global-like', 'heap-like', 'tls-like']);

/**
 * Module-private brand for canonical root-descriptor separation proofs.
 *
 * The symbol carries the exact proof object returned by the canonical address
 * producer. It may survive internal object-spread reconstructions, but the
 * target's root identity and storage class must still match that proof.
 */
const ROOT_DESCRIPTOR_PROOF = Symbol('phase7.pointsto.root-descriptor-proof');

function rootKeyOf(target) {
  // Root identity is storage identity only (space/kind/identity/entity/address).
  // separationClass/separationAuthority are *proofs about* the root, not what
  // storage it designates: the same allocation observed through a producing
  // path that attached a proof and one that did not must share one rootKey, or
  // pointsToAlias() treats identical storage as distinct roots and can mint a
  // false strong NoAlias off escape evidence keyed on the forked key (#5261).
  // Consumers that need the proof read it from the target boundary
  // (provenSeparationAuthority()/target.separationClass), never from this key.
  return stableStringify({
    addressSpace: target.addressSpace,
    rootKind: target.rootKind,
    rootIdentity: target.rootIdentity ?? null,
    rootEntityId: target.rootEntityId ?? null,
    address: target.address ?? null,
  });
}

function proofRootKind(proof) {
  return proof?.kind === 'root-only' ? proof.rootKind : proof?.kind;
}

function canonicalProofMetadataIsValid(proof) {
  return isCanonicalRootDescriptorProof(proof)
    && proofRootKind(proof) === 'rooted'
    && proof.separationAuthority === 'root-descriptor'
    && PROVEN_SEPARATION_CLASSES.includes(proof.separationClass);
}

/**
 * Canonical address-space identity for a points-to target (#5717).
 *
 * `addressSpace` backs a strong `NoAlias` authority (distinct spaces cannot
 * alias), so a non-canonical notation must never become its own space:
 * surrounding whitespace on 'memory ' would manufacture a space the storage
 * never had. The value is trimmed; a whitespace-only value degrades to
 * 'unknown', which alias separation never treats as proven.
 */
function canonicalAddressSpace(value) {
  if (value == null) return 'memory';
  if (typeof value !== 'string') return 'unknown';
  const text = value.trim();
  return text ? text : 'unknown';
}

function targetMatchesCanonicalProof(input, proof, rootIdentity) {
  if (!canonicalProofMetadataIsValid(proof)) return false;
  const canonicalIdentity = rootIdentity === undefined
    ? canonicalRootIdentity(input.rootIdentity ?? null)
    : rootIdentity;
  const addressSpace = canonicalAddressSpace(input.addressSpace);
  const rootKind = typeof input.rootKind === 'string' ? input.rootKind : 'unknown';
  const rootEntityId = typeof input.rootEntityId === 'string' && input.rootEntityId.trim()
    ? input.rootEntityId.trim() : null;
  return addressSpace === canonicalAddressSpace(proof.addressSpace)
    && rootKind === proofRootKind(proof)
    && stableStringify(canonicalIdentity) === stableStringify(proof.rootIdentity ?? null)
    && rootEntityId === (proof.rootEntityId ?? null)
    && input.separationClass === proof.separationClass
    && input.separationAuthority === 'root-descriptor';
}

function inputMatchesCanonicalProof(input, proof) {
  if (!canonicalProofMetadataIsValid(proof)) return false;
  const expectedRootKind = proofRootKind(proof);
  const checks = [
    ['addressSpace', canonicalAddressSpace(proof.addressSpace)],
    ['rootKind', expectedRootKind],
    ['rootIdentity', proof.rootIdentity ?? null],
    ['rootEntityId', proof.rootEntityId ?? null],
    ['separationClass', proof.separationClass],
    ['separationAuthority', 'root-descriptor'],
  ];
  for (const [key, expected] of checks) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const actual = key === 'addressSpace'
      ? canonicalAddressSpace(input[key])
      : key === 'rootEntityId' && input[key] != null
        ? String(input[key]) : (input[key] ?? null);
    if (key === 'rootIdentity') {
      if (stableStringify(canonicalRootIdentity(actual)) !== stableStringify(expected)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function targetOwnDataValue(input, key, errorCode) {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  if (descriptor) {
    if (!Object.hasOwn(descriptor, 'value')) fail(errorCode);
    return descriptor.value;
  }

  // An inherited field is still caller-controlled authority. Inspect descriptors
  // without reading the property so accessors are never executed.
  for (let prototype = Object.getPrototypeOf(input); prototype; prototype = Object.getPrototypeOf(prototype)) {
    if (Object.getOwnPropertyDescriptor(prototype, key)) fail(errorCode);
  }
  return undefined;
}

function canonicalTargetWidthBits(widthBits) {
  if (widthBits == null) return null;
  if (typeof widthBits !== 'number' || !Number.isSafeInteger(widthBits) || widthBits <= 0) {
    fail('phase7-pointsto-target-invalid-width-bits');
  }
  return widthBits;
}

function canonicalTargetEvidenceIds(evidenceIds) {
  if (evidenceIds == null) return [];
  if (!Array.isArray(evidenceIds)) fail('phase7-pointsto-target-invalid-evidence-ids');
  const canonical = [];
  for (let index = 0; index < evidenceIds.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(evidenceIds, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')
        || typeof descriptor.value !== 'string' || descriptor.value.length === 0) {
      fail('phase7-pointsto-target-invalid-evidence-ids');
    }
    canonical.push(descriptor.value);
  }
  return [...new Set(canonical)].sort();
}

/** One (root, offset-range) member of a points-to set. */
export function createPointsToTarget(input = {}) {
  const widthBits = targetOwnDataValue(input, 'widthBits', 'phase7-pointsto-target-invalid-width-bits');
  const evidenceIds = targetOwnDataValue(input, 'evidenceIds', 'phase7-pointsto-target-invalid-evidence-ids');
  const rootIdentity = canonicalRootIdentity(input.rootIdentity ?? null);
  // A plain object can never mint authority. Internal copies are accepted only
  // when the exact canonical proof object and its root identity are preserved.
  const proof = input[ROOT_DESCRIPTOR_PROOF];
  const proven = targetMatchesCanonicalProof(input, proof, rootIdentity);
  const canonicalStorageClass = typeof input.canonicalRootStorageClass === 'string' && input.canonicalRootStorageClass.trim()
    ? input.canonicalRootStorageClass.trim()
    : (typeof input.storageClass === 'string' && input.storageClass.trim()
      ? input.storageClass.trim()
      : (typeof input.rootIdentity?.storageClass === 'string' && input.rootIdentity.storageClass.trim()
        ? input.rootIdentity.storageClass.trim()
        : (typeof input.metadata?.canonicalRootStorageClass === 'string' && input.metadata.canonicalRootStorageClass.trim()
          ? input.metadata.canonicalRootStorageClass.trim()
          : null)));
  const target = {
    addressSpace: canonicalAddressSpace(input.addressSpace),
    rootKind: typeof input.rootKind === 'string' ? input.rootKind : 'unknown',
    rootIdentity,
    // Canonical root token, not the raw spelling (#6063): 'A' and '  A  ' are
    // the same root, and storing the raw string split one root into two
    // identities — a false strong NoAlias between them.
    rootEntityId: typeof input.rootEntityId === 'string' && input.rootEntityId.trim() ? input.rootEntityId.trim() : null,
    separationClass: typeof input.separationClass === 'string' ? input.separationClass : null,
    separationAuthority: proven ? 'root-descriptor' : null,
    ...(canonicalStorageClass ? { canonicalRootStorageClass: canonicalStorageClass } : {}),
    address: canonicalPointsToAddress(input.address),
    offsetRange: canonicalOffsetRange(input.offsetRange),
    widthBits: canonicalTargetWidthBits(widthBits),
    evidenceIds: canonicalTargetEvidenceIds(evidenceIds),
  };
  if (proven) target[ROOT_DESCRIPTOR_PROOF] = proof;
  target.rootKey = rootKeyOf(target);
  return deepFreeze(target);
}

/**
 * Canonical root-descriptor proof boundary (#6066).
 *
 * `proof` must be the exact object returned by the canonical root-descriptor
 * producer. Matching `separationClass`/authority strings are insufficient.
 */
export function createRootDescriptorSeparatedTarget(input = {}, proof = null) {
  if (!canonicalProofMetadataIsValid(proof) || !inputMatchesCanonicalProof(input, proof)) {
    fail('phase7-pointsto-root-descriptor-proof-required');
  }
  const target = {
    ...input,
    addressSpace: canonicalAddressSpace(proof.addressSpace),
    rootKind: proofRootKind(proof),
    rootIdentity: proof.rootIdentity ?? null,
    rootEntityId: proof.rootEntityId ?? null,
    separationClass: proof.separationClass,
    separationAuthority: 'root-descriptor',
    [ROOT_DESCRIPTOR_PROOF]: proof,
  };
  return createPointsToTarget(target);
}

/**
 * Consumer-side authority check (#6066).
 *
 * Answers with the target's proof-brand and exact root fields, not with a
 * caller-supplied authority string.
 */
export function provenSeparationAuthority(target) {
  return targetMatchesCanonicalProof(target, target?.[ROOT_DESCRIPTOR_PROOF])
    ? 'root-descriptor'
    : null;
}
/**
 * A points-to set.
 *
 * `top` and an empty `targets` list are different things and must stay
 * different: `top` means "anywhere", empty means "nothing has flowed here yet".
 */
export function createPointsToSet(input = {}) {
  const top = input.top === true;
  // Canonical target order must be locale-independent: rootKey is a digest
  // identity, and localeCompare() ranks non-ASCII identifiers differently per
  // host locale (ICU collation), which would change both the canonical order
  // and pointsToDigest() for the identical semantic set (#5715). UTF-16
  // code-unit order is the same total order stableDigest's string encoding
  // already uses elsewhere in the identity stack.
  // Rebuild every target before sorting so caller-supplied derived rootKey
  // values cannot become same-root proof authority (#4712). This also keeps
  // set construction safe when a producer passes a plain target object rather
  // than one returned by createPointsToTarget().
  const targets = top ? [] : [...(input.targets ?? [])]
    .map((target) => createPointsToTarget(target))
    .sort((a, b) => (a.rootKey < b.rootKey ? -1 : a.rootKey > b.rootKey ? 1 : 0));
  const lossReasons = [...new Set(input.lossReasons ?? [])].sort();
  // A loss reason outside the declared vocabulary would be an unexplainable
  // imprecision: the alias layer maps these onto proof reasons, and a free-form
  // string there becomes an answer nobody can account for.
  for (const reason of lossReasons) {
    if (!PROVENANCE_LOSS_REASON_SET.has(reason)) fail(`points-to-unknown-loss-reason:${reason}`);
  }
  return deepFreeze({
    top,
    targets: deepFreeze(targets),
    lossReasons: deepFreeze(lossReasons),
  });
}

export const BOTTOM_POINTS_TO = createPointsToSet({ targets: [] });
export function topPointsTo(reason) {
  return createPointsToSet({ top: true, lossReasons: reason ? [reason] : ['unsupported-operation'] });
}

export function pointsToIsBottom(set) {
  return !set.top && set.targets.length === 0;
}

function canonicalProofForTarget(target) {
  const proof = target?.[ROOT_DESCRIPTOR_PROOF];
  return targetMatchesCanonicalProof(target, proof) ? proof : null;
}

function mergeSameRootTargets(prior, target, offsetRange = joinRange(prior.offsetRange, target.offsetRange)) {
  const priorProof = canonicalProofForTarget(prior);
  const targetProof = canonicalProofForTarget(target);
  // A genuine root-descriptor proof is evidence about the shared storage, so a
  // plain observation of that same root must not erase it. Two genuine proofs
  // are compatible only when they prove the same separation class; conflicting
  // proof classes conservatively drop authority instead of picking an operand.
  const proof = priorProof && targetProof
    ? (priorProof.separationClass === targetProof.separationClass ? priorProof : null)
    : (priorProof ?? targetProof);
  const priorStorage = prior.canonicalRootStorageClass ?? null;
  const targetStorage = target.canonicalRootStorageClass ?? null;
  const canonicalRootStorageClass = priorStorage && targetStorage
    ? (priorStorage === targetStorage ? priorStorage : null)
    : (priorStorage ?? targetStorage);
  const merged = {
    ...prior,
    separationClass: proof?.separationClass
      ?? (prior.separationClass === target.separationClass ? prior.separationClass : null),
    separationAuthority: proof ? 'root-descriptor' : null,
    offsetRange,
    widthBits: prior.widthBits === target.widthBits ? prior.widthBits : null,
    evidenceIds: [...prior.evidenceIds, ...target.evidenceIds],
  };
  if (canonicalRootStorageClass != null) merged.canonicalRootStorageClass = canonicalRootStorageClass;
  else delete merged.canonicalRootStorageClass;
  if (proof) merged[ROOT_DESCRIPTOR_PROOF] = proof;
  else delete merged[ROOT_DESCRIPTOR_PROOF];
  return createPointsToTarget(merged);
}

/**
 * Set join. Same-root targets merge their ranges; distinct roots accumulate
 * until the target cap, at which point the set collapses to TOP rather than
 * silently dropping a target (dropping one would falsely prove separation).
 */
export function joinPointsTo(a, b, budget = POINTS_TO_DEFAULT_BUDGET) {
  // Validate the public budget boundary before any algebraic fast path; invalid
  // caps must remain fail-closed even when the join result itself is obvious.
  const targetLimit = maxTargetsPerSet(budget);
  // Fixed-point transfer repeatedly joins the current canonical set with an
  // equivalent freshly-constructed set. Rebuilding every target in that case
  // is pure allocation/canonicalization work. Bottom is the exact join
  // identity, and an equal set can be reused only when doing so preserves the
  // root-descriptor proof metadata that mergeSameRootTargets() would publish.
  if (!a.top && a.targets.length === 0 && a.lossReasons.length === 0
      && b.targets.length <= targetLimit) return b;
  if (!b.top && b.targets.length === 0 && b.lossReasons.length === 0
      && a.targets.length <= targetLimit) return a;
  if (pointsToEqual(a, b)) {
    let reusable = true;
    const seenRoots = new Set();
    for (let index = 0; index < a.targets.length; index += 1) {
      const left = a.targets[index];
      const right = b.targets[index];
      if (seenRoots.has(left.rootKey)) { reusable = false; break; }
      seenRoots.add(left.rootKey);
      const leftProof = canonicalProofForTarget(left);
      const rightProof = canonicalProofForTarget(right);
      const leftStorage = left.canonicalRootStorageClass ?? null;
      const rightStorage = right.canonicalRootStorageClass ?? null;
      if ((leftProof == null) !== (rightProof == null)
        || (leftProof != null && leftProof.separationClass !== rightProof.separationClass)
        || (leftProof == null && (left.separationClass !== right.separationClass
          || left.separationAuthority !== right.separationAuthority))
        || leftStorage !== rightStorage) {
        reusable = false;
        break;
      }
    }
    if (reusable && a.targets.length <= targetLimit) return a;
  }

  if (a.top || b.top) {
    return createPointsToSet({ top: true, lossReasons: [...a.lossReasons, ...b.lossReasons] });
  }
  const byRoot = new Map();
  for (const target of [...a.targets, ...b.targets]) {
    const prior = byRoot.get(target.rootKey);
    if (!prior) { byRoot.set(target.rootKey, target); continue; }
    byRoot.set(target.rootKey, mergeSameRootTargets(prior, target));
  }
  if (byRoot.size > targetLimit) {
    return createPointsToSet({ top: true, lossReasons: [...a.lossReasons, ...b.lossReasons, 'target-cap'] });
  }
  return createPointsToSet({
    targets: [...byRoot.values()],
    lossReasons: [...a.lossReasons, ...b.lossReasons],
  });
}

/** Widening applied at loop headers once the iteration threshold is passed. */
export function widenPointsTo(previous, next, budget = POINTS_TO_DEFAULT_BUDGET) {
  const targetLimit = maxTargetsPerSet(budget);
  if (previous == null) return next;
  if (previous.top || next.top) {
    return createPointsToSet({ top: true, lossReasons: [...previous.lossReasons, ...next.lossReasons] });
  }
  const priorByRoot = new Map(previous.targets.map((target) => [target.rootKey, target]));
  // A root that only `previous` holds must survive widening: widening may lose
  // precision but never drops a known reachable root — dropping it broke the
  // upper-bound law (previous ⊑ widened) and let the fixed point "converge"
  // below its own past state (#5358).
  const nextRootKeys = new Set(next.targets.map((candidate) => candidate.rootKey));
  const rootsOnlyInPrevious = previous.targets.filter((target) => !nextRootKeys.has(target.rootKey));
  let anyWidened = false;
  const targets = next.targets.map((target) => {
    const prior = priorByRoot.get(target.rootKey);
    if (!prior) return target;
    const widenedRange = widenRange(prior.offsetRange, target.offsetRange);
    // Compare by value, not by object identity: widenRange always allocates,
    // so an identity check would report every stable range as widened and the
    // fixed point would never look converged.
    if (widenedRange.min !== target.offsetRange.min || widenedRange.max !== target.offsetRange.max) {
      anyWidened = true;
    }
    return mergeSameRootTargets(prior, target, widenedRange);
  });
  if (rootsOnlyInPrevious.length) anyWidened = true;
  const merged = [...targets, ...rootsOnlyInPrevious];
  if (merged.length > targetLimit) {
    return createPointsToSet({ top: true, lossReasons: [...previous.lossReasons, ...next.lossReasons, 'target-cap'] });
  }
  return createPointsToSet({
    targets: merged,
    lossReasons: [...previous.lossReasons, ...next.lossReasons, ...(anyWidened ? ['widened'] : [])],
  });
}

/** Structural equality, used as the fixed-point stop condition. */
export function pointsToEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null || a.top !== b.top) return false;
  if (a.lossReasons.length !== b.lossReasons.length || a.targets.length !== b.targets.length) return false;
  for (let index = 0; index < a.lossReasons.length; index += 1) {
    if (a.lossReasons[index] !== b.lossReasons[index]) return false;
  }
  // createPointsToSet() canonicalizes both lists, so this compares exactly the
  // fields pointsToDigest() has historically used as fixed-point identity,
  // without serializing and hashing every set on every iteration.
  for (let index = 0; index < a.targets.length; index += 1) {
    const left = a.targets[index];
    const right = b.targets[index];
    if (left.rootKey !== right.rootKey
      || left.offsetRange.min !== right.offsetRange.min
      || left.offsetRange.max !== right.offsetRange.max
      || left.widthBits !== right.widthBits
      || left.evidenceIds.length !== right.evidenceIds.length) return false;
    for (let evidenceIndex = 0; evidenceIndex < left.evidenceIds.length; evidenceIndex += 1) {
      if (left.evidenceIds[evidenceIndex] !== right.evidenceIds[evidenceIndex]) return false;
    }
  }
  return true;
}

export function pointsToDigest(set) {
  return stableDigest({
    top: set.top,
    lossReasons: set.lossReasons,
    targets: set.targets.map((target) => ({
      rootKey: target.rootKey,
      min: target.offsetRange.min == null ? null : target.offsetRange.min.toString(),
      max: target.offsetRange.max == null ? null : target.offsetRange.max.toString(),
      widthBits: target.widthBits,
      // Join unions provenance ids; the fixed-point equality must observe
      // that growth or a join that only adds provenance looks equal to its
      // input and the merged provenance never reaches the solved state
      // (#5629). Target construction keeps this list deduped and sorted, so
      // the digest stays canonical for identical semantic sets.
      evidenceIds: target.evidenceIds,
    })),
  });
}

/**
 * Monotonicity check used by the property tests: a join must never be lower in
 * the lattice than either input.
 */
function targetsSortedByRootKey(targets) {
  for (let i = 1; i < targets.length; i += 1) {
    if (targets[i - 1].rootKey >= targets[i].rootKey) return false;
  }
  return true;
}

function pointsToLessOrEqualLinear(aTargets, bTargets, startIndex) {
  for (let ai = startIndex; ai < aTargets.length; ai += 1) {
    const target = aTargets[ai];
    const other = bTargets.find((candidate) => candidate.rootKey === target.rootKey);
    if (!other) return false;
    const inner = target.offsetRange;
    const outer = other.offsetRange;
    if (outer.min != null && (inner.min == null || inner.min < outer.min)) return false;
    if (outer.max != null && (inner.max == null || inner.max > outer.max)) return false;
  }
  return true;
}

export function pointsToLessOrEqual(a, b) {
  if (b.top) return true;
  if (a.top) return false;
  const aTargets = a.targets;
  const bTargets = b.targets;
  let bi = 0;
  let prevAKey = null;
  let prevBKey = null;
  for (let ai = 0; ai < aTargets.length; ai += 1) {
    const target = aTargets[ai];
    const aKey = target.rootKey;
    if (prevAKey !== null && prevAKey >= aKey) {
      return pointsToLessOrEqualLinear(aTargets, bTargets, ai);
    }
    prevAKey = aKey;
    while (bi < bTargets.length) {
      const bKey = bTargets[bi].rootKey;
      if (prevBKey !== null && prevBKey >= bKey) {
        return pointsToLessOrEqualLinear(aTargets, bTargets, ai);
      }
      if (bKey < aKey) {
        prevBKey = bKey;
        bi += 1;
        continue;
      }
      break;
    }
    if (bi >= bTargets.length || bTargets[bi].rootKey !== aKey) {
      if (!targetsSortedByRootKey(bTargets)) {
        return pointsToLessOrEqualLinear(aTargets, bTargets, ai);
      }
      return false;
    }
    const other = bTargets[bi];
    const inner = target.offsetRange;
    const outer = other.offsetRange;
    if (outer.min != null && (inner.min == null || inner.min < outer.min)) return false;
    if (outer.max != null && (inner.max == null || inner.max > outer.max)) return false;
  }
  return true;
}
