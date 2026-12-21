// ArtifactStore#publish computes the payload checksum once (createArtifactRecord)
// and its post-write validation reuses it when the stored bytes equal a private
// copy of the checksummed bytes. Integrity checks must still catch a backend
// that stores different bytes, including one that changes the caller's array.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ArtifactStore, artifactPayloadChecksum, artifactPayloadChecksumReusing } from '../../../js/core/artifacts/index.js';
import { PersistentMemoryBackend, descriptor } from './support.mjs';

test('artifactPayloadChecksumReusing reuses a known checksum only for identical bytes', () => {
  const bytes = new TextEncoder().encode('{"a":1,"z":2}');
  const known = { bytes:bytes.slice(), checksum:'known-checksum' };
  // Equal bytes in a different array: the known checksum is returned as is.
  assert.equal(artifactPayloadChecksumReusing(new Uint8Array(bytes), known), 'known-checksum');
  // Equal bytes at an unaligned offset (byte-wise compare path).
  const padded = new Uint8Array(bytes.length + 1); padded.set(bytes, 1);
  assert.equal(artifactPayloadChecksumReusing(padded.subarray(1), known), 'known-checksum');
  const late = bytes.slice(); late[late.length - 1] ^= 1;
  assert.equal(artifactPayloadChecksumReusing(late, known), artifactPayloadChecksum(late));
  // Different bytes or length: the digest is computed.
  const changed = bytes.slice(); changed[0] ^= 1;
  assert.equal(artifactPayloadChecksumReusing(changed, known), artifactPayloadChecksum(changed));
  assert.equal(artifactPayloadChecksumReusing(bytes.subarray(1), known), artifactPayloadChecksum(bytes.subarray(1)));
  // No known value: same as artifactPayloadChecksum.
  assert.equal(artifactPayloadChecksumReusing(bytes, null), artifactPayloadChecksum(bytes));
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
