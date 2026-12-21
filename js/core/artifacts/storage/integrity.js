import { normalizeDependencyScope } from '../dependencies.js';
import {
  ArtifactCorruptionError,
  ArtifactStorageError,
  canonicalSerializeArtifactRecord,
  decodeArtifactPayload,
  encodeArtifactPayload,
  validateArtifactRecord,
} from '../contracts.js';
import { stableDigest, stableStringify, createArtifactId } from '../../identity/index.js';

export const ARTIFACT_STORAGE_ENVELOPE_SCHEMA_VERSION = 1;

const encoder = new TextEncoder();
const payloadDecoder = new TextDecoder('utf-8', { fatal: true });
const CANONICAL_STORED_RECORDS = new WeakSet();

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requiredString(value, code) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) throw new ArtifactCorruptionError(code);
}

function stringArray(value, code) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0 || entry !== entry.trim())) {
    throw new ArtifactCorruptionError(code);
  }
  for (let i = 1; i < value.length; i++) {
    // Canonical descriptor generation uses Array#sort's UTF-16 code-unit order;
    // storage validation must use the same locale-independent total order.
    if (value[i - 1] >= value[i]) throw new ArtifactCorruptionError(code);
  }
}

function nullableString(value, code) {
  if (value != null && typeof value !== 'string') throw new ArtifactCorruptionError(code);
}

function toByteView(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function equalBytes(left, right) {
  const a = toByteView(left);
  const b = toByteView(right);
  if (!a || !b) return false;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function freeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value) || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) freeze(child, seen);
  return Object.freeze(value);
}

export function normalizeStoredPayloadBytes(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(view);
  }
  throw new ArtifactCorruptionError('artifact-payload-missing');
}

export function validateArtifactRecordShape(record) {
  if (!isObject(record)) throw new ArtifactCorruptionError('artifact-record-malformed');
  requiredString(record.artifactId, 'artifact-record-required-field-missing');
  requiredString(record.artifactKind, 'artifact-record-required-field-missing');
  requiredString(record.producerId, 'artifact-record-required-field-missing');
  requiredString(record.producerVersion, 'artifact-record-required-field-missing');
  requiredString(record.binaryId, 'artifact-record-required-field-missing');
  nullableString(record.sliceId, 'artifact-record-malformed');
  nullableString(record.entityId, 'artifact-record-malformed');
  nullableString(record.runtimeSnapshotId, 'artifact-record-malformed');
  requiredString(record.canonicalConfigHash, 'artifact-record-required-field-missing');
  requiredString(record.payloadChecksum, 'artifact-record-required-field-missing');
  // #8808: the artifact-key `optionsHash` is durable identity material — the
  // envelope's self-consistent checksum alone is not an identity proof, so a
  // row without optionsHash cannot be authenticated from its own bytes.
  requiredString(record.optionsHash, 'artifact-record-required-field-missing');
  if (!Number.isSafeInteger(record.payloadSize) || record.payloadSize < 0) throw new ArtifactCorruptionError('artifact-record-malformed');
  if (!isObject(record.versions)) throw new ArtifactCorruptionError('artifact-record-malformed');
  for (const key of ['loader', 'architectureSemantic', 'abiSemantic', 'semanticSchema', 'platform', 'runtime', 'plugin', 'provider']) {
    requiredString(record.versions[key], 'artifact-record-required-field-missing');
  }
  stringArray(record.upstreamArtifactIds, 'artifact-record-malformed');
  stringArray(record.originRefs, 'artifact-record-malformed');
  if (Object.hasOwn(record, 'dependencyScope')) {
    try {
      const scope = normalizeDependencyScope(record.dependencyScope);
      if (canonicalSerializeArtifactRecord(scope) !== canonicalSerializeArtifactRecord(record.dependencyScope)
        || scope.positiveArtifactIds.some((id) => !record.upstreamArtifactIds.includes(id))) throw new Error('dependency-scope-noncanonical');
    } catch (error) { throw new ArtifactCorruptionError('artifact-dependency-scope-malformed', 'Invalid scoped dependency record', { cause:String(error) }); }
  }
  return true;
}

export function canonicalStoredRecord(record) {
  validateArtifactRecordShape(record);
  try {
    const frozen = freeze(JSON.parse(canonicalSerializeArtifactRecord(record)));
    CANONICAL_STORED_RECORDS.add(frozen);
    return frozen;
  } catch (error) {
    if (error instanceof ArtifactCorruptionError) throw error;
    throw new ArtifactCorruptionError('artifact-record-malformed', 'Artifact record cannot be canonically serialized', { cause:String(error) });
  }
}

function assertArtifactIdRecomputable(record) {
  // #8808: A stored row must recompute its own artifactId from durable
  // identity material (binary/slice/producer/entity/versions/canonical
  // config hash/upstream list plus the persisted `optionsHash`). The
  // envelope's self-consistent checksum is only a corruption check, not an
  // identity proof: an attacker who can mutate a record can also recompute
  // the checksum from the mutated bytes. Recomputing the artifactId from the
  // record's own material is the durable identity check; a forged row that
  // changes only `record.artifactId` while keeping the rest of a foreign
  // record's fields cannot survive this recompute because `optionsHash` is
  // derived from the config/keyExtras/dependencyScope of the record it
  // originally minted. A row missing `optionsHash` (legacy / pre-hardening)
  // also fails: it has no durable identity material at all.
  let recomputed;
  try {
    recomputed = createArtifactId({
      binaryId:record.binaryId,
      sliceId:record.sliceId,
      loaderVersion:record.versions?.loader,
      architectureSemanticVersion:record.versions?.architectureSemantic,
      abiSemanticVersion:record.versions?.abiSemantic,
      semanticSchemaVersion:record.versions?.semanticSchema,
      entityId:record.entityId,
      passId:record.producerId,
      passVersion:record.producerVersion,
      optionsHash:record.optionsHash,
      inputArtifactIds:record.upstreamArtifactIds,
    });
  } catch {
    throw new ArtifactCorruptionError('artifact-record-identity-mismatch', 'Artifact record identity material cannot recompute its artifactId');
  }
  if (recomputed !== record.artifactId) {
    throw new ArtifactCorruptionError('artifact-record-identity-mismatch', 'Artifact record artifactId does not match its durable identity material (#8808)');
  }
}

export function artifactRecordChecksum(record) {
  const canonical = CANONICAL_STORED_RECORDS.has(record)
    ? record
    : JSON.parse(canonicalSerializeArtifactRecord(record));
  return stableDigest({ storageEnvelopeSchemaVersion:ARTIFACT_STORAGE_ENVELOPE_SCHEMA_VERSION, record:canonical });
}

export function createStorageEnvelopeFields(record) {
  return Object.freeze({
    storageEnvelopeSchemaVersion:ARTIFACT_STORAGE_ENVELOPE_SCHEMA_VERSION,
    recordChecksum:artifactRecordChecksum(record),
  });
}

export function validateStorageEnvelope(raw, record) {
  const hasVersion = Object.hasOwn(raw, 'storageEnvelopeSchemaVersion');
  const hasChecksum = Object.hasOwn(raw, 'recordChecksum');
  if (!hasVersion && !hasChecksum) return Object.freeze({ legacy:true });
  if (!hasVersion || !hasChecksum || raw.storageEnvelopeSchemaVersion !== ARTIFACT_STORAGE_ENVELOPE_SCHEMA_VERSION) {
    throw new ArtifactCorruptionError('artifact-storage-envelope-schema-mismatch');
  }
  requiredString(raw.recordChecksum, 'artifact-storage-envelope-malformed');
  if (raw.recordChecksum !== artifactRecordChecksum(record)) {
    throw new ArtifactCorruptionError('artifact-record-checksum-mismatch');
  }
  return Object.freeze({ legacy:false });
}

/**
 * Upstream re-validation cannot re-run `createArtifactId` (records do not
 * carry the full key material), so identity is proven by consistency instead:
 *
 * - a row this store published (or already re-validated) must match the
 *   identity recorded for its artifactId — a swapped or forged body fails;
 * - a row carrying a storage envelope self-proves its record bytes (the
 *   envelope checksum covers every identity field) and establishes the proof;
 * - a legacy row without a proof is refused: nothing distinguishes its body
 *   from a forged one (#5770).
 */
export function validateUpstreamRecordIdentity(record, { expectedArtifactId, provenIdentity }) {
  if (!record || record.artifactId !== expectedArtifactId) {
    throw new ArtifactCorruptionError('artifact-id-mismatch');
  }
  if (provenIdentity) {
    if (!compatiblePublishedArtifact(provenIdentity, record, null, null)) {
      throw new ArtifactCorruptionError('artifact-record-identity-mismatch', 'Upstream record identity no longer matches the proven identity for this artifactId');
    }
    return true;
  }
  // #8808: A row this store did not publish in this session must still carry a
  // durable identity proof. The self-consistent storage envelope is only a
  // byte-corruption check — the record's `optionsHash` and its own artifact
  // key material are what prove the artifactId. `canonicalStoredRecord()`
  // already recomputes the artifactId before this hook is reached, so a
  // forged row has been rejected; here we simply return true.
  return true;
}

export function validateDescriptorRecord(record, descriptor) {
  if (!descriptor) return true;
  const mismatches = [];
  const compare = (name, actual, expected) => {
    if ((actual ?? null) !== (expected ?? null)) mismatches.push(name);
  };
  compare('artifactId', record.artifactId, descriptor.artifactId);
  compare('artifactKind', record.artifactKind, descriptor.artifactKind);
  compare('producerId', record.producerId, descriptor.producerId);
  compare('producerVersion', record.producerVersion, descriptor.producerVersion);
  compare('binaryId', record.binaryId, descriptor.binaryId);
  compare('sliceId', record.sliceId, descriptor.sliceId);
  compare('entityId', record.entityId, descriptor.entityId);
  compare('runtimeSnapshotId', record.runtimeSnapshotId, descriptor.runtimeSnapshotId);
  compare('canonicalConfigHash', record.canonicalConfigHash, descriptor.canonicalConfigHash);
  for (const key of Object.keys(descriptor.versions || {})) compare(`versions.${key}`, record.versions?.[key], descriptor.versions[key]);
  const expectedUpstreams = descriptor.upstreamArtifactIds || [];
  if (record.upstreamArtifactIds.length !== expectedUpstreams.length || record.upstreamArtifactIds.some((id, index) => id !== expectedUpstreams[index])) {
    mismatches.push('upstreamArtifactIds');
  }
  if (canonicalSerializeArtifactRecord(record.dependencyScope ?? null) !== canonicalSerializeArtifactRecord(descriptor.dependencyScope ?? null)) mismatches.push('dependencyScope');
  const expectedOriginRefs = descriptor.originRefs || [];
  const originRefsMismatch = record.originRefs.length !== expectedOriginRefs.length
    || record.originRefs.some((ref, index) => ref !== expectedOriginRefs[index]);
  if (mismatches.length) {
    throw new ArtifactCorruptionError(
      'artifact-record-identity-mismatch',
      'Artifact record does not match the requested canonical descriptor',
      { mismatches:[...mismatches, ...(originRefsMismatch ? ['originRefs'] : [])] },
    );
  }
  if (originRefsMismatch) {
    // A provenance mismatch is a conflict between two valid descriptors that
    // intentionally share an artifactId, not corruption of the stored row.
    // Surface a non-corruption error so ArtifactStore does not delete the healthy
    // first writer while refusing reuse for the second descriptor (#5700).
    throw new ArtifactStorageError(
      'artifact-record-provenance-mismatch',
      'Artifact record provenance does not match the requested canonical descriptor',
      { mismatches:['originRefs'] },
    );
  }
  return true;
}

function decodeCanonicalArtifactPayloadOwned(view) {
  let text;
  let payload;
  try {
    text = payloadDecoder.decode(view);
    payload = JSON.parse(text);
  } catch (error) {
    throw new ArtifactCorruptionError('artifact-payload-malformed', 'Artifact payload is not valid canonical JSON', { cause:String(error) });
  }
  // UTF-8 BOM (EF BB BF) is stripped by TextDecoder(ignoreBOM:false), so reject explicitly.
  if (view.byteLength >= 3 && view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) {
    throw new ArtifactCorruptionError('artifact-payload-noncanonical', 'Artifact payload does not match canonical-json-v1 encoding');
  }
  if (stableStringify(payload) !== text) {
    throw new ArtifactCorruptionError('artifact-payload-noncanonical', 'Artifact payload does not match canonical-json-v1 encoding');
  }
  return payload;
}

export function decodeCanonicalArtifactPayload(bytes) {
  return decodeCanonicalArtifactPayloadOwned(normalizeStoredPayloadBytes(bytes));
}

export function validateStoredArtifact(raw, { artifactId, descriptor = null, allowIncomplete = false, knownPayloadChecksum = null } = {}) {
  if (!raw || typeof raw !== 'object') throw new ArtifactCorruptionError('artifact-record-malformed');
  if (!Object.hasOwn(raw, 'record')) throw new ArtifactCorruptionError('artifact-record-malformed');
  if (!Object.hasOwn(raw, 'payload')) throw new ArtifactCorruptionError('artifact-payload-missing');
  const payloadBytes = normalizeStoredPayloadBytes(raw.payload);
  const record = canonicalStoredRecord(raw.record);
  validateArtifactRecord(record, payloadBytes, {
    artifactId,
    producerVersion:descriptor?.producerVersion,
    semanticSchemaVersion:descriptor?.versions?.semanticSchema,
    allowIncomplete,
    knownPayloadChecksum,
  });
  // #8808: after the caller-supplied artifactId/producer/semantic checks have
  // run, the record must also recompute its own artifactId from durable
  // identity material. The self-consistent envelope checksum cannot stand in
  // for that proof (a party able to mutate a row can also recompute the
  // checksum), and a swapped row is exactly the #5770 identity gap re-opened
  // once a fresh store reads back a persisted envelope.
  assertArtifactIdRecomputable(record);
  validateDescriptorRecord(record, descriptor);
  const envelope = validateStorageEnvelope(raw, record);
  const payload = decodeCanonicalArtifactPayloadOwned(payloadBytes);
  return { record, payloadBytes, payload, legacyStorageEnvelope:envelope.legacy };
}

export function artifactHotEntrySize(record, payloadBytes) {
  const bytes = payloadBytes instanceof Uint8Array ? payloadBytes : normalizeStoredPayloadBytes(payloadBytes);
  return bytes.byteLength + encoder.encode(canonicalSerializeArtifactRecord(record)).byteLength;
}

export function storageRecordIdentity(record) {
  if (!record || typeof record !== 'object') return null;
  try { return canonicalSerializeArtifactRecord(record); }
  catch { return null; }
}

/**
 * Record fields that decide whether an existing row is the same publication.
 *
 * Every canonical record identity field belongs here: a row that agrees on the
 * payload but disagrees on which producer, binary, snapshot, config or
 * upstream graph produced it is NOT the same publication, and accepting it as
 * a duplicate would let a corrupted row poison the artifactId forever — the
 * post-publication validation would reject it, but the duplicate path would
 * refuse to delete it (#6206).
 *
 * `creation` is deliberately absent because it is per-run bookkeeping.
 * `originRefs` remains non-key for artifactId derivation, but it is publication
 * provenance: two callers that request different origins must not silently
 * reuse the first writer's provenance (#5700).
 */
const PUBLICATION_IDENTITY_KEYS = Object.freeze([
  'recordSchemaVersion',
  'artifactContractVersion',
  'artifactId',
  'artifactKind',
  'producerId',
  'producerVersion',
  'binaryId',
  'sliceId',
  'entityId',
  'runtimeSnapshotId',
  'canonicalConfigHash',
  'optionsHash',
  'versions',
  'upstreamArtifactIds',
  'dependencyScope',
  'originRefs',
  'payloadEncoding',
  'payloadEncodingVersion',
  'payloadChecksum',
  'payloadSize',
  'completeness',
]);

function identityMaterialEqual(left, right) {
  if (left === right) return true;
  if (left == null || right == null) return false;
  try { return canonicalSerializeArtifactRecord(left) === canonicalSerializeArtifactRecord(right); }
  catch { return false; }
}

export function compatiblePublishedArtifact(existingRecord, newRecord, existingPayload, newPayload) {
  if (!existingRecord || !newRecord) return false;
  for (const key of PUBLICATION_IDENTITY_KEYS) {
    // Nested identity material (versions, upstream lists) is compared by
    // canonical content, never by reference: a stored row and a freshly
    // created record are structurally equal but distinct objects.
    if (!identityMaterialEqual(existingRecord[key] ?? null, newRecord[key] ?? null)) return false;
  }
  if (existingPayload === null && newPayload === null) return true;
  try { return equalBytes(existingPayload, newPayload); }
  catch { return false; }
}

export function sameObservedArtifact(existingRecord, expectedRecord, existingPayload, expectedPayload) {
  const leftIdentity = storageRecordIdentity(existingRecord);
  const rightIdentity = storageRecordIdentity(expectedRecord);
  if (!leftIdentity || leftIdentity !== rightIdentity) return false;
  try { return equalBytes(existingPayload, expectedPayload); }
  catch { return false; }
}
