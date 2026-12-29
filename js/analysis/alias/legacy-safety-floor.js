import { sameCanonicalIdentityValue } from '../../core/identity/index.js';
import { FLAT_MEMORY_SPACE, provenAddressSpaceToken } from './address-space.js';
import { isPreciseMemoryRegion } from './regions-v2.js';

function exactWidthBits(region) {
  // Width authority must match the canonical MemoryRegionRef contract: only a
  // primitive positive safe-integer bit width may prove interval separation or
  // identity. Number() is a conversion API (Number(['8']) === 8, Number(true)
  // === 1), so a structured/malformed width would launder a strong alias
  // relation out of a lookalike region (#5223). Malformed widths fail closed
  // to the weak relation instead.
  const bits = region?.widthBits;
  if (typeof bits !== 'number' || !Number.isSafeInteger(bits) || bits <= 0) return null;
  return bits;
}

function widthBytes(region) {
  const bits = exactWidthBits(region);
  if (bits == null) return null;
  return BigInt(Math.ceil(bits / 8));
}

export function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^[+-]?(?:0x[0-9a-f]+|[0-9]+)$/i.test(text)) {
      const negative = text.startsWith('-');
      const body = negative || text.startsWith('+') ? text.slice(1) : text;
      try {
        const mag = BigInt(body);
        return negative ? -mag : mag;
      } catch { return null; }
    }
  }
  return null;
}

const U64_LIMIT = 1n << 64n;
const I64_MIN = -(1n << 63n);
const I64_LIMIT = 1n << 63n;

function intervalRelation(startA, sizeA, startB, sizeB, { minBound = null, maxBound = null, bitsA = null, bitsB = null } = {}) {
  if (startA == null || startB == null || sizeA == null || sizeB == null) return 'unknown';
  if (sizeA <= 0n || sizeB <= 0n) return 'may';
  if (minBound != null && (startA < minBound || startB < minBound)) return 'may';
  if (maxBound != null && (startA + sizeA > maxBound || startB + sizeB > maxBound)) return 'may';
  if (startA === startB && sizeA === sizeB) {
    if (bitsA != null && bitsB != null && bitsA !== bitsB) return 'may';
    return 'must';
  }
  if (startA + sizeA <= startB || startB + sizeB <= startA) return 'no';
  return 'may';
}

function hasFunctionLocalRoot(root) {
  return !!root && typeof root === 'object' && !Array.isArray(root)
    && Object.prototype.hasOwnProperty.call(root, 'addressValueId');
}

function samePhysicalScope(a, b) {
  // A `{ addressValueId }` root is a function-local SSA value identity: the
  // same string in another function (or binary) is not the same storage.
  if (hasFunctionLocalRoot(a.rootIdentity) || hasFunctionLocalRoot(b.rootIdentity)) {
    if (a.functionId == null || b.functionId == null) return false;
    if (a.functionId !== b.functionId) return false;
  }
  // Without an explicit global-identity proof, the same root spelling in
  // another binary is not proven to be the same storage either.
  if (a.binaryId != null && b.binaryId != null) return a.binaryId === b.binaryId;
  return false;
}

function sameScope(a, b) {
  if (a.kind === 'stack-fixed') return a.functionId != null && a.functionId === b.functionId;
  if (a.kind === 'global-absolute') return a.binaryId != null && a.binaryId === b.binaryId;
  if (a.kind === 'tls' || a.kind === 'io' || a.kind === 'physical-space') return samePhysicalScope(a, b);
  return true;
}

function storageClass(region) {
  const value = region?.metadata?.canonicalRootStorageClass;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text || null;
}

function addressSpaceString(value) {
  // Proven canonical token only: 'unknown' and uncanonicalized whitespace
  // carry no separation authority and fail closed to null.
  return provenAddressSpaceToken(value);
}

function physicalAddressSpace(region) {
  return addressSpaceString(region?.addressSpace);
}

function provenStackGlobalSeparation(a, b) {
  const stack = a.kind === 'stack-fixed' ? a : b.kind === 'stack-fixed' ? b : null;
  const global = a.kind === 'global-absolute' ? a : b.kind === 'global-absolute' ? b : null;
  if (!stack || !global) return false;
  return storageClass(stack) === 'function-local-stack'
    && ['image-global-static', 'image-global'].includes(storageClass(global));
}

export function aliasMemoryRegions(a, b) {
  if (!a || !b) return 'unknown';
  if (a.kind === 'unknown' || b.kind === 'unknown') return 'may';
  if (!isPreciseMemoryRegion(a) || !isPreciseMemoryRegion(b)) return 'unknown';

  if (a.kind === b.kind) {
    if (!sameScope(a, b)) return 'unknown';
    if (a.kind === 'stack-fixed') {
      return intervalRelation(toBigInt(a.offset), widthBytes(a), toBigInt(b.offset), widthBytes(b), {
        minBound: I64_MIN, maxBound: I64_LIMIT, bitsA: exactWidthBits(a), bitsB: exactWidthBits(b),
      });
    }
    if (a.kind === 'global-absolute') {
      return intervalRelation(toBigInt(a.address), widthBytes(a), toBigInt(b.address), widthBytes(b), {
        minBound: 0n, maxBound: U64_LIMIT, bitsA: exactWidthBits(a), bitsB: exactWidthBits(b),
      });
    }
    if (a.kind === 'rooted-offset') {
      if (!a.rootEntityId || !b.rootEntityId) return 'unknown';
      // A different provenance/root identity is not, by itself, a proof that
      // two runtime pointers cannot alias. Preserve the legacy conservative
      // safety floor unless a later alias analysis supplies a real separation
      // proof (for example, distinct proven non-escaping allocations).
      if (a.rootEntityId !== b.rootEntityId) return 'may';
      // Same root identity, but the two proofs landed in different storage
      // domains: one provably tls/io-rooted, the other flat memory (#5901).
      // Interval overlap across spaces would be unsound.
      const spaceA = a.addressSpace == null ? FLAT_MEMORY_SPACE : addressSpaceString(a.addressSpace);
      const spaceB = b.addressSpace == null ? FLAT_MEMORY_SPACE : addressSpaceString(b.addressSpace);
      if (!spaceA || !spaceB) return 'may';
      if (spaceA !== spaceB) return 'no';
      return intervalRelation(toBigInt(a.offset), widthBytes(a), toBigInt(b.offset), widthBytes(b), {
        minBound: I64_MIN, maxBound: I64_LIMIT, bitsA: exactWidthBits(a), bitsB: exactWidthBits(b),
      });
    }
    if (a.kind === 'tls' || a.kind === 'io' || a.kind === 'physical-space') {
      const spaceA = physicalAddressSpace(a);
      const spaceB = physicalAddressSpace(b);
      if (!spaceA || !spaceB) return 'unknown';
      if (spaceA !== spaceB) return 'no';
      if (a.rootIdentity == null || b.rootIdentity == null) return 'unknown';
      if (!sameCanonicalIdentityValue(a.rootIdentity, b.rootIdentity)) return 'unknown';
      const ba = exactWidthBits(a), bb = exactWidthBits(b);
      return ba != null && bb != null && ba === bb ? 'must' : 'may';
    }
    return 'unknown';
  }

  const pair = new Set([a.kind, b.kind]);
  if (pair.has('stack-fixed') && pair.has('global-absolute')) return provenStackGlobalSeparation(a, b) ? 'no' : 'may';
  // A stack-fixed frame region and a rooted entry-argument pointer are both
  // `may`: the AAPCS64 fact that x0–x7 carry argument values says nothing
  // about their numeric addresses, so an entry argument can hold the address
  // of a stack slot (for example `x0 = sp - 16` before a call) and storage
  // classes alone are not a separation proof (#5130).

  const physicalKinds = new Set(['tls', 'io', 'physical-space']);
  const spaceA = physicalAddressSpace(a);
  const spaceB = physicalAddressSpace(b);
  if (physicalKinds.has(a.kind) && physicalKinds.has(b.kind) && spaceA && spaceB && spaceA !== spaceB) {
    return 'no';
  }
  return 'may';
}

export function unknownStoreAliasRelation(storeRegion, targetRegion) {
  if (!targetRegion) return 'unknown';
  if (!storeRegion || storeRegion.kind !== 'unknown') return aliasMemoryRegions(storeRegion, targetRegion);
  return 'may';
}

export function unknownStoreClobbersRegion(storeRegion, targetRegion) {
  return unknownStoreAliasRelation(storeRegion, targetRegion) !== 'no';
}

function regionAddressSpace(region) {
  if (!region) return null;
  if (region.kind === 'tls' || region.kind === 'io' || region.kind === 'physical-space') return physicalAddressSpace(region);
  if (region.kind === 'stack-fixed' || region.kind === 'global-absolute') return 'memory';
  // A rooted-offset region keeps the storage domain its canonical proof
  // carried (#5901); only space-less rooted-offsets are flat memory.
  if (region.kind === 'rooted-offset') return region.addressSpace == null ? FLAT_MEMORY_SPACE : addressSpaceString(region.addressSpace);
  return null;
}

export function effectSummaryAliasRelation(memoryWrite, targetRegion, classifyAccess) {
  if (!memoryWrite || !targetRegion) return 'unknown';
  if (memoryWrite.scope === 'none') return 'no';
  if (memoryWrite.scope === 'unknown') return 'may';
  if (memoryWrite.scope === 'all') {
    const targetSpace = regionAddressSpace(targetRegion);
    // The canonical MachineEffects contract names the field `spaces`;
    // `addressSpaces` is the legacy spelling kept for older summaries
    // (#5576). Accepting only the legacy field meant every canonical
    // intrinsic summary lost its space separation and degraded to `may`.
    const rawSpaces = Array.isArray(memoryWrite.spaces) ? memoryWrite.spaces
      : Array.isArray(memoryWrite.addressSpaces) ? memoryWrite.addressSpaces : [];
    const spaces = rawSpaces.map(addressSpaceString);
    if (spaces.some((space) => space == null)) return 'may';
    if (targetSpace && spaces.length && !spaces.includes(targetSpace)) return 'no';
    return 'may';
  }
  if (memoryWrite.scope !== 'accesses' || !Array.isArray(memoryWrite.accesses) || !memoryWrite.accesses.length) return 'unknown';
  if (typeof classifyAccess !== 'function') return 'unknown';

  // The accesses form a set of claims about the same summary, so the relation
  // must be order-independent (#5201): short-circuiting on the first `may`
  // let a later exact `must` go unseen, making the answer depend on
  // enumeration order. Aggregate the whole multiset before deciding.
  let sawUnknown = false;
  let sawMay = false;
  let sawMust = false;
  for (const access of memoryWrite.accesses) {
    let region;
    try { region = classifyAccess(access); }
    catch { sawUnknown = true; continue; }
    const relation = aliasMemoryRegions(region, targetRegion);
    if (relation === 'must') sawMust = true;
    else if (relation === 'may') sawMay = true;
    else if (relation === 'unknown') sawUnknown = true;
  }
  // An exact identity among the accesses is the strongest observed claim;
  // report it even when other accesses only overlap.
  if (sawMust) return 'must';
  if (sawMay) return 'may';
  return sawUnknown ? 'unknown' : 'no';
}

export const ALIAS_RELATIONS = Object.freeze(['must', 'may', 'no', 'unknown']);
