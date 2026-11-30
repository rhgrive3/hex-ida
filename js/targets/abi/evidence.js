import { findABIPlugin, abiPluginRegistryDigest } from './registry.js';
import { normalizeX86RegisterName, x86RegisterDescriptor } from '../architecture/x86_64/registers.js';

/*
 * Shared ABI evidence contract.
 *
 * ABI placement is a canonical fact produced by a registered profile.  These
 * helpers only validate the evidence envelope at publication boundaries; they
 * do not classify parameters or invent physical locations.
 */

export const ABI_NON_EXACT_STATES = Object.freeze([
  'stale', 'malformed', 'conflict', 'cancelled', 'canceled', 'cancellation',
  'cancel', 'deadline', 'deadline-exceeded', 'deadline-expired', 'timeout',
  'timed-out', 'truncated', 'budget', 'budget-exhausted', 'budget-limited',
  'resource-exhausted', 'resource-budget-exhausted', 'resource-budget-limited',
  'unsupported', 'unsupported-profile', 'profile-mismatch', 'identity-mismatch',
  'invalid', 'failed', 'error', 'indirect-call', 'ambiguous',
  'unknown', 'incomplete', 'incomplete-run', 'partial', 'provisional',
  'unverified', 'not-proven', 'not-complete',
]);

const NON_EXACT = new Set(ABI_NON_EXACT_STATES);

export function abiInvalidState(value) {
  const state = String(value ?? '').trim().toLowerCase().replace(/[_\s]+/g, '-');
  return NON_EXACT.has(state) ? state : null;
}

export function abiResultInvalidState(value) {
  if (!value || typeof value !== 'object') return null;
  // Producers use both a normalized status string and boolean terminal flags.
  // Treat either form as the same fail-closed observation; otherwise an
  // adapter could attach `partial: true` (or a cancellation/budget flag) to a
  // result that still contains exact-looking placements and have a consumer
  // accept those placements.
  if (value.unsupported === true) return 'unsupported';
  if (value.malformed === true || value.malformedEvidence === true) return 'malformed';
  if (value.cancelled === true || value.canceled === true || value.cancellation === true) return 'cancelled';
  if (value.deadlineExceeded === true || value.deadlineExpired === true) return 'deadline-exceeded';
  if (value.truncated === true || value.truncatedRun === true) return 'truncated';
  if (value.budgetExhausted === true || value.resourceBudgetExhausted === true) return 'budget-exhausted';
  if (value.budgetLimited === true || value.resourceBudgetLimited === true) return 'budget-limited';
  const states = [
    value.status, value.analysisStatus, value.state, value.completeness, value.evidenceStatus,
    value.identity?.status, value.identity?.state, value.identity?.completeness,
    value.identity?.invalidation?.status, value.identity?.invalidation?.state,
    value.identity?.invalidation?.completeness,
    value.provenance?.status, value.provenance?.state, value.provenance?.completeness,
    value.provenance?.invalidation?.status, value.provenance?.invalidation?.state,
    value.provenance?.invalidation?.completeness,
    value.invalidation?.status, value.invalidation?.state, value.invalidation?.completeness,
    value.abiInvalidation?.status, value.abiInvalidation?.state, value.abiInvalidation?.completeness,
  ].map(abiInvalidState).filter(Boolean);
  // A hard terminal status must not be hidden by a simultaneous `partial:true`
  // convenience flag.  Only an explicitly partial envelope may use the
  // conservative unknown-prototype path in consumers.
  const hardState = states.find((state) => state !== 'partial');
  return hardState || (value.partial === true ? 'partial' : states[0] || null);
}

function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sameScalar(left, right) {
  if (left == null || right == null) return left == null && right == null;
  if (typeof left !== typeof right) return false;
  return (typeof left === 'string' || typeof left === 'number') && left === right;
}

function sameProfile(left, right) {
  if (!record(left) || !record(right)) return false;
  const fields = [
    'id', 'profileIdentity', 'semanticIdentity', 'abiSemanticIdentity', 'abiId',
    'architectureId', 'architecture', 'platform', 'platformId',
  ];
  return fields.every((field) => sameScalar(left[field], right[field]));
}

/*
 * Validate the identity/provenance/invalidation envelope emitted by
 * semanticAbiAdapter.classifyCall().  An adapter that supplies placements but
 * omits this envelope is not a compatibility adapter; accepting it would let
 * arbitrary decompiler-local ABI guesses become canonical facts.
 */
export function canonicalAbiEvidence(raw) {
  if (!record(raw)) return false;
  const required = ['abiId', 'abiSemanticVersion', 'abiSemanticIdentity'];
  if (required.some((field) => typeof raw[field] !== 'string' || !raw[field].trim())) return false;
  if (!record(raw.abiIdentity) || !record(raw.provenance) || !record(raw.invalidation)) return false;
  if (raw.provenance.source !== 'canonical-abi-registry') return false;
  if (typeof raw.registryDigest !== 'string' || !raw.registryDigest.trim()
    || !sameScalar(raw.abiIdentity.registryDigest, raw.registryDigest)
    || !sameScalar(raw.provenance.registryDigest, raw.registryDigest)
    || !sameScalar(raw.invalidation.registryDigest, raw.registryDigest)) return false;

  const identity = raw.abiIdentity;
  const profile = identity.architectureProfile;
  if (!record(profile) || !sameProfile(profile, raw.invalidation.architectureProfile)
    || !sameProfile(profile, raw.provenance.architectureProfile)) return false;
  const profileRequired = [
    'id', 'profileIdentity', 'semanticIdentity', 'abiSemanticIdentity', 'abiId',
    'architectureId', 'architecture',
  ];
  if (profileRequired.some((field) => typeof profile[field] !== 'string' || !profile[field].trim())) return false;
  if (!sameScalar(profile.architecture, profile.architectureId)
    || !sameScalar(profile.platform, profile.platformId)) return false;
  // Darwin arm64 is a platform/profile ABI, not an architecture synonym.
  // A copied identity with only `arm64` must never authorize Apple aggregate
  // placement or hidden sret publication.
  if ((raw.abiId === 'darwin-arm64' || raw.abiId === 'darwin-swift-arm64')
    && (typeof identity.platform !== 'string' || !identity.platform.trim()
      || typeof profile.platform !== 'string' || !profile.platform.trim()
      || !sameScalar(identity.platform, profile.platform)
      || !sameScalar(identity.platform, profile.platformId))) return false;
  const profileMirrors = [
    ['id', raw.abiSemanticIdentity],
    ['profileIdentity', raw.abiSemanticIdentity],
    ['semanticIdentity', raw.abiSemanticIdentity],
    ['abiSemanticIdentity', raw.abiSemanticIdentity],
    ['abiId', raw.abiId],
  ];
  if (profileMirrors.some(([field, expected]) => !sameScalar(profile[field], expected))) return false;
  const identityRequired = [
    'id', 'semanticVersion', 'semanticIdentity', 'architectureId',
    'targetArchitecture', 'profileIdentity', 'abiId', 'registryDigest',
  ];
  if (identityRequired.some((field) => typeof identity[field] !== 'string' || !identity[field].trim())) return false;

  // The target profile and the implementing ABI can have different architecture
  // identities (Darwin arm64e uses the arm64 ABI). Only the canonical registry
  // may authorize that mapping; preserve both identities and every mirror.
  if (!sameScalar(identity.architectureId, profile.architectureId)) {
    const registered = findABIPlugin({ id:raw.abiId, architecture:profile.architecture, platform:profile.platform });
    if (!registered?.supported || registered.id !== raw.abiId
      || registered.architectureId !== identity.architectureId
      || registered.semanticVersion !== raw.abiSemanticVersion
      || registered.semanticIdentity !== raw.abiSemanticIdentity
      || abiPluginRegistryDigest(registered) !== raw.registryDigest) return false;
  }

  const identityFields = [
    ['id', raw.abiId],
    ['semanticVersion', raw.abiSemanticVersion],
    ['semanticIdentity', raw.abiSemanticIdentity],
    ['profileIdentity', profile.profileIdentity],
    ['abiId', raw.abiId],
    ['targetArchitecture', profile.architecture],
  ];
  if (identityFields.some(([field, expected]) => !sameScalar(identity[field], expected))) return false;

  const provenanceFields = [
    ['abiId', raw.abiId],
    ['semanticVersion', raw.abiSemanticVersion],
    ['semanticIdentity', raw.abiSemanticIdentity],
    ['registryDigest', raw.registryDigest],
    ['profileIdentity', profile.profileIdentity],
    ['architectureId', identity.architectureId],
    ['targetArchitecture', identity.targetArchitecture],
    ['platformId', identity.platform],
    ['architectureProfile', profile],
  ];
  if (provenanceFields.some(([field, expected]) => {
    if (field === 'architectureProfile') return !sameProfile(raw.provenance[field], expected);
    return !sameScalar(raw.provenance[field], expected);
  })) return false;

  const invalidationFields = [
    ['abiId', raw.abiId],
    ['abiSemanticVersion', raw.abiSemanticVersion],
    ['abiSemanticIdentity', raw.abiSemanticIdentity],
    ['registryDigest', raw.registryDigest],
    ['profileIdentity', profile.profileIdentity],
    ['architectureId', identity.architectureId],
    ['targetArchitecture', identity.targetArchitecture],
    ['platformId', identity.platform],
    ['architectureProfile', profile],
  ];
  if (invalidationFields.some(([field, expected]) => {
    if (field === 'architectureProfile') return !sameProfile(raw.invalidation[field], expected);
    return !sameScalar(raw.invalidation[field], expected);
  })) return false;

  // The nested invalidation record is checked before any consumer is allowed
  // to inspect return locations.  Matching only the top-level ABI id is not
  // sufficient because snapshot, analyzer, and profile changes invalidate the
  // placement fact too.
  for (const field of [
    'schemaVersion', 'snapshotId', 'analyzerId', 'analyzerVersion',
    'binaryId', 'sliceId', 'functionId',
  ]) {
    if (!sameScalar(identity[field], raw.invalidation[field])) return false;
    if (!sameScalar(identity[field], raw.provenance[field])) return false;
  }
  return true;
}

/*
 * Hidden sret is a separate proof boundary from the enclosing return result.
 * A register name copied onto an otherwise valid result is not enough: the
 * pointer's input, location, profile, provenance, and invalidation records
 * must all describe the same canonical ABI fact.  Keep this check shared by
 * the adapter, prototype recovery, and v2 compatibility projection.
 */
export function canonicalAbiHiddenResult(raw, hidden) {
  if (!canonicalAbiEvidence(raw) || abiResultInvalidState(raw) || !record(hidden)) return false;
  if (abiResultInvalidState(hidden)) return false;
  const input = hidden.input;
  const identity = raw.abiIdentity;
  const profile = identity.architectureProfile;
  if (typeof input !== 'string' || !input.trim()
    || hidden.canonicalInput !== input
    || hidden.location !== 'register'
    || positiveInteger(hidden.pointerBits) == null
    || (raw.pointerBits != null && (positiveInteger(raw.pointerBits) == null
      || !sameScalar(hidden.pointerBits, raw.pointerBits)))
    || !sameScalar(hidden.profileIdentity, profile.profileIdentity)
    || !sameScalar(hidden.abiId, raw.abiId)
    || !sameScalar(hidden.abiSemanticIdentity, raw.abiSemanticIdentity)
    || !sameScalar(hidden.registryDigest, raw.registryDigest)) return false;

  if (!record(hidden.abiIdentity) || !record(hidden.provenance) || !record(hidden.invalidation)) return false;
  const identityFields = [
    ['id', identity.id],
    ['semanticVersion', identity.semanticVersion],
    ['semanticIdentity', identity.semanticIdentity],
    ['architectureId', identity.architectureId],
    ['targetArchitecture', identity.targetArchitecture],
    ['platform', identity.platform],
    ['profileIdentity', identity.profileIdentity],
    ['abiId', identity.abiId],
    ['registryDigest', identity.registryDigest],
    ['schemaVersion', identity.schemaVersion],
    ['snapshotId', identity.snapshotId],
    ['analyzerId', identity.analyzerId],
    ['analyzerVersion', identity.analyzerVersion],
    ['binaryId', identity.binaryId],
    ['sliceId', identity.sliceId],
    ['functionId', identity.functionId],
    ['architectureProfile', profile],
  ];
  if (identityFields.some(([field, expected]) => field === 'architectureProfile'
    ? !sameProfile(hidden.abiIdentity[field], expected)
    : !sameScalar(hidden.abiIdentity[field], expected))) return false;
  if (hidden.provenance.source !== 'canonical-abi-registry') return false;
  const provenanceFields = [
    ['abiId', raw.provenance.abiId],
    ['semanticVersion', raw.provenance.semanticVersion],
    ['semanticIdentity', raw.provenance.semanticIdentity],
    ['registryDigest', raw.provenance.registryDigest],
    ['architectureId', raw.provenance.architectureId],
    ['profileIdentity', raw.provenance.profileIdentity],
    ['targetArchitecture', raw.provenance.targetArchitecture],
    ['platformId', raw.provenance.platformId],
    ['schemaVersion', raw.provenance.schemaVersion],
    ['snapshotId', raw.provenance.snapshotId],
    ['analyzerId', raw.provenance.analyzerId],
    ['analyzerVersion', raw.provenance.analyzerVersion],
    ['binaryId', raw.provenance.binaryId],
    ['sliceId', raw.provenance.sliceId],
    ['functionId', raw.provenance.functionId],
    ['architectureProfile', profile],
  ];
  if (provenanceFields.some(([field, expected]) => field === 'architectureProfile'
    ? !sameProfile(hidden.provenance[field], expected)
    : !sameScalar(hidden.provenance[field], expected))) return false;
  const invalidationFields = [
    ['abiId', raw.invalidation.abiId],
    ['abiSemanticVersion', raw.invalidation.abiSemanticVersion],
    ['abiSemanticIdentity', raw.invalidation.abiSemanticIdentity],
    ['registryDigest', raw.invalidation.registryDigest],
    ['architectureId', raw.invalidation.architectureId],
    ['targetArchitecture', raw.invalidation.targetArchitecture],
    ['platformId', raw.invalidation.platformId],
    ['profileIdentity', raw.invalidation.profileIdentity],
    ['schemaVersion', raw.invalidation.schemaVersion],
    ['snapshotId', raw.invalidation.snapshotId],
    ['analyzerId', raw.invalidation.analyzerId],
    ['analyzerVersion', raw.invalidation.analyzerVersion],
    ['binaryId', raw.invalidation.binaryId],
    ['sliceId', raw.invalidation.sliceId],
    ['functionId', raw.invalidation.functionId],
    ['architectureProfile', profile],
  ];
  return !invalidationFields.some(([field, expected]) => field === 'architectureProfile'
    ? !sameProfile(hidden.invalidation[field], expected)
    : !sameScalar(hidden.invalidation[field], expected));
}

function positiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function offsetValue(value) {
  return nonNegativeInteger(value);
}

function safeEnd(offset, bytes) {
  const end = offset + bytes;
  return Number.isSafeInteger(end) && end > offset ? end : null;
}

/*
 * Normalize a canonical aggregate's physical pieces without filling a hole.
 * Every physical span and position must be emitted by the canonical producer;
 * this helper only validates and copies it.  The caller may then attach its
 * own register aliases.
 */
export function normalizeAbiPieces(container, rawPieces, { defaultAbiClass = null } = {}) {
  if (!record(container) || !Array.isArray(rawPieces) || rawPieces.length === 0) return null;
  // Both logical width and physical span are canonical facts.  Inferring one
  // from the other would erase ABI padding and permit a truncated aggregate
  // to be laundered as complete.
  if (!Object.hasOwn(container, 'bits') || !Object.hasOwn(container, 'bytes')) return null;
  const totalBits = positiveInteger(container.bits);
  const totalBytes = positiveInteger(container.bytes);
  if (totalBits == null || totalBytes == null) return null;
  const minimumBytes = Math.ceil(totalBits / 8);
  const pieces = [];
  const pieceIndexes = new Set();
  const orders = new Set();
  const ranges = [];
  if (Object.hasOwn(container, 'regs') && !Array.isArray(container.regs)) return null;
  if (Array.isArray(container.regs)
    && container.regs.some((reg) => typeof reg !== 'string' || !reg.trim())) return null;
  if (Object.hasOwn(container, 'reg')
    && (typeof container.reg !== 'string' || !container.reg.trim())) return null;
  const declaredRegisters = Array.isArray(container.regs)
    ? container.regs.map(String)
    : typeof container.reg === 'string' && container.reg.trim() ? [String(container.reg)] : [];
  const declaredRegisterSet = new Set(declaredRegisters);
  if (declaredRegisters.length !== declaredRegisterSet.size) return null;
  const expectedClasses = Array.isArray(container.eightbyteClasses)
    ? container.eightbyteClasses
    : Array.isArray(container.pieceClasses) ? container.pieceClasses
      : Array.isArray(container.registerClasses) ? container.registerClasses : null;
  const pieceRegisters = new Set();
  const physicalStackRanges = [];
  let cursor = 0;
  let coveredBits = 0;
  let previousRegisterLane = null;

  for (let index = 0; index < rawPieces.length; index++) {
    const piece = rawPieces[index];
    if (!record(piece)) return null;
    const rawReg = piece.reg ?? piece.register ?? null;
    const rawStackOffset = piece.stackOffset ?? piece.offset ?? null;
    const hasRegister = typeof rawReg === 'string' && rawReg.trim().length > 0;
    const hasStack = rawStackOffset != null;
    if (hasRegister === hasStack) return null;
    if (hasRegister && declaredRegisterSet.size > 0 && !declaredRegisterSet.has(String(rawReg))) return null;
    const stackOffset = hasStack ? offsetValue(rawStackOffset) : null;
    if (hasStack && stackOffset == null) return null;

    // Canonical pieces must carry both logical width and physical byte span.
    // Deriving either one here would let a malformed adapter launder a missing
    // lane into an exact aggregate.
    if (!Object.hasOwn(piece, 'bits') || !Object.hasOwn(piece, 'bytes')) return null;
    const normalizedBits = positiveInteger(piece.bits);
    const bytes = positiveInteger(piece.bytes);
    if (normalizedBits == null || bytes == null || Math.ceil(normalizedBits / 8) > bytes) return null;
    if (!Object.hasOwn(piece, 'abiClass')) return null;
    const abiClass = piece.abiClass;
    if (typeof abiClass !== 'string' || !abiClass.trim()) return null;
    const normalizedAbiClass = abiClass.trim().toUpperCase();
    if (hasRegister) {
      const register = String(rawReg);
      if (normalizedAbiClass === 'SSEUP') {
        if (!previousRegisterLane
          || previousRegisterLane.register !== register
          || !['SSE','SSEUP'].includes(previousRegisterLane.abiClass)) return null;
      } else if (pieceRegisters.has(register)) return null;
      pieceRegisters.add(register);
      previousRegisterLane = { register, abiClass:normalizedAbiClass };
    } else {
      previousRegisterLane = null;
    }

    if (hasStack) {
      // A stack destination is a physical byte range, not just a scalar
      // offset copied through to a consumer. Validate its alignment and keep
      // the ranges separate from logical byteOffset coverage so duplicate or
      // overlapping destinations cannot masquerade as a complete aggregate.
      const rawAlignment = piece.stackAlignment ?? container.stackAlignment;
      const alignment = rawAlignment == null
        ? (bytes >= 8 ? 8 : bytes >= 4 ? 4 : bytes >= 2 ? 2 : 1)
        : positiveInteger(rawAlignment);
      if (alignment == null || stackOffset % alignment !== 0) return null;
      const physicalEnd = safeEnd(stackOffset, bytes);
      if (physicalEnd == null) return null;
      if (physicalStackRanges.some(({ start, end }) => stackOffset < end && start < physicalEnd)) return null;
      physicalStackRanges.push({ start:stackOffset, end:physicalEnd, order:piece.order, pieceIndex:piece.pieceIndex });
    }

    // Aggregate positions are evidence, not presentation defaults.  A
    // compatibility adapter that omits any one of them cannot establish which
    // physical lane owns which bytes, even if the array happens to be ordered.
    if (!Object.hasOwn(piece, 'pieceIndex') || !Object.hasOwn(piece, 'order')
      || !Object.hasOwn(piece, 'byteOffset')) return null;
    const pieceIndex = nonNegativeInteger(piece.pieceIndex);
    const order = nonNegativeInteger(piece.order);
    if (pieceIndex == null || order == null || pieceIndexes.has(pieceIndex) || orders.has(order)) return null;
    if (Object.hasOwn(piece, 'pieceIndex') && Object.hasOwn(piece, 'index')
      && nonNegativeInteger(piece.index) !== pieceIndex) return null;
    pieceIndexes.add(pieceIndex);
    orders.add(order);

    if (expectedClasses && !(expectedClasses.length === 1
      && String(expectedClasses[0]).toLowerCase() === 'memory')
      && (expectedClasses[pieceIndex] == null
        || String(expectedClasses[pieceIndex]).toLowerCase() !== String(abiClass).toLowerCase())) return null;
    const expectedPosition = Array.isArray(container.piecePositions)
      ? container.piecePositions[pieceIndex]
      : Array.isArray(container.registerPositions) ? container.registerPositions[pieceIndex] : null;
    if (expectedPosition != null && String(expectedPosition) !== String(rawReg ?? rawStackOffset)) return null;

    const byteOffset = nonNegativeInteger(piece.byteOffset);
    if (byteOffset == null) return null;
    const end = safeEnd(byteOffset, bytes);
    if (end == null || (totalBytes != null && end > totalBytes)) return null;
    if (ranges.some(([start, finish]) => byteOffset < finish && start < end)) return null;
    ranges.push([byteOffset, end]);
    cursor = Math.max(cursor, end);
    coveredBits += normalizedBits;
    pieces.push({
      ...piece,
      ...(hasRegister ? { reg:String(rawReg), stackOffset:undefined } : {
        reg:null,
        // Canonical stack coordinates stay finite safe integers. Do not round
        // strings or BigInts through Number: doing so can turn two distinct
        // physical intervals into one cache/publication key.
        stackOffset,
      }),
      abiClass,
      pieceIndex,
      order,
      bits:normalizedBits,
      bytes,
      byteOffset,
    });
  }

  const expectedIndexes = Array.from({ length:pieces.length }, (_value, index) => index);
  if (pieces.some((piece) => !expectedIndexes.includes(piece.pieceIndex))) return null;
  const orderedPieces = pieces.slice().sort((left, right) => left.order - right.order);
  if (orderedPieces.some((piece, index) => piece.order !== index || piece.pieceIndex !== index)) return null;
  if (orderedPieces.some((piece, index) => index > 0
    && piece.byteOffset < orderedPieces[index - 1].byteOffset)) return null;
  const orderedPhysicalStackRanges = physicalStackRanges.slice().sort((left, right) => left.order - right.order);
  if (orderedPhysicalStackRanges.some((range, index) => index > 0
    && range.start < orderedPhysicalStackRanges[index - 1].start)) return null;
  if (expectedClasses && expectedClasses.length !== pieces.length
    && !(expectedClasses.length === 1 && String(expectedClasses[0]).toLowerCase() === 'memory')) return null;
  const expectedPositions = Array.isArray(container.piecePositions)
    ? container.piecePositions
    : Array.isArray(container.registerPositions) ? container.registerPositions : null;
  if (expectedPositions && expectedPositions.length !== pieces.length) return null;
  if (declaredRegisterSet.size > 0 && pieceRegisters.size !== declaredRegisterSet.size) return null;
  // A physical aggregate layout is ordered byte coverage, not merely a list
  // of distinct destinations.  Reject holes even when the summed widths look
  // large enough; otherwise a consumer could mistake an absent lane for
  // padding or silently fabricate its value.
  const orderedRanges = ranges.slice().sort(([left], [right]) => left - right);
  let coveredEnd = 0;
  for (const [start, end] of orderedRanges) {
    if (start !== coveredEnd) return null;
    coveredEnd = end;
  }
  if (coveredEnd !== cursor || (totalBytes != null && coveredEnd !== totalBytes)) return null;
  if (totalBits != null && coveredBits !== totalBits) return null;
  if (minimumBytes != null && coveredEnd < minimumBytes) return null;
  return pieces;
}

function physicalInterval(offset, bytes) {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
    || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0) return null;
  const end = safeEnd(offset, bytes);
  return end == null ? null : { start:offset, end };
}

function stackAlignmentValid(offset, entry, piece = null) {
  const bytes = piece?.bytes ?? entry?.bytes ?? entry?.stackBytes ?? null;
  const rawAlignment = piece?.stackAlignment ?? piece?.alignment
    ?? entry?.stackAlignment ?? entry?.alignmentBytes ?? entry?.alignment;
  const naturalAlignment = typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0
    ? bytes >= 8 ? 8 : bytes >= 4 ? 4 : bytes >= 2 ? 2 : 1
    : null;
  if (rawAlignment == null) return naturalAlignment == null || offset % naturalAlignment === 0;
  return typeof rawAlignment === 'number' && Number.isSafeInteger(rawAlignment)
    && rawAlignment > 0 && offset % rawAlignment === 0;
}

function entryStackIntervals(entry) {
  if (!record(entry)) return null;
  // Possible/unknown frontier entries intentionally carry no physical span;
  // they are conservative candidates, not contradictory stack evidence.
  if (entry.possible === true || entry.mustUse === false || entry.partial === true) return [];
  const pieces = Array.isArray(entry.pieces)
    ? entry.pieces
    : Array.isArray(entry.parts) ? entry.parts : null;
  if (pieces) {
    const intervals = [];
    for (const piece of pieces) {
      if (!record(piece)) return null;
      const offset = piece.stackOffset ?? piece.offset ?? null;
      if (offset == null) continue;
      const span = physicalInterval(offset, piece.bytes);
      if (!span) return null;
      if (!stackAlignmentValid(offset, entry, piece)) return null;
      intervals.push({ ...span, pieceIndex:piece.pieceIndex ?? piece.index ?? null });
    }
    const location = String(entry.location || '').toLowerCase();
    if (location === 'stack' && intervals.length !== pieces.length) return null;
    if (location === 'stack' && intervals.length) {
      const ordered = intervals.slice().sort((left, right) => left.start - right.start);
      const first = ordered[0].start;
      let end = first;
      for (const span of ordered) {
        if (span.start !== end) return null;
        end = span.end;
      }
      const declaredOffset = entry.offset ?? entry.stackOffset ?? null;
      const declaredBytes = entry.bytes ?? entry.stackBytes ?? null;
      const declared = physicalInterval(declaredOffset, declaredBytes);
      if (!declared || declared.start !== first || declared.end !== end) return null;
    }
    return intervals;
  }
  const location = String(entry.location || '').toLowerCase();
  const offset = entry.stackOffset ?? entry.offset ?? entry.calleeEntryOffset ?? null;
  if (offset == null) return ['stack', 'stack-fragment', 'register-stack', 'register-and-stack'].includes(location)
    ? null : [];
  const bytes = entry.bytes ?? entry.stackBytes ?? null;
  const span = physicalInterval(offset, bytes);
  if (span && !stackAlignmentValid(offset, entry)) return null;
  return span ? [{ ...span, pieceIndex:null }] : null;
}

function aggregatePieces(entry) {
  if (!record(entry)) return null;
  if (Array.isArray(entry.pieces)) return entry.pieces;
  if (Array.isArray(entry.parts)) return entry.parts;
  return null;
}

function fragmentPiecesValid(entry, pieces) {
  if (!Array.isArray(pieces) || pieces.length === 0) return false;
  const pieceIndexes = new Set();
  const orders = new Set();
  const ranges = [];
  const stackRanges = [];
  for (const piece of pieces) {
    if (!record(piece)) return false;
    const hasRegister = typeof piece.reg === 'string' && piece.reg.trim().length > 0;
    const hasStack = piece.stackOffset != null || piece.offset != null;
    if (hasRegister === hasStack) return false;
    if (!Object.hasOwn(piece, 'bits') || !Object.hasOwn(piece, 'bytes')
      || !Object.hasOwn(piece, 'pieceIndex') || !Object.hasOwn(piece, 'order')
      || !Object.hasOwn(piece, 'byteOffset')) return false;
    const bits = positiveInteger(piece.bits);
    const bytes = positiveInteger(piece.bytes);
    const pieceIndex = nonNegativeInteger(piece.pieceIndex);
    const order = nonNegativeInteger(piece.order);
    const byteOffset = nonNegativeInteger(piece.byteOffset);
    if (bits == null || bytes == null || Math.ceil(bits / 8) > bytes
      || pieceIndex == null || order == null || byteOffset == null
      || pieceIndexes.has(pieceIndex) || orders.has(order)
      || typeof piece.abiClass !== 'string' || !piece.abiClass.trim()) return false;
    const end = safeEnd(byteOffset, bytes);
    if (end == null || ranges.some(([start, finish]) => byteOffset < finish && start < end)) return false;
    if (hasStack) {
      const offset = offsetValue(piece.stackOffset ?? piece.offset);
      const stackEnd = offset == null ? null : safeEnd(offset, bytes);
      if (stackEnd == null || !stackAlignmentValid(offset, entry, piece)) return false;
      if (stackRanges.some(({ start, end }) => offset < end && start < stackEnd)) return false;
      stackRanges.push({ start:offset, end:stackEnd });
    }
    pieceIndexes.add(pieceIndex);
    orders.add(order);
    ranges.push([byteOffset, end]);
  }
  // A fragment projection is still a complete physical proof.  When its
  // envelope is present, reuse the same gap/width/class validation as every
  // other aggregate instead of accepting a merely non-overlapping subset.
  if (!Object.hasOwn(entry, 'bits') || !Object.hasOwn(entry, 'bytes')) return false;
  const orderedPieces = pieces.slice().sort((left, right) => left.order - right.order);
  const firstPieceIndex = orderedPieces[0]?.pieceIndex;
  const firstOrder = orderedPieces[0]?.order;
  const firstByteOffset = orderedPieces[0]?.byteOffset;
  if (orderedPieces.some((piece, index) => piece.pieceIndex !== firstPieceIndex + index
    || piece.order !== firstOrder + index
    || piece.byteOffset !== firstByteOffset + orderedPieces.slice(0, index)
      .reduce((total, prior) => total + prior.bytes, 0))) return false;
  const location = String(entry.location || '').toLowerCase();
  if (location === 'stack-fragment' && Object.hasOwn(entry, 'offset') && Object.hasOwn(entry, 'bytes')) {
    const declared = physicalInterval(entry.offset, entry.bytes);
    if (!declared) return false;
    const orderedStackRanges = stackRanges.slice().sort((left, right) => left.start - right.start);
    if (!orderedStackRanges.length || orderedStackRanges[0].start !== declared.start
      || orderedStackRanges.at(-1).end !== declared.end) return false;
    let stackCursor = declared.start;
    for (const span of orderedStackRanges) {
      if (span.start !== stackCursor) return false;
      stackCursor = span.end;
    }
    if (stackCursor !== declared.end) return false;
    if (!stackAlignmentValid(declared.start, entry)) return false;
  }
  // A split projection keeps the source aggregate's piece index (for example
  // lane 1), while normalizeAbiPieces validates a standalone list from lane
  // zero. Rebase only the validator copy; the source coordinates remain in the
  // projection and are compared against the full aggregate below.
  const rebased = orderedPieces.map((piece, index) => ({ ...piece,
    index, pieceIndex:index, order:index, byteOffset:piece.byteOffset - firstByteOffset,
  }));
  const result = normalizeAbiPieces(entry, rebased);
  return result != null;
}

/*
 * Validate aggregate proof before looking at whether its lanes happen to be
 * registers or stack slots.  A register-only result has no stack interval for
 * the global interval pass to inspect, so normalize its canonical piece list
 * here as well.
 */
function aggregatePhysicalProofValid(entry) {
  if (!record(entry)) return false;
  const pieces = aggregatePieces(entry);
  // An indirect aggregate return is a hidden-result-pointer proof, not a
  // direct register/stack lane list.  Validate that pointer through
  // canonicalAbiHiddenResult at publication time; requiring aggregate pieces
  // here would incorrectly reject the canonical no-lane indirect result, while
  // accepting both a hidden pointer and direct lanes would permit two
  // contradictory return locations.
  if (entry.indirect === true) return !pieces || pieces.length === 0;
  const aggregate = entry.aggregate === true || (pieces && pieces.length > 0);
  // Unknown scalar/frontier candidates carry no physical proof to validate.
  // Once an aggregate piece list is present, however, validate it even when a
  // producer also labels the result partial; otherwise malformed register-only
  // evidence could hide behind the uncertainty flag.
  if (!aggregate) return true;
  if (!pieces || pieces.length === 0) {
    return entry.possible === true || entry.mustUse === false || entry.partial === true || entry.exact === false;
  }
  if (entry.possible === true || entry.mustUse === false || entry.exact === false) {
    return normalizeAbiPieces(entry, pieces) != null;
  }
  const location = String(entry.location || '').toLowerCase();
  if (location === 'stack-fragment') return fragmentPiecesValid(entry, pieces);
  return normalizeAbiPieces(entry, pieces) != null;
}

function samePiece(left, right) {
  if (!record(left) || !record(right)) return false;
  const leftOffset = left.stackOffset ?? left.offset ?? null;
  const rightOffset = right.stackOffset ?? right.offset ?? null;
  return String(left.pieceIndex ?? left.index) === String(right.pieceIndex ?? right.index)
    && String(left.order) === String(right.order)
    && String(leftOffset) === String(rightOffset)
    && String(left.byteOffset) === String(right.byteOffset)
    && String(left.bytes) === String(right.bytes)
    && String(left.bits) === String(right.bits)
    && String(left.abiClass) === String(right.abiClass);
}

function canonicalSplitProof(left, right) {
  if (!record(left) || !record(right)
    || left === right
    || left.index == null || right.index == null
    || String(left.index) !== String(right.index)) return false;
  const splitLocations = new Set(['register-stack', 'register-and-stack']);
  const full = splitLocations.has(String(left.location || '').toLowerCase()) ? left
    : splitLocations.has(String(right.location || '').toLowerCase()) ? right : null;
  const projection = full === left ? right : full === right ? left : null;
  if (!full || !projection || full.aggregate !== true) return false;
  const fullPieces = aggregatePieces(full);
  // The canonical classifiers expose the complete aggregate in `arguments`
  // and project its stack lane into `stackArguments` as one direct entry.
  // That projection is still a piece proof; do not require it to be wrapped in
  // a second `pieces` array, but do require all per-lane coordinates below.
  const projectionPieces = aggregatePieces(projection)
    ?? (['stack', 'stack-fragment'].includes(String(projection.location || '').toLowerCase())
      && Object.hasOwn(projection, 'pieceIndex')
      && Object.hasOwn(projection, 'order')
      && Object.hasOwn(projection, 'byteOffset')
      ? [projection] : null);
  if (!fullPieces || !projectionPieces || !fullPieces.some((piece) => piece?.reg)
    || !fullPieces.some((piece) => piece?.stackOffset != null || piece?.offset != null)
    || !aggregatePhysicalProofValid(full) || !fragmentPiecesValid(projection, projectionPieces)) {
    return false;
  }
  const stackPieces = fullPieces.filter((piece) => piece?.stackOffset != null || piece?.offset != null);
  const result = projectionPieces.length > 0
    && projectionPieces.every((piece) => stackPieces.some((candidate) => samePiece(candidate, piece)));
  return result;
}

/*
 * The canonical result shape mirrors a complete stack entry in both
 * `arguments` and `stackArguments`.  The same object in those two projections
 * is one evidence record, not two scalar observations.  Cloned records still
 * go through interval overlap rejection; split register/stack entries never
 * qualify for this mirror exception.
 */
function sameCanonicalStackMirror(left, right) {
  return left === right
    && String(left?.location || '').toLowerCase() === 'stack'
    && String(right?.location || '').toLowerCase() === 'stack'
    && left?.canonicalStackMirror === true;
}

function decoderOnlyX86PhysicalDescriptor(register) {
  const normalized = normalizeX86RegisterName(register);
  const match = /^(xmm|ymm)(1[6-9]|2[0-9]|3[01])$/.exec(normalized);
  if (!match) return null;
  const index = Number(match[2]);
  return Object.freeze({
    physicalId:`ymm${index}`,
    physicalBits:256,
    lsb:0,
    viewBits:match[1] === 'xmm' ? 128 : 256,
  });
}

function registerPhysicalSpans(register, laneBits = null, laneOffsetBits = 0) {
  if (typeof register !== 'string' || !register.trim()) return [];
  const rawName = register.trim();
  // XMM/YMM16-31 intentionally remain decoder-only in the ISA effect model,
  // but ABI evidence still has to reject overlapping claims against their
  // physical YMM/ZMM storage.  Keep that physical-only authority local to the
  // trust-boundary validator instead of re-exposing those views as modeled
  // architectural registers.
  const descriptor = x86RegisterDescriptor(rawName) || decoderOnlyX86PhysicalDescriptor(rawName);
  if (!descriptor || descriptor.dynamicView) {
    return [{ physicalId:`raw:${rawName}`, start:0, end:1 }];
  }
  const viewBits = positiveInteger(descriptor.viewBits);
  const offset = nonNegativeInteger(laneOffsetBits);
  const requested = laneBits == null ? viewBits : positiveInteger(laneBits);
  if (viewBits == null || offset == null || requested == null || offset >= viewBits) return null;
  const end = offset + requested;
  if (!Number.isSafeInteger(end) || end > viewBits) return null;

  if (!Array.isArray(descriptor.compositeParts)) {
    const physicalBits = positiveInteger(descriptor.physicalBits);
    const lsb = nonNegativeInteger(descriptor.lsb);
    if (typeof descriptor.physicalId !== 'string' || !descriptor.physicalId.trim()
      || physicalBits == null || lsb == null || lsb + end > physicalBits) return null;
    return [{ physicalId:descriptor.physicalId, start:lsb + offset, end:lsb + end }];
  }

  const spans = [];
  let coveredBits = 0;
  for (const part of descriptor.compositeParts) {
    const partBits = positiveInteger(part?.bits);
    const partLsb = nonNegativeInteger(part?.lsb);
    if (typeof part?.physicalId !== 'string' || !part.physicalId.trim()
      || partBits == null || partLsb == null) return null;
    const partEnd = partLsb + partBits;
    if (!Number.isSafeInteger(partEnd)) return null;
    const overlapStart = Math.max(offset, partLsb);
    const overlapEnd = Math.min(end, partEnd);
    if (overlapStart < overlapEnd) {
      spans.push({
        physicalId:part.physicalId,
        start:overlapStart - partLsb,
        end:overlapEnd - partLsb,
      });
      coveredBits += overlapEnd - overlapStart;
    }
  }
  return coveredBits === requested ? spans : null;
}

function entryRegisterPhysicalSpans(entry) {
  if (!record(entry) || entry.possible === true || entry.mustUse === false
    || entry.partial === true || entry.exact === false) return [];
  const pieces = aggregatePieces(entry);
  if (pieces) {
    const spans = [];
    let previousLane = null;
    for (const piece of pieces) {
      if (typeof piece?.reg !== 'string' || !piece.reg.trim()) {
        previousLane = null;
        continue;
      }
      const register = piece.reg.trim();
      const abiClass = typeof piece.abiClass === 'string' ? piece.abiClass.trim().toUpperCase() : '';
      const bits = positiveInteger(piece.bits);
      if (bits == null) return null;
      const laneOffset = abiClass === 'SSEUP'
        && previousLane?.register === register
        && ['SSE','SSEUP'].includes(previousLane.abiClass)
        ? previousLane.end : 0;
      const current = registerPhysicalSpans(register, bits, laneOffset);
      if (current == null) return null;
      spans.push(...current);
      previousLane = { register, abiClass, end:laneOffset + bits };
    }
    return spans;
  }

  const registers = Array.isArray(entry.regs)
    ? entry.regs.filter((reg) => typeof reg === 'string' && reg.trim())
    : typeof entry.reg === 'string' && entry.reg.trim() ? [entry.reg] : [];
  const spans = [];
  for (const register of registers) {
    const current = registerPhysicalSpans(register);
    if (current == null) return null;
    spans.push(...current);
  }
  return spans;
}

function sameSpan(left, right) { return left.start === right.start && left.end === right.end; }

function intervalsOverlap(left, right) { return left.start < right.end && right.start < left.end; }

/**
 * Validate all exact argument/return stack spans in one classifier result.
 * `arguments` and `stackArguments` commonly expose the same canonical split
 * entry through two projections; that one explicitly identified projection is
 * allowed. Distinct scalar entries, duplicate evidence, and every ambiguous
 * overlap are rejected before a consumer can publish an exact prototype.
 */
export function abiPhysicalIntervalsValid(result) {
  if (!record(result)) return false;
  // Validate an aggregate result's own canonical piece envelope before
  // iterating its projections. Otherwise a register-only return could expose
  // malformed/overlapping pieces one at a time and evade the global check.
  if (!aggregatePhysicalProofValid(result)) return false;
  const validateGroup = (entries, supplemental = [], label = 'argument') => {
    const intervals = [];
    const seenObjects = new Map();
    const seenIndexes = new Map();
    const registerOwners = new Map();
    const all = [
      ...(Array.isArray(entries) ? entries.map((entry) => ({ entry, source:'canonical' })) : []),
      ...(Array.isArray(supplemental) ? supplemental.map((entry) => ({ entry, source:'supplemental' })) : []),
    ];
    for (const { entry, source } of all) {
      if (!record(entry)) return false;
      if (!aggregatePhysicalProofValid(entry)) return false;
      // A canonical argument index identifies one logical parameter across
      // the primary and stack projections. A second record for that index is
      // valid only when the canonical split proof binds its non-overlapping
      // lanes (or the adapter marks the same complete stack mirror). Without
      // this identity check a malformed projection can move its stack lane to
      // a disjoint offset and evade interval-overlap detection entirely.
      const indexKey = entry.index == null ? null : String(entry.index);
      if (indexKey != null) {
        const previousIndex = seenIndexes.get(indexKey);
        if (previousIndex) {
          if (previousIndex.source === source
            || (!canonicalSplitProof(previousIndex.entry, entry)
              && !sameCanonicalStackMirror(previousIndex.entry, entry))) return false;
        } else {
          seenIndexes.set(indexKey, { entry, source });
        }
      }
      const previous = seenObjects.get(entry);
      if (previous && previous.source === source) return false;
      if (!previous) seenObjects.set(entry, { source, entry });
      else if (!canonicalSplitProof(previous.entry, entry)
        && !sameCanonicalStackMirror(previous.entry, entry)) return false;
      const spans = entryStackIntervals(entry);
      if (spans == null) return false;
      const registerSpans = entryRegisterPhysicalSpans(entry);
      if (registerSpans == null) return false;
      for (const registerSpan of registerSpans) {
        const owners = registerOwners.get(registerSpan.physicalId) || [];
        const previousRegister = owners.find((candidate) => intervalsOverlap(candidate.span, registerSpan));
        if (previousRegister) {
          if (previousRegister.entry === entry
            || (previousRegister.source !== source
              && (canonicalSplitProof(previousRegister.entry, entry)
                || sameCanonicalStackMirror(previousRegister.entry, entry)))) continue;
          // Architectural register names are views over physical storage.  Two
          // exact records may share a physical cell only when their bit ranges
          // are disjoint (for example canonical SSE/SSEUP lanes) or a proven
          // canonical projection explicitly identifies them as one fact.
          return false;
        }
        owners.push({ span:registerSpan, entry, source });
        registerOwners.set(registerSpan.physicalId, owners);
      }
      for (const span of spans) {
        const duplicate = intervals.find((candidate) => intervalsOverlap(candidate.span, span));
        if (!duplicate) {
          intervals.push({ span, entry, source, label });
          continue;
        }
        // One explicitly proven aggregate split entry may be projected into
        // both `arguments` and `stackArguments`; all scalar duplicates and
        // same-object stack mirrors are ambiguous evidence.
        if (sameSpan(duplicate.span, span)
          && duplicate.source !== source
          && (canonicalSplitProof(duplicate.entry, entry)
            || sameCanonicalStackMirror(duplicate.entry, entry))) continue;
        return false;
      }
    }
    return true;
  };

  if (!validateGroup(result.arguments, result.stackArguments, 'argument')) return false;
  const returnEntries = Array.isArray(result.returnLocations)
    ? result.returnLocations
    : (Array.isArray(result.pieces) || Array.isArray(result.parts)) ? [result] : [];
  return validateGroup(returnEntries, [], 'return');
}