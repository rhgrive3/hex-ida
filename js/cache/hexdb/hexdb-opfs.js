/**
 * HEX-DB Tier A OPFS (Origin Private File System) Sharded Storage Backend
 *
 * Uses Dedicated Worker FileSystemSyncAccessHandle for synchronous 4 KiB-aligned
 * reads/writes, 4 MiB shard files with 64-byte HDB1 headers (CRC32C protected),
 * an append-only CRC32 WAL (`delta_wal.hdb`), and A/B double-buffered atomic
 * checkpoints (`checkpoint.bin`, 4 KiB x 2 slots).
 *
 * Crash-safe checkpoint ordering:
 *   1. Flush all dirty shard files (`<shard>.hdb`)
 *   2. Write & flush alternating A/B checkpoint slot (`checkpoint.bin`) with `checkpointLsn`
 *   3. Atomically compact WAL (`delta_wal.hdb`) via single-buffer write-then-truncate
 *
 * Supports injecting a custom/mock `rootDir` (FileSystemDirectoryHandle-like)
 * for deterministic Node unit testing without browser OPFS globals.
 */

import { HexDbWal, WAL_DEFAULT_MAX_BYTES, WAL_OP_PUT, WAL_OP_DEL, crc32c } from './hexdb-wal.js';
import {
  HEXDB_SHARD_HEADER_SIZE,
  HEXDB_DEFAULT_SHARD_MAX_BYTES,
  encodeShardHeader64,
  decodeShardHeader64,
  normalizeValueBytes,
} from './hexdb-memory.js';

export const OPFS_PAGE_SIZE = 4096;
export const OPFS_CHECKPOINT_SLOT_SIZE = 4096;
export const OPFS_CHECKPOINT_MAGIC = 0x504b4348; // 'HCKP' in LE
export const OPFS_WAL_FILENAME = 'delta_wal.hdb';
export const OPFS_CHECKPOINT_FILENAME = 'checkpoint.bin';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function isQuotaError(err) {
  if (!err) return false;
  return err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014 || err.code === 'HEXDB_QUOTA_EXCEEDED';
}

function makeQuotaError(cause) {
  const err = new Error(`HEXDB_QUOTA_EXCEEDED: ${cause?.message || 'OPFS storage quota exceeded'}`);
  err.name = 'QuotaExceededError';
  err.code = 'HEXDB_QUOTA_EXCEEDED';
  return err;
}

/**
 * Graceful feature detection for OPFS SyncAccessHandle availability.
 * Never spreads `env` so non-enumerable prototype getters (like `navigator` on
 * DedicatedWorkerGlobalScope) are preserved intact.
 */
export async function isOpfsSyncAvailable(env = globalThis, { rootDir = null } = {}) {
  try {
    const candidateRoot = rootDir ?? env?.rootDir ?? null;
    if (candidateRoot && typeof candidateRoot.getFileHandle === 'function') {
      return true;
    }
    if (env?.location?.origin === 'null') {
      return false;
    }
    const storage = env?.navigator?.storage;
    if (!storage || typeof storage.getDirectory !== 'function') return false;
    const proto = env?.FileSystemFileHandle?.prototype;
    if (proto && typeof proto.createSyncAccessHandle !== 'function') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const SAFE_OPFS_SEGMENT_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,119}$/;
const ENCODED_SEGMENT_PREFIX = '__hex_';
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256HexSync(bytes) {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

function toBase64Url(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | (b1 >> 4)];
    if (has1) out += alphabet[((b1 & 15) << 2) | (b2 >> 6)];
    if (has2) out += alphabet[b2 & 63];
  }
  return out;
}

function sanitizeSegment(name) {
  const raw = String(name);
  if (SAFE_OPFS_SEGMENT_RE.test(raw) && !raw.startsWith(ENCODED_SEGMENT_PREFIX)) {
    return raw;
  }
  const utf8 = TEXT_ENCODER.encode(raw);
  const b64 = toBase64Url(utf8);
  if (b64.length <= 110) {
    return `${ENCODED_SEGMENT_PREFIX}b_${b64}`;
  }
  const safePrefix = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'seg';
  return `${ENCODED_SEGMENT_PREFIX}h_${safePrefix}_${sha256HexSync(utf8)}`;
}

function computeSerializedShardBytes(shardMap) {
  let total = HEXDB_SHARD_HEADER_SIZE + 4; // 64B header + uint32 entryCount
  if (shardMap) {
    for (const [k, v] of shardMap) {
      total += 8 + TEXT_ENCODER.encode(k).byteLength + v.byteLength;
    }
  }
  return total;
}

function encodeShardPayload(shardMap) {
  const encodedEntries = [];
  let totalBytes = 4; // uint32 entryCount
  for (const [k, v] of shardMap) {
    const kb = TEXT_ENCODER.encode(k);
    totalBytes += 4 + 4 + kb.byteLength + v.byteLength;
    encodedEntries.push({ kb, v });
  }
  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint32(0, encodedEntries.length >>> 0, true);
  let pos = 4;
  for (let i = 0; i < encodedEntries.length; i++) {
    const { kb, v } = encodedEntries[i];
    view.setUint32(pos, kb.byteLength >>> 0, true);
    view.setUint32(pos + 4, v.byteLength >>> 0, true);
    pos += 8;
    buf.set(kb, pos);
    pos += kb.byteLength;
    buf.set(v, pos);
    pos += v.byteLength;
  }
  return buf;
}

function decodeShardPayload(payloadBytes) {
  const map = new Map();
  if (!payloadBytes || payloadBytes.byteLength < 4) return map;
  const view = new DataView(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength);
  const count = view.getUint32(0, true);
  let pos = 4;
  for (let i = 0; i < count; i++) {
    if (pos + 8 > payloadBytes.byteLength) break;
    const keyLen = view.getUint32(pos, true);
    const valLen = view.getUint32(pos + 4, true);
    pos += 8;
    if (pos + keyLen + valLen > payloadBytes.byteLength) break;
    const key = TEXT_DECODER.decode(payloadBytes.subarray(pos, pos + keyLen));
    pos += keyLen;
    const val = payloadBytes.slice(pos, pos + valLen);
    pos += valLen;
    map.set(key, val);
  }
  return map;
}

/**
 * Encode an A/B checkpoint record (128-byte logical header inside 4 KiB slot, CRC32C protected).
 */
export function encodeCheckpointSlot({ generation, checkpointLsn, shardNames = [], binaryKey = '' }) {
  const slot = new Uint8Array(OPFS_CHECKPOINT_SLOT_SIZE);
  const view = new DataView(slot.buffer, slot.byteOffset, slot.byteLength);
  const metaJson = TEXT_ENCODER.encode(JSON.stringify({ shardNames, binaryKey }));
  const maxMeta = OPFS_CHECKPOINT_SLOT_SIZE - 32 - 4;
  if (metaJson.byteLength > maxMeta) {
    const err = new Error(
      `HEXDB_CHECKPOINT_META_OVERFLOW: checkpoint metadata (${metaJson.byteLength} bytes) exceeds slot limit (${maxMeta} bytes)`,
    );
    err.code = 'HEXDB_CHECKPOINT_META_OVERFLOW';
    throw err;
  }
  const metaLen = metaJson.byteLength;

  view.setUint32(0x00, OPFS_CHECKPOINT_MAGIC, true);
  view.setUint32(0x04, 1, true);
  view.setUint32(0x08, generation >>> 0, true);
  view.setUint32(0x0c, checkpointLsn >>> 0, true);
  view.setUint32(0x10, Math.floor(checkpointLsn / 0x100000000) >>> 0, true);
  view.setUint32(0x14, metaLen >>> 0, true);
  slot.set(metaJson.subarray(0, metaLen), 0x20);

  const crc = crc32c(slot, 0, OPFS_CHECKPOINT_SLOT_SIZE - 4);
  view.setUint32(OPFS_CHECKPOINT_SLOT_SIZE - 4, crc, true);
  return slot;
}

/**
 * Decode and verify a single 4 KiB checkpoint slot. Returns null if corrupt/empty.
 */
export function decodeCheckpointSlot(slot) {
  if (!slot || slot.byteLength < OPFS_CHECKPOINT_SLOT_SIZE) return null;
  const view = new DataView(slot.buffer, slot.byteOffset, OPFS_CHECKPOINT_SLOT_SIZE);
  if (view.getUint32(0x00, true) !== OPFS_CHECKPOINT_MAGIC) return null;
  const expectedCrc = view.getUint32(OPFS_CHECKPOINT_SLOT_SIZE - 4, true);
  if (crc32c(slot, 0, OPFS_CHECKPOINT_SLOT_SIZE - 4) !== expectedCrc) return null;

  const version = view.getUint32(0x04, true);
  if (version !== 1) return null;
  const generation = view.getUint32(0x08, true);
  const checkpointLsn = view.getUint32(0x10, true) * 0x100000000 + view.getUint32(0x0c, true);
  const metaLen = view.getUint32(0x14, true);
  const maxMetaLen = OPFS_CHECKPOINT_SLOT_SIZE - 0x20 - 4;
  if (metaLen > maxMetaLen) return null;
  let meta = { shardNames: [], binaryKey: '' };
  if (metaLen > 0) {
    try {
      const parsed = JSON.parse(TEXT_DECODER.decode(slot.subarray(0x20, 0x20 + metaLen)));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      meta = parsed;
    } catch {
      return null;
    }
  }
  return {
    generation,
    checkpointLsn,
    shardNames: Array.isArray(meta.shardNames) ? meta.shardNames : [],
    binaryKey: typeof meta.binaryKey === 'string' ? meta.binaryKey : '',
  };
}

export class HexDbOpfsBackend {
  constructor(options = {}) {
    this.tier = 'opfs';
    this._rootDir = options.rootDir ?? null;
    this._binaryKey = options.binaryKey ?? 'default';
    this._shardMaxBytes = options.shardMaxBytes ?? HEXDB_DEFAULT_SHARD_MAX_BYTES;
    this._walMaxBytes = options.walMaxBytes ?? WAL_DEFAULT_MAX_BYTES;
    this._open = false;
    this._storeDir = null;
    this._handles = new Map();        // filename -> FileSystemSyncAccessHandle
    this._handlePromises = new Map(); // filename -> Promise<FileSystemSyncAccessHandle>
    this._shards = new Map();         // shardName -> Map<key, Uint8Array>
    this._dirtyShards = new Set();
    this._totalBytes = 0;
    this._checkpointGeneration = 0;
    this._checkpointCount = 0;
    this._lastCheckpointLsn = 0;
    this._wal = null;
    this._walHandle = null;
    this._checkpointHandle = null;
    this._writeQueue = Promise.resolve();
  }

  _assertOpen() {
    if (!this._open) {
      throw new Error('HEXDB_NOT_OPEN: OPFS backend is not open');
    }
  }

  _enqueueWrite(fn) {
    const next = this._writeQueue.then(fn, fn);
    this._writeQueue = next.then(() => {}, () => {});
    return next;
  }

  async _getSyncHandle(filename) {
    if (this._handles.has(filename)) {
      return this._handles.get(filename);
    }
    if (this._handlePromises.has(filename)) {
      return this._handlePromises.get(filename);
    }
    const promise = (async () => {
      const fileHandle = await this._storeDir.getFileHandle(filename, { create: true });
      if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        throw new Error('HEXDB_OPFS_UNAVAILABLE: createSyncAccessHandle is not supported');
      }
      const syncHandle = await fileHandle.createSyncAccessHandle();
      this._handles.set(filename, syncHandle);
      return syncHandle;
    })();
    this._handlePromises.set(filename, promise);
    try {
      return await promise;
    } finally {
      this._handlePromises.delete(filename);
    }
  }

  _readAllFromHandle(handle) {
    const size = handle.getSize();
    if (size <= 0) return new Uint8Array(0);
    const buf = new Uint8Array(size);
    handle.read(buf, { at: 0 });
    return buf;
  }

  _safeSyncWrite(handle, bytes, at) {
    try {
      handle.write(bytes, { at });
    } catch (err) {
      if (isQuotaError(err)) throw makeQuotaError(err);
      throw err;
    }
  }

  _safeSyncTruncate(handle, size) {
    try {
      handle.truncate(size);
    } catch (err) {
      if (isQuotaError(err)) throw makeQuotaError(err);
      throw err;
    }
  }

  _safeSyncFlush(handle) {
    try {
      handle.flush();
    } catch (err) {
      if (isQuotaError(err)) throw makeQuotaError(err);
      throw err;
    }
  }

  /**
   * Write full bytes BEFORE truncating tail to avoid an empty-file crash window.
   */
  _writeFullHandle(handle, bytes) {
    if (bytes.byteLength > 0) {
      this._safeSyncWrite(handle, bytes, 0);
    }
    if (handle.getSize() !== bytes.byteLength) {
      this._safeSyncTruncate(handle, bytes.byteLength);
    }
    this._safeSyncFlush(handle);
  }

  _readLatestCheckpoint() {
    const size = this._checkpointHandle.getSize();
    if (size < OPFS_CHECKPOINT_SLOT_SIZE) return null;
    const buf = new Uint8Array(Math.min(size, OPFS_CHECKPOINT_SLOT_SIZE * 2));
    this._checkpointHandle.read(buf, { at: 0 });

    const slotA = decodeCheckpointSlot(buf.subarray(0, OPFS_CHECKPOINT_SLOT_SIZE));
    const slotB = buf.byteLength >= OPFS_CHECKPOINT_SLOT_SIZE * 2
      ? decodeCheckpointSlot(buf.subarray(OPFS_CHECKPOINT_SLOT_SIZE, OPFS_CHECKPOINT_SLOT_SIZE * 2))
      : null;

    if (slotA && slotB) {
      return slotB.generation >= slotA.generation ? slotB : slotA;
    }
    return slotA || slotB || null;
  }

  _writeCheckpointSlot(checkpointLsn, prebuiltSlotBytes = null) {
    const nextGen = this._checkpointGeneration + 1;
    const slotIndex = nextGen % 2;
    const slotBytes = prebuiltSlotBytes || encodeCheckpointSlot({
      generation: nextGen,
      checkpointLsn,
      shardNames: [...this._shards.keys()],
      binaryKey: this._binaryKey,
    });
    this._safeSyncWrite(this._checkpointHandle, slotBytes, slotIndex * OPFS_CHECKPOINT_SLOT_SIZE);
    this._safeSyncFlush(this._checkpointHandle);
    this._checkpointGeneration = nextGen;
    this._lastCheckpointLsn = checkpointLsn;
  }

  _decodeValidShardBuffer(raw) {
    if (!raw || raw.byteLength < HEXDB_SHARD_HEADER_SIZE) return null;
    const header = decodeShardHeader64(raw);
    if (!header) return null;
    const payloadEnd = HEXDB_SHARD_HEADER_SIZE + header.dataBytes;
    if (payloadEnd > raw.byteLength) return null;
    const payload = raw.subarray(HEXDB_SHARD_HEADER_SIZE, payloadEnd);
    if (crc32c(payload) !== header.dataCrc32c) return null;
    return { lsn: header.lsn, map: decodeShardPayload(payload) };
  }

  async _loadShardFile(shardName, maxLsn = Infinity) {
    const seg = sanitizeSegment(shardName);
    const candidates = [`${seg}.a.hdb`, `${seg}.b.hdb`, `${seg}.hdb`];
    let best = null;
    for (const filename of candidates) {
      let handle;
      try {
        handle = await this._getSyncHandle(filename);
      } catch {
        continue;
      }
      const raw = this._readAllFromHandle(handle);
      const decoded = this._decodeValidShardBuffer(raw);
      if (decoded && decoded.lsn <= maxLsn && (!best || decoded.lsn >= best.lsn)) {
        best = decoded;
      }
    }
    return best ? best.map : new Map();
  }

  async _flushShardFile(shardName) {
    const seg = sanitizeSegment(shardName);
    const slotSuffix = ((this._checkpointGeneration + 1) & 1) === 0 ? 'a' : 'b';
    const filename = `${seg}.${slotSuffix}.hdb`;
    const handle = await this._getSyncHandle(filename);
    const map = this._shards.get(shardName) || new Map();
    const payload = encodeShardPayload(map);
    const totalSize = HEXDB_SHARD_HEADER_SIZE + payload.byteLength;
    if (totalSize > this._shardMaxBytes) {
      const err = new Error(`HEXDB_SHARD_OVERFLOW: shard '${shardName}' exceeds ${this._shardMaxBytes} bytes (${totalSize})`);
      err.code = 'HEXDB_SHARD_OVERFLOW';
      throw err;
    }
    const header = encodeShardHeader64({
      entryCount: map.size,
      dataBytes: payload.byteLength,
      dataCrc32c: crc32c(payload),
      lsn: this._wal.lastLsn,
      sha256Prefix: this._binaryKey,
    });
    const combined = new Uint8Array(totalSize);
    combined.set(header, 0);
    combined.set(payload, HEXDB_SHARD_HEADER_SIZE);
    this._writeFullHandle(handle, combined);
  }

  _assertShardFitsPut(shard, key, valueBytes) {
    const existingMap = this._shards.get(shard);
    const baseSize = computeSerializedShardBytes(existingMap);
    const prev = existingMap?.get(key);
    const keyByteLen = TEXT_ENCODER.encode(key).byteLength;
    const projectedSize = prev
      ? baseSize - prev.byteLength + valueBytes.byteLength
      : baseSize + 8 + keyByteLen + valueBytes.byteLength;
    if (projectedSize > this._shardMaxBytes) {
      const err = new Error(`HEXDB_SHARD_OVERFLOW: shard '${shard}' would exceed ${this._shardMaxBytes} bytes (${projectedSize})`);
      err.code = 'HEXDB_SHARD_OVERFLOW';
      throw err;
    }
  }

  _assertBatchFitsShards(normalizedOps) {
    const simulated = new Map(); // shard -> Map<key, Uint8Array>
    for (let i = 0; i < normalizedOps.length; i++) {
      const item = normalizedOps[i];
      let map = simulated.get(item.shard);
      if (!map) {
        const existing = this._shards.get(item.shard);
        map = existing ? new Map(existing) : new Map();
        simulated.set(item.shard, map);
      }
      if (item.op === 'put') {
        map.set(item.key, item.bytes);
      } else {
        map.delete(item.key);
      }
    }
    for (const [shard, map] of simulated) {
      const projectedSize = computeSerializedShardBytes(map);
      if (projectedSize > this._shardMaxBytes) {
        const err = new Error(`HEXDB_SHARD_OVERFLOW: shard '${shard}' would exceed ${this._shardMaxBytes} bytes (${projectedSize})`);
        err.code = 'HEXDB_SHARD_OVERFLOW';
        throw err;
      }
    }
  }

  _recomputeTotalBytes() {
    let total = 0;
    for (const map of this._shards.values()) {
      for (const v of map.values()) total += v.byteLength;
    }
    this._totalBytes = total;
  }

  async open(options = {}) {
    return this._enqueueWrite(async () => {
      // Close any previously cached handles before switching directories/binaryKey
      for (const handle of this._handles.values()) {
        try {
          handle.flush();
          handle.close();
        } catch {
          // Best-effort close
        }
      }
      this._handles.clear();
      this._handlePromises.clear();
      this._walHandle = null;
      this._checkpointHandle = null;
      this._open = false;

      if (options.rootDir != null) this._rootDir = options.rootDir;
      if (options.binaryKey != null) this._binaryKey = String(options.binaryKey);
      if (options.shardMaxBytes != null) this._shardMaxBytes = options.shardMaxBytes;
      if (options.walMaxBytes != null) this._walMaxBytes = options.walMaxBytes;

      let root = this._rootDir;
      if (!root) {
        if (!globalThis.navigator?.storage?.getDirectory) {
          throw new Error('HEXDB_OPFS_UNAVAILABLE: navigator.storage.getDirectory is unavailable');
        }
        root = await globalThis.navigator.storage.getDirectory();
      }

      const baseDir = await root.getDirectoryHandle('hex-db-v1', { create: true });
      this._storeDir = await baseDir.getDirectoryHandle(sanitizeSegment(this._binaryKey), { create: true });

      try {
      this._checkpointHandle = await this._getSyncHandle(OPFS_CHECKPOINT_FILENAME);
      this._walHandle = await this._getSyncHandle(OPFS_WAL_FILENAME);

      // 1. Recover latest valid A/B checkpoint.
      const latestCkpt = this._readLatestCheckpoint();
      const checkpointLsn = latestCkpt ? latestCkpt.checkpointLsn : 0;
      this._lastCheckpointLsn = checkpointLsn;
      this._shards.clear();
      this._dirtyShards.clear();
      this._checkpointGeneration = 0;
      this._checkpointCount = 0;
      if (latestCkpt) {
        this._checkpointGeneration = latestCkpt.generation;
        for (const shardName of latestCkpt.shardNames) {
          const map = await this._loadShardFile(shardName, checkpointLsn);
          if (map.size > 0) {
            this._shards.set(shardName, map);
          }
        }
      }

      // 2. Attach WAL sink (with atomic write-before-truncate `replace`) and replay entries > checkpointLsn.
      const walSink = {
        append: (frame) => {
          const at = this._walHandle.getSize();
          this._safeSyncWrite(this._walHandle, frame, at);
          this._safeSyncFlush(this._walHandle);
        },
        readAll: () => this._readAllFromHandle(this._walHandle),
        truncate: (len) => {
          this._safeSyncTruncate(this._walHandle, len);
          this._safeSyncFlush(this._walHandle);
        },
        replace: (fullBuf) => {
          this._writeFullHandle(this._walHandle, fullBuf);
        },
      };
      this._wal = new HexDbWal({
        maxBytes: this._walMaxBytes,
        sink: walSink,
        initialLsn: checkpointLsn,
      });

      const replay = this._wal.replay(null, { minLsnExclusive: checkpointLsn });
      let replayedMutations = 0;
      for (let i = 0; i < replay.entries.length; i++) {
        const entry = replay.entries[i];
        if (entry.lsn <= checkpointLsn) continue;
        if (entry.op === WAL_OP_PUT) {
          let map = this._shards.get(entry.shard);
          if (!map) {
            map = new Map();
            this._shards.set(entry.shard, map);
          }
          map.set(entry.key, entry.value);
          this._dirtyShards.add(entry.shard);
          replayedMutations += 1;
        } else if (entry.op === WAL_OP_DEL) {
          const map = this._shards.get(entry.shard);
          if (map) {
            map.delete(entry.key);
            if (map.size === 0) this._shards.delete(entry.shard);
          }
          this._dirtyShards.add(entry.shard);
          replayedMutations += 1;
        }
      }

      this._recomputeTotalBytes();
      this._open = true;

      return {
        tier: this.tier,
        binaryKey: this._binaryKey,
        checkpointGeneration: this._checkpointGeneration,
        checkpointLsn,
        recoveredEntries: replayedMutations,
        corruptWalFrames: replay.corruptFrames,
        lastLsn: this._wal.lastLsn,
      };
      } catch (openErr) {
        this._releaseAllHandles();
        this._open = false;
        throw openErr;
      }
    });
  }

  async get(shard, key) {
    this._assertOpen();
    const map = this._shards.get(String(shard));
    if (!map) return null;
    const val = map.get(String(key));
    return val ? val.slice() : null;
  }

  async _checkpointUnlocked() {
    // Pre-build & validate checkpoint slot metadata BEFORE touching any shard file on disk.
    const durableLsn = this._wal.lastLsn;
    const prebuiltSlotBytes = encodeCheckpointSlot({
      generation: this._checkpointGeneration + 1,
      checkpointLsn: durableLsn,
      shardNames: [...this._shards.keys()],
      binaryKey: this._binaryKey,
    });

    // Crash-safe 3-step order:
    // (1) Flush all dirty shard files
    for (const shardName of this._dirtyShards) {
      await this._flushShardFile(shardName);
    }

    // (2) Write & flush alternating A/B checkpoint slot BEFORE compacting WAL
    this._writeCheckpointSlot(durableLsn, prebuiltSlotBytes);
    this._dirtyShards.clear();

    // (3) Compact WAL atomically via single-buffer write-before-truncate
    const compactRes = this._wal.compact({ writeCheckpointMarker: true });
    this._checkpointCount += 1;

    return {
      checkpointCount: this._checkpointCount,
      checkpointGeneration: this._checkpointGeneration,
      checkpointLsn: durableLsn,
      walMarkerLsn: compactRes.checkpointLsn,
      compactedFromBytes: compactRes.compactedFromBytes,
      walBytes: compactRes.newBytes,
    };
  }

  _snapshotMutation(shardNames) {
    const savedShards = new Map();
    for (const name of shardNames) {
      if (savedShards.has(name)) continue;
      const existing = this._shards.get(name);
      savedShards.set(name, existing ? new Map(existing) : null);
    }
    return {
      walSnap: this._wal.snapshotState(),
      savedShards,
      prevTotalBytes: this._totalBytes,
      prevDirty: new Set(this._dirtyShards),
    };
  }

  _rollbackMutation(snap) {
    for (const [name, prevMap] of snap.savedShards.entries()) {
      if (prevMap === null) {
        this._shards.delete(name);
      } else {
        this._shards.set(name, prevMap);
      }
    }
    this._totalBytes = snap.prevTotalBytes;
    this._dirtyShards = snap.prevDirty;
    try {
      this._wal.restoreState(snap.walSnap);
    } catch { /* best-effort WAL rollback; preserve original write error */ }
    try {
      this._walHandle?.flush?.();
    } catch { /* best-effort WAL flush after rollback */ }
  }

  async put(shard, key, value) {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      const s = String(shard);
      const k = String(key);
      const bytes = normalizeValueBytes(value);

      // Pre-check 4 MiB shard boundary BEFORE appending to WAL
      this._assertShardFitsPut(s, k, bytes);

      const snap = this._snapshotMutation([s]);
      let lsn;
      try {
        ({ lsn } = this._wal.appendPut(s, k, bytes));
        let map = this._shards.get(s);
        if (!map) {
          map = new Map();
          this._shards.set(s, map);
        }
        const prev = map.get(k);
        if (prev) this._totalBytes -= prev.byteLength;
        map.set(k, bytes);
        this._totalBytes += bytes.byteLength;
        this._dirtyShards.add(s);
      } catch (err) {
        this._rollbackMutation(snap);
        throw err;
      }

      if (this._wal.needsCompaction()) {
        await this._checkpointUnlocked();
      }
      return { lsn, bytes: bytes.byteLength };
    });
  }

  async del(shard, key) {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      const s = String(shard);
      const k = String(key);
      const snap = this._snapshotMutation([s]);
      let lsn;
      let deleted = false;
      try {
        ({ lsn } = this._wal.appendDel(s, k));
        const map = this._shards.get(s);
        if (map && map.has(k)) {
          const prev = map.get(k);
          this._totalBytes -= prev.byteLength;
          map.delete(k);
          if (map.size === 0) this._shards.delete(s);
          deleted = true;
        }
        this._dirtyShards.add(s);
      } catch (err) {
        this._rollbackMutation(snap);
        throw err;
      }

      if (this._wal.needsCompaction()) {
        await this._checkpointUnlocked();
      }
      return { lsn, deleted };
    });
  }

  async batch(ops) {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      if (!Array.isArray(ops)) {
        throw new TypeError('HEXDB_BATCH_INVALID: ops must be an array');
      }
      // Validate & normalize all ops first
      const normalized = [];
      for (let i = 0; i < ops.length; i++) {
        const item = ops[i];
        if (!item || typeof item !== 'object') {
          throw new TypeError(`HEXDB_BATCH_UNKNOWN_OP: ${item}`);
        }
        const s = String(item.shard);
        const k = String(item.key);
        if (item.op === 'put' || item.op === WAL_OP_PUT) {
          normalized.push({ op: 'put', shard: s, key: k, bytes: normalizeValueBytes(item.value) });
        } else if (item.op === 'del' || item.op === WAL_OP_DEL) {
          normalized.push({ op: 'del', shard: s, key: k });
        } else {
          throw new TypeError(`HEXDB_BATCH_UNKNOWN_OP: ${item.op}`);
        }
      }

      // Pre-check 4 MiB shard cap across all affected shards BEFORE any WAL append
      this._assertBatchFitsShards(normalized);

      const snap = this._snapshotMutation(normalized.map((item) => item.shard));
      let applied = 0;
      try {
        for (let i = 0; i < normalized.length; i++) {
          const item = normalized[i];
          if (item.op === 'put') {
            this._wal.appendPut(item.shard, item.key, item.bytes);
            let map = this._shards.get(item.shard);
            if (!map) {
              map = new Map();
              this._shards.set(item.shard, map);
            }
            const prev = map.get(item.key);
            if (prev) this._totalBytes -= prev.byteLength;
            map.set(item.key, item.bytes);
            this._totalBytes += item.bytes.byteLength;
            this._dirtyShards.add(item.shard);
            applied += 1;
          } else {
            this._wal.appendDel(item.shard, item.key);
            const map = this._shards.get(item.shard);
            if (map && map.has(item.key)) {
              const prev = map.get(item.key);
              this._totalBytes -= prev.byteLength;
              map.delete(item.key);
              if (map.size === 0) this._shards.delete(item.shard);
            }
            this._dirtyShards.add(item.shard);
            applied += 1;
          }
        }
      } catch (err) {
        this._rollbackMutation(snap);
        throw err;
      }

      if (this._wal.needsCompaction()) {
        await this._checkpointUnlocked();
      }
      return { applied, lsn: this._wal.lastLsn };
    });
  }

  async checkpoint() {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      return await this._checkpointUnlocked();
    });
  }

  async listKeys(shard) {
    this._assertOpen();
    const map = this._shards.get(String(shard));
    return map ? [...map.keys()] : [];
  }

  async stats() {
    const shards = {};
    let entryCount = 0;
    for (const [name, map] of this._shards) {
      let bytes = 0;
      for (const v of map.values()) bytes += v.byteLength;
      shards[name] = { entries: map.size, bytes };
      entryCount += map.size;
    }
    return {
      tier: this.tier,
      open: this._open,
      binaryKey: this._binaryKey,
      totalBytes: this._totalBytes,
      shardMaxBytes: this._shardMaxBytes,
      shardCount: this._shards.size,
      entryCount,
      dirtyShardCount: this._dirtyShards.size,
      walBytes: this._wal ? this._wal.byteLength : 0,
      walLsn: this._wal ? this._wal.lastLsn : 0,
      checkpointGeneration: this._checkpointGeneration,
      checkpointLsn: this._lastCheckpointLsn,
      checkpointCount: this._checkpointCount,
      degraded: false,
      complete: true,
      shards,
    };
  }

  _releaseAllHandles() {
    for (const handle of this._handles.values()) {
      try {
        handle.flush();
        handle.close();
      } catch {
        // Best-effort close
      }
    }
    this._handles.clear();
    this._handlePromises.clear();
    this._walHandle = null;
    this._checkpointHandle = null;
  }

  async close() {
    return this._enqueueWrite(async () => {
      this._releaseAllHandles();
      this._open = false;
      return { closed: true };
    });
  }
}
