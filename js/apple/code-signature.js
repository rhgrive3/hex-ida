// @ts-check
import { decodeEntitlements } from './entitlements.js';
import { deepFreeze } from '../core/identity/index.js';

export const APPLE_CODE_SIGNATURE_SCHEMA = 'hex-apple-code-signature/v1';

export const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
export const CSMAGIC_DETACHED_SIGNATURE = 0xfade0cc1;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
export const CODE_DIRECTORY_VERSIONS = Object.freeze([0x20001, 0x20100, 0x20200, 0x20300, 0x20400, 0x20500, 0x20600]);
const MAX_SIGNATURE_BLOBS = 4096;
const MAX_SOURCE_BACKED_SIGNATURE_BYTES = 256 * 1024;
const CODE_DIRECTORY_HASH_TYPES = new Map([
  [1, 20], // SHA-1
  [2, 32], // SHA-256
  [3, 20], // SHA-256 truncated
  [4, 48], // SHA-384
  [5, 64], // SHA-512
]);

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

/** @param {any} input */
export function residentBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('apple-knowledge-bytes-required');
}

/** @param {any} input */
function byteBackingLength(input) {
  if (input instanceof Uint8Array) return input.byteLength;
  if (input instanceof ArrayBuffer) return input.byteLength;
  if (ArrayBuffer.isView(input)) return input.byteLength;
  if (input?.__binaryByteBacking === true && typeof input.subarray === 'function') {
    const size = typeof input.size === 'bigint' ? input.size : BigInt(input.length);
    if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('apple-knowledge-backing-size-invalid');
    return Number(size);
  }
  throw new TypeError('apple-knowledge-bytes-required');
}

/**
 * @param {any} input
 * @param {number} offset
 * @param {number} size
 */
function residentRange(input, offset, size) {
  if (input?.__binaryByteBacking === true && !(input instanceof Uint8Array)) {
    return input.subarray(offset, offset + size);
  }
  return residentBytes(input).subarray(offset, offset + size);
}

/**
 * @param {any} value
 * @param {string} code
 */
function safeOffset(value, code) {
  const n = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : null;
  if (n == null || n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(code);
  return Number(n);
}

/**
 * @param {any} value
 * @param {string} code
 */
function strictOffsetBigInt(value, code) {
  if (typeof value === 'bigint') {
    if (value >= 0n) return value;
  } else if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new RangeError(code);
}

/**
 * @param {number} length
 * @param {number} offset
 * @param {number} size
 */
export function rangeFits(length, offset, size) {
  return Number.isSafeInteger(offset) && Number.isSafeInteger(size)
    && offset >= 0 && size >= 0 && offset <= length && size <= length - offset;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function readCString(bytes, start, end) {
  if (!Number.isSafeInteger(start) || start < 0 || start >= end || end > bytes.length) return null;
  let cursor = start;
  while (cursor < end && bytes[cursor] !== 0) cursor++;
  if (cursor === end) return null;
  try { return UTF8_FATAL_DECODER.decode(bytes.subarray(start, cursor)); }
  catch { return null; }
}

/**
 * @param {string} status
 * @param {Record<string, any>} [details]
 */
function signatureResult(status, details = {}) {
  return deepFreeze({
    schema: APPLE_CODE_SIGNATURE_SCHEMA,
    status,
    complete: status === 'structurally-valid' || status === 'absent',
    reasons: [],
    validity: 'unknown',
    authoritativeValidation: null,
    blobs: [],
    codeDirectories: [],
    ...details,
  });
}

/**
 * @param {string} reason
 * @param {Record<string, any>} [details]
 */
function malformedSignature(reason, details = {}) {
  return signatureResult('malformed', { ...details, complete: false, reasons: [reason] });
}

/**
 * Represent a malformed signing load command without pretending it was absent.
 * @param {string} reason
 * @param {Record<string, any>} [details]
 */
export function malformedAppleCodeSignature(reason, details = {}) {
  return malformedSignature(reason, details);
}

/**
 * Parse Apple code-signing structure; never claim cryptographic validity.
 * @param {any} input
 * @param {Record<string, any>} [options]
 */
export function parseAppleCodeSignature(input, options = {}) {
  let inputLength;
  try { inputLength = byteBackingLength(input); }
  catch { return malformedSignature('bytes-required'); }
  let dataOffset, dataSize, containerOffset, commandOffset = null;
  try {
    dataOffset = safeOffset(options.dataOffset ?? 0, 'signature-data-offset-invalid');
    dataSize = options.dataSize == null ? inputLength - dataOffset : safeOffset(options.dataSize, 'signature-data-size-invalid');
    containerOffset = strictOffsetBigInt(options.containerOffset ?? 0n, 'signature-container-offset-invalid');
    if (options.commandOffset != null) {
      commandOffset = strictOffsetBigInt(options.commandOffset, 'signature-command-offset-invalid');
    }
  } catch (error) {
    return malformedSignature(error instanceof Error ? error.message : String(error));
  }
  const provenance = {
    commandOffset,
    dataOffset: containerOffset + BigInt(dataOffset),
    dataSize,
  };
  if (dataSize === 0) return signatureResult('absent', { provenance });
  if (!rangeFits(inputLength, dataOffset, dataSize) || dataSize < 12) return malformedSignature('signature-range-invalid', { provenance });
  // Request exactly the declared LC_CODE_SIGNATURE range. Sparse source-backed
  // parsing will surface a cache miss for this one bounded range and restart;
  // it never needs to materialize the whole Mach-O slice.
  let bytes;
  try { bytes = residentRange(input, dataOffset, dataSize); }
  catch (/** @type {any} */ error) {
    if (error?.code === 'BINARY_SOURCE_RANGE_MISSING'
      && input?.__binaryByteBacking === true
      && dataSize > MAX_SOURCE_BACKED_SIGNATURE_BYTES) {
      return signatureResult('partial', {
        complete: false,
        reasons: ['signature-bytes-deferred'],
        provenance,
      });
    }
    if (error?.code === 'BINARY_SOURCE_RANGE_MISSING') {
      throw error;
    }
    return malformedSignature('signature-range-invalid', { provenance });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, false);
  if (magic !== CSMAGIC_EMBEDDED_SIGNATURE && magic !== CSMAGIC_DETACHED_SIGNATURE) {
    return signatureResult('unsupported', { complete: false, reasons: ['unsupported-superblob-magic'], magic, provenance });
  }
  const length = view.getUint32(4, false);
  const count = view.getUint32(8, false);
  if (length < 12 || length > dataSize) return malformedSignature('superblob-length-invalid', { magic, provenance });
  if (count > MAX_SIGNATURE_BLOBS || count > Math.floor((length - 12) / 8)) return malformedSignature('superblob-count-invalid', { magic, provenance });
  const indexEnd = 12 + count * 8;
  const KNOWN_BLOB_MAGICS = new Set([
    0xfade0c00, // CSMAGIC_REQUIREMENT
    0xfade0c01, // CSMAGIC_REQUIREMENTS
    0xfade0c02, // CSMAGIC_CODEDIRECTORY
    0xfade8181, // CSMAGIC_EMBEDDED_LAUNCH_CONSTRAINT
    0xfade0cc0, // CSMAGIC_EMBEDDED_SIGNATURE
    0xfade0cc1, // CSMAGIC_DETACHED_SIGNATURE
    0xfade0b01, // CSMAGIC_BLOBWRAPPER
    0xfade0b02, // CSMAGIC_EMBEDDED_SIGNATURE_OLD
    0xfade7171, // CSMAGIC_EMBEDDED_ENTITLEMENTS
    0xfade7172, // CSMAGIC_EMBEDDED_DER_ENTITLEMENTS
  ]);
  const blobs = [];
  const codeDirectories = [];
  const ranges = [];
  const seenTypes = new Set();
  let hasUnsupportedBlobMagic = false;
  for (let index = 0; index < count; index++) {
    const entry = 12 + index * 8;
    const type = view.getUint32(entry, false);
    if (seenTypes.has(type)) return malformedSignature('blob-type-duplicate', { magic, provenance, blobIndex: index, type });
    seenTypes.add(type);
    const relativeOffset = view.getUint32(entry + 4, false);
    if (relativeOffset < indexEnd || relativeOffset > length - 8) return malformedSignature('blob-offset-invalid', { magic, provenance, blobIndex: index });
    const blobOffset = relativeOffset;
    const blobMagic = view.getUint32(blobOffset, false);
    const blobLength = view.getUint32(blobOffset + 4, false);
    if (blobLength < 8 || blobLength > length - relativeOffset) return malformedSignature('blob-length-invalid', { magic, provenance, blobIndex: index });
    const range = { start: relativeOffset, end: relativeOffset + blobLength, index };
    if (ranges.some((other) => range.start < other.end && other.start < range.end)) return malformedSignature('blob-ranges-overlap', { magic, provenance, blobIndex: index });
    ranges.push(range);
    const blob = { index, type, offset: relativeOffset, magic: blobMagic, length: blobLength, provenance: { indexOffset: containerOffset + BigInt(dataOffset + entry), blobOffset: containerOffset + BigInt(dataOffset + blobOffset) } };
    blobs.push(blob);
    if (!KNOWN_BLOB_MAGICS.has(blobMagic)) {
      hasUnsupportedBlobMagic = true;
      continue;
    }
    if (blobMagic !== CSMAGIC_CODEDIRECTORY) continue;
    if (blobLength < 44) return malformedSignature('code-directory-truncated', { magic, provenance, blobIndex: index });
    const version = view.getUint32(blobOffset + 8, false);
    const flags = view.getUint32(blobOffset + 12, false);
    const hashOffset = view.getUint32(blobOffset + 16, false);
    const identifierOffset = view.getUint32(blobOffset + 20, false);
    const specialSlotCount = view.getUint32(blobOffset + 24, false);
    const codeSlotCount = view.getUint32(blobOffset + 28, false);
    const codeLimit32 = view.getUint32(blobOffset + 32, false);
    const hashSize = view.getUint8(blobOffset + 36);
    const hashType = view.getUint8(blobOffset + 37);
    const platform = view.getUint8(blobOffset + 38);
    const pageSizeLog2 = view.getUint8(blobOffset + 39);
    const spare2 = view.getUint32(blobOffset + 40, false);
    if (!CODE_DIRECTORY_VERSIONS.includes(version)) {
      return signatureResult('unsupported', { complete: false, reasons: ['unsupported-code-directory-version'], magic, length, count, blobs, codeDirectories, provenance });
    }
    const versionedMinimum = version >= 0x20600 ? 108
      : version >= 0x20500 ? 96
        : version >= 0x20400 ? 88
          : version >= 0x20300 ? 64
            : version >= 0x20200 ? 52
              : version >= 0x20100 ? 48
                : 44;
    if (blobLength < versionedMinimum) return malformedSignature('code-directory-versioned-fields-truncated', { magic, provenance, blobIndex: index });
    if (spare2 !== 0) return malformedSignature('code-directory-spare2-nonzero', { magic, provenance, blobIndex: index });
    const scatterOffset = version >= 0x20100 ? view.getUint32(blobOffset + 44, false) : 0;
    const teamOffset = version >= 0x20200 ? view.getUint32(blobOffset + 48, false) : 0;
    const spare3 = version >= 0x20300 ? view.getUint32(blobOffset + 52, false) : 0;
    if (spare3 !== 0) return malformedSignature('code-directory-spare3-nonzero', { magic, provenance, blobIndex: index });
    const codeLimit64 = version >= 0x20300 ? view.getBigUint64(blobOffset + 56, false) : 0n;
    const codeLimit = codeLimit64 !== 0n ? codeLimit64 : BigInt(codeLimit32);
    if (!CODE_DIRECTORY_HASH_TYPES.has(hashType)) {
      return signatureResult('unsupported', { complete: false, reasons: ['unsupported-code-directory-hash-type'], magic, length, count, blobs, codeDirectories, provenance });
    }
    if (hashSize !== CODE_DIRECTORY_HASH_TYPES.get(hashType) || pageSizeLog2 > 31) {
      return malformedSignature('code-directory-hash-shape-invalid', { magic, provenance, blobIndex: index });
    }
    const codeHashBytes = codeSlotCount * hashSize;
    const specialHashBytes = specialSlotCount * hashSize;
    if (!Number.isSafeInteger(codeHashBytes) || !Number.isSafeInteger(specialHashBytes)
      || hashOffset < versionedMinimum + specialHashBytes || hashOffset > blobLength || codeHashBytes > blobLength - hashOffset) {
      return malformedSignature('code-directory-hash-range-invalid', { magic, provenance, blobIndex: index });
    }
    const pageSize = pageSizeLog2 === 0 ? null : 1n << BigInt(pageSizeLog2);
    const expectedCodeSlots = codeLimit === 0n ? 0n : pageSize == null ? 1n : (codeLimit + pageSize - 1n) / pageSize;
    if (BigInt(codeSlotCount) !== expectedCodeSlots) return malformedSignature('code-directory-slot-count-invalid', { magic, provenance, blobIndex: index });
    if (dataOffset > 0 && codeLimit > BigInt(dataOffset)) return malformedSignature('code-directory-limit-crosses-signature', { magic, provenance, blobIndex: index });
    const identifier = readCString(bytes, blobOffset + identifierOffset, blobOffset + blobLength);
    if (identifierOffset < versionedMinimum || identifier == null) return malformedSignature('code-directory-identifier-invalid', { magic, provenance, blobIndex: index });
    if (scatterOffset !== 0) {
      if (scatterOffset < versionedMinimum || scatterOffset > blobLength - 24) return malformedSignature('code-directory-scatter-range-invalid', { magic, provenance, blobIndex: index });
      let scatterCursor = scatterOffset;
      let terminated = false;
      for (let entryIndex = 0; entryIndex < 4096 && scatterCursor <= blobLength - 24; entryIndex++, scatterCursor += 24) {
        const entryCount = view.getUint32(blobOffset + scatterCursor, false);
        const scatterSpare = view.getBigUint64(blobOffset + scatterCursor + 16, false);
        if (scatterSpare !== 0n) return malformedSignature('code-directory-scatter-spare-nonzero', { magic, provenance, blobIndex: index });
        if (entryCount === 0) { terminated = true; break; }
      }
      if (!terminated) return malformedSignature('code-directory-scatter-unterminated', { magic, provenance, blobIndex: index });
    }
    const team = teamOffset === 0 ? null : readCString(bytes, blobOffset + teamOffset, blobOffset + blobLength);
    if (teamOffset !== 0 && (teamOffset < versionedMinimum || team == null)) return malformedSignature('code-directory-team-invalid', { magic, provenance, blobIndex: index });
    const preEncryptOffset = version >= 0x20500 ? view.getUint32(blobOffset + 92, false) : 0;
    if (preEncryptOffset !== 0 && (preEncryptOffset < versionedMinimum || preEncryptOffset > blobLength || codeHashBytes > blobLength - preEncryptOffset)) {
      return malformedSignature('code-directory-pre-encrypt-range-invalid', { magic, provenance, blobIndex: index });
    }
    const linkageHashType = version >= 0x20600 ? view.getUint8(blobOffset + 96) : 0;
    const linkageOffset = version >= 0x20600 ? view.getUint32(blobOffset + 100, false) : 0;
    const linkageSize = version >= 0x20600 ? view.getUint32(blobOffset + 104, false) : 0;
    if ((linkageOffset === 0) !== (linkageSize === 0)
      || (linkageSize !== 0 && (!CODE_DIRECTORY_HASH_TYPES.has(linkageHashType)
        || linkageOffset < versionedMinimum || linkageOffset > blobLength || linkageSize > blobLength - linkageOffset))) {
      return malformedSignature('code-directory-linkage-range-invalid', { magic, provenance, blobIndex: index });
    }
    codeDirectories.push({
      blobIndex: index,
      version,
      flags,
      hashOffset,
      identifierOffset,
      identifier,
      specialSlotCount,
      codeSlotCount,
      codeLimit,
      codeLimit32: BigInt(codeLimit32),
      codeLimit64,
      hashSize,
      hashType,
      platform,
      pageSizeLog2,
      scatterOffset,
      teamOffset,
      team,
      preEncryptOffset,
      linkageHashType,
      linkageOffset,
      linkageSize,
      provenance: { blobOffset: containerOffset + BigInt(dataOffset + blobOffset), directoryOffset: containerOffset + BigInt(dataOffset + blobOffset) },
    });
  }
  if (hasUnsupportedBlobMagic) return signatureResult('unsupported', { complete: false, reasons: ['unsupported-blob-magic'], magic, length, count, blobs, codeDirectories, provenance });
  const entitlements = decodeEntitlements(bytes, blobs);
  const structure = { magic, length, count, blobs, codeDirectories, provenance, entitlements };
  if (!codeDirectories.length) return signatureResult('unsupported', { complete: false, reasons: ['code-directory-missing'], ...structure });
  return signatureResult('structurally-valid', structure);
}

/**
 * @param {Uint8Array} left
 * @param {Uint8Array} right
 */
function sameBytes(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}

/** @param {any} value */
function mutationBytes(value) {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)) return Uint8Array.from(value);
  return undefined;
}

/** @param {any} value */
function strictMutationSize(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Classify mutation consequences without validating or fabricating a signature.
 * @param {any} signature
 * @param {any} [mutations]
 */
export function assessAppleSigningImpact(signature, mutations = []) {
  if (!signature || signature.status === 'absent') return deepFreeze({ state: 'unsigned', validity: 'unknown', requiresAuthoritativeValidation: false, coveredMutations: [] });
  if (signature.status !== 'structurally-valid') return deepFreeze({ state: 'blocked-signature-structure-unknown', validity: 'unknown', requiresAuthoritativeValidation: true, coveredMutations: [] });
  if (!Array.isArray(mutations)) return deepFreeze({ state: 'blocked-mutation-list-invalid', validity: 'unknown', requiresAuthoritativeValidation: true, coveredMutations: [] });
  const limits = signature.codeDirectories.map((/** @type {any} */ directory) => BigInt(directory.codeLimit));
  const coveredMutations = [];
  for (let index = 0; index < mutations.length; index++) {
    const mutation = mutations[index];
    let offset;
    try { offset = strictOffsetBigInt(mutation?.offset, 'mutation-offset-invalid'); }
    catch { return deepFreeze({ state: 'blocked-mutation-range-invalid', validity: 'unknown', requiresAuthoritativeValidation: true, coveredMutations: [] }); }
    if (offset < 0n) return deepFreeze({ state: 'blocked-mutation-range-invalid', validity: 'unknown', requiresAuthoritativeValidation: true, coveredMutations: [] });
    const before = mutationBytes(mutation?.before);
    const after = mutationBytes(mutation?.after);
    if (before === undefined || after === undefined) return deepFreeze({ state: 'blocked-mutation-bytes-invalid', validity: 'unknown', requiresAuthoritativeValidation: true, coveredMutations: [] });
    if (before && after && sameBytes(before, after)) continue;
    const explicitSize = mutation?.size == null ? null : strictMutationSize(mutation.size);
    if (mutation?.size != null && explicitSize == null) return deepFreeze({ state: 'blocked-mutation-range-invalid', validity: 'unknown', requiresAuthoritativeValidation: true, coveredMutations: [] });
    const size = explicitSize == null ? Math.max(before?.length ?? 0, after?.length ?? 0) : explicitSize;
    if (!Number.isSafeInteger(size) || size < 0 || (size === 0 && !(before || after))) return deepFreeze({ state: 'blocked-mutation-range-invalid', validity: 'unknown', requiresAuthoritativeValidation: true, coveredMutations: [] });
    const end = offset + BigInt(Math.max(1, size));
    const directories = limits.flatMap((/** @type {bigint} */ limit, /** @type {number} */ directoryIndex) => offset < limit && end > 0n ? [directoryIndex] : []);
    if (directories.length) coveredMutations.push({ mutationIndex: index, offset, size, codeDirectories: directories });
  }
  const changedMutationCount = mutations.filter((mutation) => {
    const before = mutationBytes(mutation?.before);
    const after = mutationBytes(mutation?.after);
    return !(before && after && sameBytes(before, after));
  }).length;
  return deepFreeze({
    state: coveredMutations.length
      ? 'invalidated-requires-resigning'
      : changedMutationCount
        ? 'authoritative-revalidation-required'
        : 'unchanged-signature-validity-unknown',
    validity: 'unknown',
    requiresAuthoritativeValidation: true,
    coveredMutations,
  });
}
