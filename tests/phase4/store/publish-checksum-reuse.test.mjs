// ArtifactStore#publish computes the payload checksum once
// (createArtifactRecordWithChecksumReuse) and its post-write validation reuses
// it when the stored bytes equal the token's private copy of the checksummed
// bytes. Only tokens issued there are trusted. Integrity checks must still catch a backend
// that stores different bytes, including one that changes the caller's array.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ArtifactStore,
  artifactPayloadChecksum,
  artifactPayloadChecksumReusing,
  createArtifactRecord,
  createArtifactRecordWithChecksumReuse,
  validateArtifactRecord,
} from '../../../js/core/artifacts/index.js';
import { validateStoredArtifact } from '../../../js/core/artifacts/storage/integrity.js';
import { PersistentMemoryBackend, descriptor } from './support.mjs';

test('artifactPayloadChecksumReusing reuses an issued checksum only for identical bytes', () => {
  const bytes = new TextEncoder().encode('{"a":1,"z":2}');
  const { record, checksumReuse:known } = createArtifactRecordWithChecksumReuse(descriptor('reuse-token'), bytes);
  assert.equal(record.payloadChecksum, artifactPayloadChecksum(bytes));
  // Equal bytes in a different array: the issued checksum.
  assert.equal(artifactPayloadChecksumReusing(new Uint8Array(bytes), known), record.payloadChecksum);
  // Equal bytes at an unaligned offset (byte-wise compare path).
  const padded = new Uint8Array(bytes.length + 1); padded.set(bytes, 1);
  assert.equal(artifactPayloadChecksumReusing(padded.subarray(1), known), record.payloadChecksum);
  const late = bytes.slice(); late[late.length - 1] ^= 1;
  assert.equal(artifactPayloadChecksumReusing(late, known), artifactPayloadChecksum(late));
  assert.notEqual(artifactPayloadChecksumReusing(late, known), record.payloadChecksum);
  // Different bytes or length: the digest is computed.
  const changed = bytes.slice(); changed[0] ^= 1;
  assert.equal(artifactPayloadChecksumReusing(changed, known), artifactPayloadChecksum(changed));
  assert.equal(artifactPayloadChecksumReusing(bytes.subarray(1), known), artifactPayloadChecksum(bytes.subarray(1)));
  // No known value: same as artifactPayloadChecksum.
  assert.equal(artifactPayloadChecksumReusing(bytes, null), artifactPayloadChecksum(bytes));
  // Changing the caller's array after issue does not change what the token vouches for.
  const mine = bytes.slice();
  const issued = createArtifactRecordWithChecksumReuse(descriptor('reuse-mutate'), mine);
  mine[0] ^= 1;
  assert.equal(artifactPayloadChecksumReusing(mine, issued.checksumReuse), artifactPayloadChecksum(mine));
});

test('a caller-built { bytes, checksum } is not trusted as a reuse token', () => {
  const bytes = new TextEncoder().encode('{"a":1,"z":2}');
  // Plain objects are ignored: the digest is computed.
  assert.equal(artifactPayloadChecksumReusing(bytes, { bytes:bytes.slice(), checksum:'forged' }), artifactPayloadChecksum(bytes));
  // A corrupted payload cannot pass validation by vouching for itself with the record checksum.
  const record = createArtifactRecord(descriptor('forged'), bytes);
  const corrupted = bytes.slice(); corrupted[0] ^= 1;
  assert.throws(
    () => validateArtifactRecord(record, corrupted, { knownPayloadChecksum:{ bytes:corrupted, checksum:record.payloadChecksum } }),
    /artifact-payload-checksum-mismatch/,
  );
  assert.throws(
    () => validateStoredArtifact({ record, payload:corrupted }, { artifactId:record.artifactId, knownPayloadChecksum:{ bytes:corrupted, checksum:record.payloadChecksum } }),
    /artifact-payload-checksum-mismatch/,
  );
  // The untouched payload still validates, with or without an issued token.
  assert.equal(validateArtifactRecord(record, bytes), true);
});

test('publish still rejects a backend that stores different bytes', async () => {
  class FlipStoredByte extends PersistentMemoryBackend {
    async putAtomic(record, payload, options) {
      const result = await super.putAtomic(record, payload, options);
      result.payload[0] ^= 1;
      return result;
    }
  }
  const store = new ArtifactStore({ backend:new FlipStoredByte() });
  await assert.rejects(store.publish(descriptor('flip-stored'), { a:1, z:2 }), /artifact-payload-checksum-mismatch/);
});

test('publish still rejects a backend that changes the caller bytes before storing them', async () => {
  class FlipInputByte extends PersistentMemoryBackend {
    async putAtomic(record, payload, options) {
      payload[0] ^= 1;
      return super.putAtomic(record, payload, options);
    }
  }
  const store = new ArtifactStore({ backend:new FlipInputByte() });
  await assert.rejects(store.publish(descriptor('flip-input'), { a:1, z:2 }), /artifact-payload-checksum-mismatch/);
});

test('publish of an untouched payload succeeds and records the digest of its bytes', async () => {
  const store = new ArtifactStore({ backend:new PersistentMemoryBackend() });
  const published = await store.publish(descriptor('plain'), { a:1, z:2 });
  assert.equal(published.status, 'published');
  assert.equal(published.record.payloadChecksum, artifactPayloadChecksum(new TextEncoder().encode('{"a":1,"z":2}')));
});

test('#10108: published byte snapshots are independent of Buffer views and metadata reads', () => {
  for (const bytes of [Buffer.from([4, 5, 6, 7, 8]).subarray(1), new Uint8Array([5, 6, 7, 8])]) {
    const original = new Uint8Array(bytes);
    const { record, checksumReuse } = createArtifactRecordWithChecksumReuse(descriptor('snapshot'), bytes, {
      get creation() { bytes[0]++; return {}; },
    });
    assert.equal(record.payloadChecksum, artifactPayloadChecksum(original));
    assert.equal(artifactPayloadChecksumReusing(bytes, checksumReuse), artifactPayloadChecksum(bytes));
    bytes[1]++;
    assert.equal(artifactPayloadChecksumReusing(bytes, checksumReuse), artifactPayloadChecksum(bytes));
    assert.equal(artifactPayloadChecksumReusing(original, checksumReuse), record.payloadChecksum);
  }
});
