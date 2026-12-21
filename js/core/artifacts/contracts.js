import { normalizeDependencyScope } from './dependencies.js';
import {
  createArtifactId,
  deepFreeze,
  jsonSafe,
  stableDigest,
  stableDigestBytes,
  stableStringify,
} from '../identity/index.js';

export const ARTIFACT_CONTRACT_VERSION = 'hex-artifact-contract-v1';
export const ARTIFACT_RECORD_SCHEMA_VERSION = 1;
export const SCOPED_ARTIFACT_RECORD_SCHEMA_VERSION = 2;
export const ARTIFACT_STORE_VERSION = 'hex-artifact-store-v1';
export const ARTIFACT_PAYLOAD_ENCODING = 'canonical-json-v1';
export const ARTIFACT_NOT_APPLICABLE_VERSION = 'n/a';

const COMPLETENESS = new Set(['complete', 'bounded', 'partial', 'truncated', 'unsupported']);
const CANONICAL_ARTIFACT_DESCRIPTORS = new WeakSet();
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal:true });

export class ArtifactError extends Error {
  constructor(code, message = code, detail = null) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
    this.detail = detail;
  }
}
export class ArtifactCorruptionError extends ArtifactError { constructor(code, message = code, detail = null) { super(code, message, detail); this.name = 'ArtifactCorruptionError'; } }
export class ArtifactStorageError extends ArtifactError { constructor(code, message = code, detail = null) { super(code, message, detail); this.name = 'ArtifactStorageError'; } }
export class ArtifactUnsupportedError extends ArtifactError { constructor(code = 'artifact-storage-unsupported', message = code, detail = null) { super(code, message, detail); this.name = 'ArtifactUnsupportedError'; } }

function required(value, code) {
  if (typeof value !== 'string') throw new ArtifactError(code);
  const text = value.trim();
  if (!text) throw new ArtifactError(code);
  return text;
}
function optional(value) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new ArtifactError('artifact-optional-id-invalid');
  const text = value.trim();
  if (!text) throw new ArtifactError('artifact-optional-id-invalid');
  return text;
}
function version(value, relevant = true) { if (!relevant) return ARTIFACT_NOT_APPLICABLE_VERSION; return required(value, 'artifact-version-required'); }
function sortedStrings(values, code) {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new ArtifactError(code);
  const normalized = values.map((value) => {
    if (typeof value !== 'string') throw new ArtifactError(code);
    const text = value.trim();
    if (!text) throw new ArtifactError(code);
    return text;
  });
  return [...new Set(normalized)].sort();
}

const RESERVED_TAGS = Object.freeze(['$map', '$set', '$bigint', '$date', '$bytes', '$typedBytes']);
function escapeKey(key) { return key.startsWith('$') ? `$${key}` : key; }

function compareCanonicalText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalArtifactKeyValue(value, seen = new WeakSet()) {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ArtifactError('artifact-key-invalid-number', 'Artifact key values must be finite numbers');
    return value;
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    throw new ArtifactError('artifact-key-invalid-type', `Artifact key values must be JSON-serializable, received ${typeof value}`);
  }
  if (ArrayBuffer.isView(value)) {
    return {
      $typedBytes: {
        type: value.constructor.name,
        bytes: Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
      },
    };
  }
  if (value instanceof ArrayBuffer) return { $bytes: Array.from(new Uint8Array(value)) };
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new ArtifactError('artifact-key-invalid-date', 'Artifact key Date must be valid');
    return { $date: value.toISOString() };
  }
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) throw new ArtifactError('artifact-key-cyclic-value');
  seen.add(value);
  let out;
  if (value instanceof Map) {
    out = [...value.entries()].map(([key, entryValue]) => [canonicalArtifactKeyValue(key, seen), canonicalArtifactKeyValue(entryValue, seen)]);
    out.sort((a, b) => compareCanonicalText(stableStringify(a[0]), stableStringify(b[0])) || compareCanonicalText(stableStringify(a[1]), stableStringify(b[1])));
    out = { $map: out };
  } else if (value instanceof Set) {
    const values = [...value].map((entry) => canonicalArtifactKeyValue(entry, seen));
    values.sort((a, b) => compareCanonicalText(stableStringify(a), stableStringify(b)));
    out = { $set: values };
  } else if (Array.isArray(value)) {
    out = value.map((entry) => canonicalArtifactKeyValue(entry, seen));
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new ArtifactError('artifact-key-unsupported-object');
    }
    out = {};
    for (const key of Object.keys(value).sort()) {
      Object.defineProperty(out, escapeKey(key), {
        value: canonicalArtifactKeyValue(value[key], seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  seen.delete(value);
  return out;
}

export function canonicalConfigHash(config = {}) { return stableDigest(canonicalArtifactKeyValue(config)); }

export function createArtifactDescriptor(input = {}) {
  const relevance = input.relevance || {};
  const versions = input.versions || {};
  const config = canonicalArtifactKeyValue(input.config ?? {});
  const keyExtras = canonicalArtifactKeyValue(input.keyExtras ?? {});
  const upstreamArtifactIds = sortedStrings(input.upstreamArtifactIds ?? input.inputArtifactIds ?? [], 'artifact-upstream-ids-invalid');
  const dependencyScope = input.dependencyScope == null ? null : normalizeDependencyScope(input.dependencyScope);
  if (dependencyScope?.positiveArtifactIds.some((id) => !upstreamArtifactIds.includes(id))) throw new ArtifactError('artifact-dependency-upstream-missing');
  const canonicalConfig = stableDigest(config);
  const keyMaterialHash = stableDigest({ config, keyExtras, ...(dependencyScope ? { dependencyScope } : {}) });
  // Snapshot identity fields once so descriptor and artifactId material cannot diverge.
  const artifactKind = required(input.artifactKind ?? input.kind, 'artifact-kind-required');
  const descriptor = {
    contractVersion: ARTIFACT_CONTRACT_VERSION,
    binaryId: required(input.binaryId, 'artifact-binary-id-required'),
    sliceId: optional(input.sliceId),
    entityId: optional(input.entityId),
    artifactKind,
    producerId: required(input.producerId ?? input.passId, 'artifact-producer-id-required'),
    producerVersion: required(input.producerVersion ?? input.passVersion ?? '1', 'artifact-producer-version-required'),
    versions: {
      loader: version(versions.loader ?? input.loaderVersion, relevance.loader !== false),
      architectureSemantic: version(versions.architectureSemantic ?? input.architectureSemanticVersion, relevance.architectureSemantic !== false),
      abiSemantic: version(versions.abiSemantic ?? input.abiSemanticVersion, relevance.abiSemantic !== false),
      semanticSchema: version(versions.semanticSchema ?? input.semanticSchemaVersion, relevance.semanticSchema !== false),
      platform: version(versions.platform ?? input.platformVersion, relevance.platform === true),
      runtime: version(versions.runtime ?? input.runtimeVersion, relevance.runtime === true),
      plugin: version(versions.plugin ?? input.pluginVersion, relevance.plugin === true),
      provider: version(versions.provider ?? input.providerVersion, relevance.provider === true),
    },
    runtimeSnapshotId: relevance.runtimeSnapshot === true ? required(input.runtimeSnapshotId, 'artifact-runtime-snapshot-required') : null,
    canonicalConfigHash:canonicalConfig,
    keyMaterialHash,
    upstreamArtifactIds,
    originRefs:sortedStrings(input.originRefs ?? [], 'artifact-origin-refs-invalid'),
    ...(dependencyScope ? { dependencyScope } : {}),
  };
  const optionsHash = stableDigest({
    artifactContractVersion:ARTIFACT_CONTRACT_VERSION,
    artifactKind,
    configHash:canonicalConfig,
    keyExtrasHash:stableDigest(keyExtras),
    platformVersion:descriptor.versions.platform,
    runtimeVersion:descriptor.versions.runtime,
    pluginVersion:descriptor.versions.plugin,
    providerVersion:descriptor.versions.provider,
    runtimeSnapshotId:descriptor.runtimeSnapshotId,
    ...(dependencyScope ? { dependencyScope } : {}),
  });
  descriptor.artifactId = createArtifactId({
    binaryId:descriptor.binaryId,
    sliceId:descriptor.sliceId,
    loaderVersion:descriptor.versions.loader,
    architectureSemanticVersion:descriptor.versions.architectureSemantic,
    abiSemanticVersion:descriptor.versions.abiSemantic,
    semanticSchemaVersion:descriptor.versions.semanticSchema,
    entityId:descriptor.entityId,
    passId:descriptor.producerId,
    passVersion:descriptor.producerVersion,
    optionsHash,
    inputArtifactIds:upstreamArtifactIds,
  });
  if (upstreamArtifactIds.includes(descriptor.artifactId)) throw new ArtifactError('artifact-self-dependency');
  // #8808: persist the artifact-key `optionsHash` on the descriptor so a record
  // created from it can be identity-reauthenticated on a fresh store. Without
  // this material the storage envelope was the sole "proof" of upstream
  // identity, and a party able to mutate a row could also recompute its
  // self-consistent checksum; recomputing the artifactId from durable record
  // material is the only proof that does not collapse to a rehash.
  descriptor.optionsHash = optionsHash;
  const frozen = deepFreeze(descriptor);
  CANONICAL_ARTIFACT_DESCRIPTORS.add(frozen);
  return frozen;
}

export function assertCanonicalArtifactDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || !CANONICAL_ARTIFACT_DESCRIPTORS.has(descriptor)) {
    throw new ArtifactError('artifact-descriptor-noncanonical');
  }
  return descriptor;
}

// #8738: `jsonSafe` boxes every ArrayBufferView / ArrayBuffer into a JS number
// array before canonical JSON text is produced, so a 30 MiB typed result transiently
// materializes per-byte arrays, decimal copies of the whole list, and a re-boxed
// checksum input — hundreds of MiB of uncharged memory per payload. The helpers
// below keep the EXACT canonical text (and therefore artifact identity) byte-for-byte
// while never materializing the boxed list: large views are replaced by a unique
// collision-checked marker, the marker-containing normalized text is produced by the
// unchanged shared `stableStringify` pipeline, and each marker fragment is spliced
// out and re-emitted as chunk-streamed decimal bytes written straight into a bounded
// buffer. Anything the conservative scan below rejects (cycles, getters, exotic
// prototypes, huge plain arrays) keeps falling through to the legacy path unchanged.
const STREAMED_VIEW_MIN_BYTES = 64 * 1024;
const VIEW_CHUNK_BYTES = 8 * 1024;
const VIEW_REF_FIELD = 'hexArtifactViewRef';
const BYTE_DECIMAL_PREFIXES = Object.freeze(Array.from({ length:256 }, (_, byte) => `${byte},`));

function randomViewToken(index) {
  if (typeof globalThis.crypto?.getRandomValues !== 'function') return null;
  const noise = [...globalThis.crypto.getRandomValues(new Uint32Array(2))].map((x) => x.toString(16).padStart(8, '0')).join('');
  return `${index}-${noise}`;
}

function isArrayIndexKey(key) {
  const len = key.length;
  if (len === 0 || len > 10) return false;
  const c0 = key.charCodeAt(0);
  if (c0 < 0x30 || c0 > 0x39) return false;
  if (c0 === 0x30) return len === 1;
  let n = c0 - 0x30;
  for (let i = 1; i < len; i += 1) {
    const c = key.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return false;
    n = n * 10 + (c - 0x30);
  }
  return n < 0xffffffff;
}

function canonicalJsonKeys(value) {
  const keys = Object.keys(value);
  const len = keys.length;
  if (len <= 1) return keys;
  const indexKeys = [];
  const otherKeys = [];
  for (let i = 0; i < len; i += 1) {
    const k = keys[i];
    if (isArrayIndexKey(k)) indexKeys.push(k);
    else otherKeys.push(k);
  }
  indexKeys.sort((a, b) => Number(a) - Number(b));
  otherKeys.sort();
  return [...indexKeys, ...otherKeys];
}

function payloadViewSlice(value) {
  if (value instanceof Uint8Array) return value;
  try { return new Uint8Array(value.buffer, value.byteOffset, value.byteLength); }
  catch { return null; }
}

function scanForStreamedViews(rootValue, refs, seen, initialSorted) {
  // `sorted` marks a Map key/value or Set member whose normalized text feeds a
  // content sort: replacing a view there with a random marker token would change
  // the canonical ordering, so large views in sorted positions abort the splice.
  // Use an explicit stack rather than recursion so large plain arrays
  // (length >= 65536) and deep trees stay safe without disabling #8738 splicing.
  const stack = [[rootValue, initialSorted]];
  while (stack.length > 0) {
    const [value, sorted] = stack.pop();
    if (value === null || typeof value !== 'object') continue;
    if (value instanceof Date) continue;
    if (seen.has(value)) return false;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      if (sorted) return false;
      const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : payloadViewSlice(value);
      if (bytes === null || !Number.isSafeInteger(bytes.byteLength) || bytes.byteLength < 0) return false;
      if (bytes.byteLength >= STREAMED_VIEW_MIN_BYTES) refs.push(bytes);
      continue;
    }
    seen.add(value);
    if (value instanceof Map) {
      const entries = [...value.entries()];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [key, entry] = entries[i];
        if (entry !== null && typeof entry === 'object') stack.push([entry, true]);
        if (key !== null && typeof key === 'object') stack.push([key, true]);
      }
      continue;
    }
    if (value instanceof Set) {
      const entries = [...value.values()];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (entry !== null && typeof entry === 'object') stack.push([entry, true]);
      }
      continue;
    }
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        if (Object.hasOwn(value, index)) {
          const entry = value[index];
          if (entry !== null && typeof entry === 'object') stack.push([entry, sorted]);
        }
      }
      continue;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    const keys = canonicalJsonKeys(value);
    const values = new Array(keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, keys[i]);
      if (!descriptor || !('value' in descriptor)) return false;
      values[i] = descriptor.value;
    }
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const entry = values[i];
      if (entry !== null && typeof entry === 'object') stack.push([entry, sorted]);
    }
  }
  return true;
}

function insertViewMarkers(value, tokens, slot) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : payloadViewSlice(value);
    if (bytes !== null && bytes.byteLength >= STREAMED_VIEW_MIN_BYTES) {
      const index = slot.next;
      slot.next += 1;
      return { [VIEW_REF_FIELD]: tokens[index] };
    }
    return value;
  }
  if (value instanceof Map) {
    return new Map([...value].map(([key, entry]) => [
      insertViewMarkers(key, tokens, slot),
      insertViewMarkers(entry, tokens, slot),
    ]));
  }
  if (value instanceof Set) return new Set([...value].map((entry) => insertViewMarkers(entry, tokens, slot)));
  if (Array.isArray(value)) return value.map((entry) => insertViewMarkers(entry, tokens, slot));
  const out = {};
  for (const key of canonicalJsonKeys(value)) {
    Object.defineProperty(out, key, {
      value: insertViewMarkers(value[key], tokens, slot),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function writeViewByteDecimalText(bytes, writeText) {
  const last = bytes.length - 1;
  if (last < 0) return;
  for (let start = 0; start <= last; start += VIEW_CHUNK_BYTES) {
    const end = Math.min(start + VIEW_CHUNK_BYTES - 1, last);
    let text = '';
    for (let index = start; index <= end; index += 1) text += BYTE_DECIMAL_PREFIXES[bytes[index]];
    if (end === last) text = text.slice(0, -1);
    writeText(text);
  }
}

function splicedArtifactPayloadBytes(payload) {
  const refs = [];
  if (!scanForStreamedViews(payload, refs, new WeakSet(), false)) return null;
  if (refs.length === 0) return null;
  const tokens = [];
  for (let index = 0; index < refs.length; index += 1) {
    const token = randomViewToken(index);
    if (token === null) return null;
    tokens.push(token);
  }
  let baseText;
  try { baseText = stableStringify(insertViewMarkers(payload, tokens, { next:0 })); }
  catch { return null; }
  let viewTotal = 0;
  for (const bytes of refs) viewTotal += bytes.byteLength;
  let buffer;
  try { buffer = new Uint8Array(baseText.length * 3 + viewTotal * 4 + tokens.join('').length * 4 + refs.length * 32 + 64); }
  catch { return null; }
  let offset = 0;
  let failed = false;
  let rest = baseText;
  const writeText = (text) => {
    if (failed || !text) return;
    const { read, written } = encoder.encodeInto(text, buffer.subarray(offset));
    if (read !== text.length) { failed = true; return; }
    offset += written;
  };
  for (let index = 0; index < refs.length; index += 1) {
    const fragment = `{\"${VIEW_REF_FIELD}\":\"${tokens[index]}\"}`;
    const position = rest.indexOf(fragment);
    if (position < 0 || rest.indexOf(fragment, position + fragment.length) >= 0) return null;
    writeText(rest.slice(0, position));
    writeText('[');
    writeViewByteDecimalText(refs[index], writeText);
    writeText(']');
    if (failed) return null;
    rest = rest.slice(position + fragment.length);
  }
  writeText(rest);
  if (failed) return null;
  // Return an exact-extent VIEW of the staging buffer. Copying would transiently
  // double the payload's canonical bytes, which is exactly the amplification
  // #8738 exists to remove; the slack tail is unreachable garbage for holders.
  return buffer.subarray(0, offset);
}

export function encodeArtifactPayload(payload) {
  const spliced = splicedArtifactPayloadBytes(payload);
  if (spliced !== null) return spliced;
  return encoder.encode(stableStringify(payload));
}
export function decodeArtifactPayload(bytes) {
  const view = normalizeArtifactPayloadBytes(bytes);
  try { return JSON.parse(decoder.decode(view)); }
  catch (error) { throw new ArtifactCorruptionError('artifact-payload-malformed', 'Artifact payload is not valid canonical JSON', { cause:String(error) }); }
}
export function artifactPayloadChecksum(bytes) {
  const view = normalizeArtifactPayloadBytes(bytes);
  return stableDigestBytes(view);
}

function sameBytes(a, b) {
  if (a === b) return true;
  const length = a.byteLength;
  if (length !== b.byteLength) return false;
  let i = 0;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const words = Math.floor(length / 4);
    const wa = new Uint32Array(a.buffer, a.byteOffset, words);
    const wb = new Uint32Array(b.buffer, b.byteOffset, words);
    for (let w = 0; w < words; w++) if (wa[w] !== wb[w]) return false;
    i = words * 4;
  }
  for (; i < length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Checksum-reuse tokens. Only createArtifactRecordWithChecksumReuse() issues
// them, right where the record checksum is computed, and each one holds a
// private copy of the exact bytes that checksum was computed from. Any other
// value passed as `known` (for example a caller-built `{ bytes, checksum }`)
// is ignored and the digest is computed, so no caller can vouch for a
// checksum it did not get from this module.
const ISSUED_CHECKSUM_REUSE = new WeakMap();

function issueChecksumReuse(bytes, checksum) {
  const token = Object.freeze({});
  ISSUED_CHECKSUM_REUSE.set(token, { bytes, checksum });
  return token;
}

/**
 * The checksum of `bytes`, reusing the checksum held by `known` when `known`
 * is a token issued by createArtifactRecordWithChecksumReuse() and its private
 * byte copy equals `bytes`. A byte comparison then gives the same answer as
 * recomputing the digest, far cheaper. Anything else digests as usual.
 */
export function artifactPayloadChecksumReusing(bytes, known) {
  const view = normalizeArtifactPayloadBytes(bytes);
  const issued = known && typeof known === 'object' ? ISSUED_CHECKSUM_REUSE.get(known) : undefined;
  if (issued && sameBytes(view, issued.bytes)) return issued.checksum;
  return stableDigestBytes(view);
}

export function normalizeArtifactPayloadBytes(value, { allowMissing = false } = {}) {
  if (value == null) {
    if (allowMissing) return new Uint8Array(0);
    throw new ArtifactError('artifact-payload-bytes-invalid', 'Artifact payload bytes must be a byte container');
  }
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new ArtifactError('artifact-payload-bytes-invalid', 'Artifact payload bytes must be a Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function buildArtifactRecord(descriptor, bytes, metadata, payloadChecksum) {
  const completeness = metadata.completeness ?? 'complete';
  if (!COMPLETENESS.has(completeness)) throw new ArtifactError('artifact-completeness-invalid');
  return deepFreeze({
    recordSchemaVersion:descriptor.dependencyScope ? SCOPED_ARTIFACT_RECORD_SCHEMA_VERSION : ARTIFACT_RECORD_SCHEMA_VERSION,
    artifactContractVersion:ARTIFACT_CONTRACT_VERSION,
    artifactId:descriptor.artifactId,
    artifactKind:descriptor.artifactKind,
    producerId:descriptor.producerId,
    producerVersion:descriptor.producerVersion,
    versions:descriptor.versions,
    canonicalConfigHash:descriptor.canonicalConfigHash,
    upstreamArtifactIds:descriptor.upstreamArtifactIds,
    binaryId:descriptor.binaryId,
    sliceId:descriptor.sliceId,
    entityId:descriptor.entityId,
    runtimeSnapshotId:descriptor.runtimeSnapshotId,
    originRefs:descriptor.originRefs,
    optionsHash:descriptor.optionsHash,
    ...(descriptor.dependencyScope ? { dependencyScope:descriptor.dependencyScope } : {}),
    payloadEncoding:ARTIFACT_PAYLOAD_ENCODING,
    payloadEncodingVersion:1,
    payloadChecksum,
    payloadSize:bytes.byteLength,
    completeness,
    creation:jsonSafe(metadata.creation ?? {}),
  });
}

export function createArtifactRecord(descriptor, payloadBytes, metadata = {}) {
  assertCanonicalArtifactDescriptor(descriptor);
  const bytes = normalizeArtifactPayloadBytes(payloadBytes);
  return buildArtifactRecord(descriptor, bytes, metadata, artifactPayloadChecksum(bytes));
}

/**
 * createArtifactRecord() plus a checksum-reuse token for the record's payload
 * checksum (see artifactPayloadChecksumReusing). The token is issued here,
 * where the checksum is computed, and keeps its own copy of the bytes, so a
 * later change to `payloadBytes` cannot make it vouch for other bytes.
 */
export function createArtifactRecordWithChecksumReuse(descriptor, payloadBytes, metadata = {}) {
  assertCanonicalArtifactDescriptor(descriptor);
  // #10108 (publish-checksum-reuse.test.mjs): Buffer.slice() aliases
  // the source and metadata getters can change it. Hash and retain the
  // same private snapshot before reading metadata, with one copy total.
  const bytes = new Uint8Array(normalizeArtifactPayloadBytes(payloadBytes));
  const checksum = artifactPayloadChecksum(bytes);
  const record = buildArtifactRecord(descriptor, bytes, metadata, checksum);
  return { record, checksumReuse:issueChecksumReuse(bytes, checksum) };
}

export function validateArtifactRecord(record, payloadBytes, expected = {}) {
  if (!record || typeof record !== 'object') throw new ArtifactCorruptionError('artifact-record-malformed');
  if (record.recordSchemaVersion !== (Object.hasOwn(record, 'dependencyScope') ? SCOPED_ARTIFACT_RECORD_SCHEMA_VERSION : ARTIFACT_RECORD_SCHEMA_VERSION)) throw new ArtifactCorruptionError('artifact-record-schema-mismatch');
  if (record.artifactContractVersion !== ARTIFACT_CONTRACT_VERSION) throw new ArtifactCorruptionError('artifact-contract-version-mismatch');
  if (!record.artifactId || !record.producerId || !record.producerVersion) throw new ArtifactCorruptionError('artifact-record-required-field-missing');
  if (record.payloadEncoding !== ARTIFACT_PAYLOAD_ENCODING || record.payloadEncodingVersion !== 1) throw new ArtifactCorruptionError('artifact-payload-encoding-unsupported');
  if (!COMPLETENESS.has(record.completeness)) throw new ArtifactCorruptionError('artifact-completeness-invalid');
  if (record.completeness !== 'complete' && expected.allowIncomplete !== true) throw new ArtifactCorruptionError('artifact-incomplete');
  let bytes;
  try { bytes = normalizeArtifactPayloadBytes(payloadBytes, { allowMissing:true }); }
  catch (error) { throw new ArtifactCorruptionError('artifact-payload-malformed', 'Artifact payload bytes must be a byte container', { cause:String(error) }); }
  if (bytes.byteLength !== record.payloadSize) throw new ArtifactCorruptionError('artifact-payload-truncated');
  if (artifactPayloadChecksumReusing(bytes, expected.knownPayloadChecksum) !== record.payloadChecksum) throw new ArtifactCorruptionError('artifact-payload-checksum-mismatch');
  if (expected.artifactId && record.artifactId !== expected.artifactId) throw new ArtifactCorruptionError('artifact-id-mismatch');
  if (expected.producerVersion && record.producerVersion !== expected.producerVersion) throw new ArtifactCorruptionError('artifact-producer-version-mismatch');
  if (expected.semanticSchemaVersion && record.versions?.semanticSchema !== expected.semanticSchemaVersion) throw new ArtifactCorruptionError('artifact-semantic-schema-mismatch');
  return true;
}
export function canonicalSerializeArtifactRecord(record) { return stableStringify(record); }
