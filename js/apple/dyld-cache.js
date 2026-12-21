// @ts-check
import { deepFreeze } from '../core/identity/index.js';
import { IncrementalSha256 } from '../cache/content-identity.js';
import { parseAppleCodeSignature, rangeFits, residentBytes } from './code-signature.js';

export const DYLD_SHARED_CACHE_SCHEMA = 'hex-dyld-shared-cache/v1';

const DYLD_CACHE_HEADER_PREFIX_SIZE = 104;
export const DYLD_CACHE_MAPPING_SIZE = 32;
const MAX_DYLD_CACHE_MAPPINGS = 4096;
const DYLD_CACHE_IMAGE_INFO_SIZE = 32;
const MAX_DYLD_CACHE_IMAGES = 65536;
const MAX_APPLE_IDENTITY_BYTES = 64 * 1024 * 1024;
// Kept private so external callers cannot mutate parseDyldSharedCache's
// supported-architecture allowlist (regression ID: lane2-dyld-arch-immutable).
const SUPPORTED_CACHE_ARCHITECTURES = new Set(['arm64', 'arm64e', 'arm64_32', 'x86_64', 'x86_64h']);
export const DYLD_CACHE_ARCHITECTURES = Object.freeze([...SUPPORTED_CACHE_ARCHITECTURES].sort());
const ISSUED_DYLD_CACHES = new WeakMap();

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} size
 */
function ascii(bytes, start, size) {
  let result = '';
  const end = start + size;
  for (let i = start; i < end; i++) result += String.fromCharCode(bytes[i]);
  return result.replace(/\0+$/, '').trimEnd();
}

/** @param {Uint8Array} bytes */
function hexBytes(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {any[]} reasons */
export function uniqueReasons(reasons) {
  return [...new Set(reasons.filter((reason) => typeof reason === 'string' && reason))].sort();
}

/** @param {any} value */
export function nonEmptyIdentity(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** @param {Uint8Array} bytes */
function residentBinaryIdentity(bytes) {
  if (bytes.byteLength > MAX_APPLE_IDENTITY_BYTES) return null;
  return `bin_sha256_${new IncrementalSha256().update(bytes).hexDigest()}`;
}

/**
 * @param {string} reason
 * @param {Record<string, any>} [evidence]
 */
function dyldMalformed(reason, evidence = {}) {
  return deepFreeze({
    schema: DYLD_SHARED_CACHE_SCHEMA,
    status: 'malformed',
    complete: false,
    reasons: [reason],
    mappings: [],
    ambiguities: [],
    evidence,
  });
}

/**
 * Parse the stable dyld shared-cache v1 prefix and mapping table only. Slide
 * info and image extraction intentionally remain unsupported rather than being
 * guessed from evolving private header tails.
 * @param {any} input
 * @param {Record<string, any>} [options]
 */
export function parseDyldSharedCache(input, options = {}) {
  let bytes;
  try { bytes = residentBytes(input); }
  catch { return dyldMalformed('bytes-required'); }
  const sourceValue = options.sourceOffset ?? 0n;
  const sourceOffset = typeof sourceValue === 'bigint'
    ? sourceValue
    : Number.isSafeInteger(sourceValue) ? BigInt(sourceValue) : -1n;
  if (sourceOffset < 0n) return dyldMalformed('source-offset-invalid');
  if (bytes.length < 16) return dyldMalformed('header-truncated', { byteLength: bytes.length, sourceOffset });

  const magic = ascii(bytes, 0, 16);
  const match = /^dyld_v1\s+([A-Za-z0-9_]+)$/.exec(magic);
  if (!match) {
    return deepFreeze({
      schema: DYLD_SHARED_CACHE_SCHEMA,
      status: 'unsupported',
      complete: false,
      reasons: ['unknown-cache-magic'],
      magic,
      architecture: null,
      binaryIdentity: options.binaryIdentity ?? null,
      mappings: [],
      ambiguities: [],
      evidence: { sourceOffset, byteLength: bytes.length },
    });
  }
  const architecture = match[1];
  if (!SUPPORTED_CACHE_ARCHITECTURES.has(architecture)) {
    return deepFreeze({
      schema: DYLD_SHARED_CACHE_SCHEMA,
      status: 'unsupported',
      complete: false,
      reasons: ['unknown-cache-architecture'],
      magic,
      architecture,
      binaryIdentity: options.binaryIdentity ?? null,
      mappings: [],
      ambiguities: [],
      evidence: { sourceOffset, byteLength: bytes.length },
    });
  }
  if (bytes.length < DYLD_CACHE_HEADER_PREFIX_SIZE) return dyldMalformed('header-prefix-truncated', { magic, architecture, sourceOffset, byteLength: bytes.length });

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const binaryIdentity = residentBinaryIdentity(bytes);
  const sliceIdentity = binaryIdentity == null ? null : `slice_dyld_${architecture}_${sourceOffset.toString(16)}_${bytes.length.toString(16)}_${binaryIdentity.slice('bin_sha256_'.length)}`;
  const mappingOffset = view.getUint32(16, true);
  const mappingCount = view.getUint32(20, true);
  const imagesOffset = view.getUint32(24, true);
  const imagesCount = view.getUint32(28, true);
  const dyldBaseAddress = view.getBigUint64(32, true);
  const codeSignatureOffset = view.getBigUint64(40, true);
  const codeSignatureSize = view.getBigUint64(48, true);
  const slideInfoOffset = view.getBigUint64(56, true);
  const slideInfoSize = view.getBigUint64(64, true);
  const localSymbolsOffset = view.getBigUint64(72, true);
  const localSymbolsSize = view.getBigUint64(80, true);
  const uuid = hexBytes(bytes.subarray(88, 104));

  if (mappingCount > MAX_DYLD_CACHE_MAPPINGS) return dyldMalformed('mapping-count-unreasonable', { magic, architecture, mappingCount, sourceOffset });
  const mappingBytes = mappingCount * DYLD_CACHE_MAPPING_SIZE;
  if (!Number.isSafeInteger(mappingBytes) || mappingOffset < DYLD_CACHE_HEADER_PREFIX_SIZE || !rangeFits(bytes.length, mappingOffset, mappingBytes)) {
    return dyldMalformed('mapping-table-range-invalid', { magic, architecture, mappingOffset, mappingCount, sourceOffset });
  }

  const mappings = [];
  for (let index = 0; index < mappingCount; index++) {
    const tableOffset = mappingOffset + index * DYLD_CACHE_MAPPING_SIZE;
    const address = view.getBigUint64(tableOffset, true);
    const size = view.getBigUint64(tableOffset + 8, true);
    const fileOffset = view.getBigUint64(tableOffset + 16, true);
    const maxProtection = view.getUint32(tableOffset + 24, true);
    const initialProtection = view.getUint32(tableOffset + 28, true);
    if (size === 0n || fileOffset > BigInt(bytes.length) || size > BigInt(bytes.length) - fileOffset || address + size > 0xffffffffffffffffn) {
      return dyldMalformed('mapping-range-invalid', { magic, architecture, mappingIndex: index, tableOffset: sourceOffset + BigInt(tableOffset) });
    }
    mappings.push({
      index,
      address,
      size,
      fileOffset,
      maxProtection,
      initialProtection,
      provenance: { tableOffset: sourceOffset + BigInt(tableOffset), recordSize: DYLD_CACHE_MAPPING_SIZE },
    });
  }

  const MAX_DYLD_AMBIGUITIES = 256;
  const ambiguities = [];
  const sortedMappings = [...mappings].sort((x, y) => (x.address < y.address ? -1 : x.address > y.address ? 1 : x.index - y.index));
  for (let left = 0; left < sortedMappings.length && ambiguities.length < MAX_DYLD_AMBIGUITIES; left++) {
    const a = sortedMappings[left];
    const endA = a.address + a.size;
    for (let right = left + 1; right < sortedMappings.length && ambiguities.length < MAX_DYLD_AMBIGUITIES; right++) {
      const b = sortedMappings[right];
      if (b.address >= endA) break;
      const start = a.address > b.address ? a.address : b.address;
      const endB = b.address + b.size;
      const end = endA < endB ? endA : endB;
      if (start < end) {
        const candidates = a.index < b.index ? [a.index, b.index] : [b.index, a.index];
        ambiguities.push({ kind: 'overlapping-vm-mappings', candidates, start, end });
      }
    }
  }

  let codeSignature = null;
  if (codeSignatureOffset !== 0n || codeSignatureSize !== 0n) {
    if (codeSignatureOffset === 0n || codeSignatureSize === 0n || codeSignatureOffset > BigInt(bytes.length) || codeSignatureSize > BigInt(bytes.length) - codeSignatureOffset) {
      return dyldMalformed('code-signature-range-invalid', { magic, architecture, codeSignatureOffset, codeSignatureSize, sourceOffset });
    }
    codeSignature = parseAppleCodeSignature(bytes, {
      dataOffset: codeSignatureOffset,
      dataSize: codeSignatureSize,
      containerOffset: sourceOffset,
    });
  }

  if (imagesCount > MAX_DYLD_CACHE_IMAGES) return dyldMalformed('images-count-unreasonable', { magic, architecture, imagesCount, sourceOffset });
  if (imagesCount !== 0 || imagesOffset !== 0) {
    const imagesBytes = imagesCount * DYLD_CACHE_IMAGE_INFO_SIZE;
    if (imagesCount === 0 || imagesOffset < DYLD_CACHE_HEADER_PREFIX_SIZE || !rangeFits(bytes.length, imagesOffset, imagesBytes)) {
      return dyldMalformed('images-table-range-invalid', { magic, architecture, imagesOffset, imagesCount, sourceOffset });
    }
  }

  if (slideInfoOffset !== 0n || slideInfoSize !== 0n) {
    if (slideInfoOffset === 0n || slideInfoSize === 0n || slideInfoOffset > BigInt(bytes.length) || slideInfoSize > BigInt(bytes.length) - slideInfoOffset) {
      return dyldMalformed('slide-info-range-invalid', { magic, architecture, slideInfoOffset, slideInfoSize, sourceOffset });
    }
  }

  if (localSymbolsOffset !== 0n || localSymbolsSize !== 0n) {
    if (localSymbolsOffset === 0n || localSymbolsSize === 0n || localSymbolsOffset > BigInt(bytes.length) || localSymbolsSize > BigInt(bytes.length) - localSymbolsOffset) {
      return dyldMalformed('local-symbols-range-invalid', { magic, architecture, localSymbolsOffset, localSymbolsSize, sourceOffset });
    }
  }

  const reasons = [];
  if (ambiguities.length) reasons.push('overlapping-vm-mappings');
  if (codeSignature && codeSignature.status !== 'structurally-valid' && codeSignature.status !== 'absent') reasons.push(`code-signature-${codeSignature.status}`);
  if (!binaryIdentity) reasons.push('binary-identity-budget-exhausted');
  const status = ambiguities.length
    ? 'ambiguous'
    : !binaryIdentity || codeSignature && codeSignature.status !== 'structurally-valid' && codeSignature.status !== 'absent'
      ? 'partial'
      : 'supported';
  const result = deepFreeze({
    schema: DYLD_SHARED_CACHE_SCHEMA,
    status,
    complete: status === 'supported',
    reasons: uniqueReasons(reasons),
    magic,
    architecture,
    binaryIdentity,
    sliceIdentity,
    uuid,
    header: {
      mappingOffset,
      mappingCount,
      imagesOffset,
      imagesCount,
      dyldBaseAddress,
      codeSignatureOffset,
      codeSignatureSize,
      slideInfoOffset,
      slideInfoSize,
      localSymbolsOffset,
      localSymbolsSize,
    },
    mappings,
    ambiguities,
    codeSignature,
    evidence: { sourceOffset, byteLength: bytes.length, headerOffset: sourceOffset, mappingTableOffset: sourceOffset + BigInt(mappingOffset) },
  });
  ISSUED_DYLD_CACHES.set(result, deepFreeze({ binaryIdentity, sliceIdentity, architecture }));
  return result;
}

/**
 * Return a cache base only for an intact parser-issued cache bound to this slice.
 * @param {any} cache
 * @param {Record<string, any> | null} [expected]
 */
export function authoritativeDyldSharedCacheBase(cache, expected = null) {
  if (!cache || typeof cache !== 'object') return null;
  const binding = ISSUED_DYLD_CACHES.get(cache);
  if (!binding || cache.status !== 'supported' || cache.complete !== true) return null;
  if (expected && (binding.binaryIdentity !== nonEmptyIdentity(expected.binaryIdentity)
    || binding.sliceIdentity !== nonEmptyIdentity(expected.sliceIdentity)
    || binding.architecture !== nonEmptyIdentity(expected.architecture))) return null;
  const base = cache.header?.dyldBaseAddress;
  return typeof base === 'bigint' && base >= 0n && base <= 0xffffffffffffffffn ? base : null;
}

/**
 * Internal parser binding for a cache object; unissued/public clones return null.
 * @param {any} cache
 */
export function dyldCacheAuthority(cache) {
  return cache && typeof cache === 'object' ? ISSUED_DYLD_CACHES.get(cache) ?? null : null;
}
