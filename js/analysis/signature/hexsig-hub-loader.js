// Runtime loader for Rizin-derived HSIG1 binary packs (dist/hexsig-hub/).
// Streams .hsig1.gz via js/vendor/fflate.js Gunzip with hard size cap + SHA-256 verification,
// and mounts into HexSigIndex or WASM Slot 4 (`hex_hexsig_mount`).
// INV-005 compliant: zero architecture or ABI direct imports.

import { Gunzip } from '../../vendor/fflate.js';
import {
  HSIG1_MAX_SLOT4_BYTES,
  HSIG1_MATCH_RESULT_SIZE,
  decodeHsig1Pack,
  decodeMatchResult32,
} from './hex-sig-pack.js';
import { HexSigIndex } from './hex-sig-index.js';
import { getHexEngineExports } from '../../core/hex-engine-wasm.js';
import { recordWasmCall, recordFallback } from '../../core/wasm-telemetry.js';

export const HEXSIG_HUB_SCHEMA = 'hex-hexsig-hub/v1';
export const DEFAULT_MAX_COMPRESSED_BYTES = HSIG1_MAX_SLOT4_BYTES * 2;
const SAFE_PACK_FILE_RE = /^[A-Za-z0-9._-]+\.hsig1\.gz$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * Streaming gzip decompression via fflate Gunzip with strict compressed & decompressed byte caps.
 * Immediately throws inside the Gunzip callback on limit violation to abort zip bombs.
 */
/**
 * Streaming gzip decompression via fflate Gunzip with caller-specified byte caps
 * (no Slot-4 hard clamp). Also handles transparently decompressed HTTP responses
 * that no longer start with the gzip magic bytes (0x1f 0x8b).
 */
export function gunzipWithLimit(
  gzBytes,
  maxBytes = HSIG1_MAX_SLOT4_BYTES,
  maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES
) {
  if (!(gzBytes instanceof Uint8Array) || gzBytes.length === 0) {
    throw new Error('hexsig-hub: empty or invalid gzip input');
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`hexsig-hub: invalid maxBytes (${maxBytes})`);
  }
  if (!Number.isFinite(maxCompressedBytes) || maxCompressedBytes <= 0) {
    throw new RangeError(`hexsig-hub: invalid maxCompressedBytes (${maxCompressedBytes})`);
  }
  const limit = Math.floor(maxBytes);
  // Transparent HTTP decompression guard: if payload lacks gzip magic 0x1f 0x8b,
  // validate against decompressed limit and return as-is.
  if (gzBytes.length === 1 && gzBytes[0] === 0x1f) {
    throw new Error('hexsig-hub: truncated gzip header');
  }
  // PR9993-B8-135: a 1-byte payload is neither a gzip stream nor a pack;
  // [0x41] used to fall through and decode to Uint8Array(0).
  if (gzBytes.length < 2) {
    throw new Error('hexsig-hub: truncated or invalid gzip input');
  }
  if (gzBytes.length >= 2 && !(gzBytes[0] === 0x1f && gzBytes[1] === 0x8b)) {
    if (gzBytes.length > limit) {
      throw new RangeError(`hexsig-hub: decompressed pack exceeds limit (${gzBytes.length} > ${limit})`);
    }
    return gzBytes;
  }
  if (gzBytes.length >= 2 && gzBytes[0] === 0x1f && gzBytes[1] === 0x8b && gzBytes.length < 18) {
    throw new Error('hexsig-hub: truncated gzip stream');
  }
  if (gzBytes.length > maxCompressedBytes) {
    throw new RangeError(`hexsig-hub: compressed pack exceeds limit (${gzBytes.length} > ${maxCompressedBytes})`);
  }

  const chunks = [];
  let total = 0;
  let finished = false;

  const gunzip = new Gunzip((chunk, final) => {
    if (chunk && chunk.length > 0) {
      total += chunk.length;
      if (total > limit) {
        throw new RangeError(`hexsig-hub: decompressed pack exceeds limit (${total} > ${limit})`);
      }
      chunks.push(chunk.slice());
    }
    if (final) finished = true;
  });

  // Member boundaries (input offset, output offset) for trailer verification.
  const memberStarts = [0];
  const memberOutStarts = [0];
  gunzip.onmember = (offset) => {
    memberStarts.push(offset);
    memberOutStarts.push(total);
  };

  // PR9993-B8-135: stream bounded slices with final=false and flush once with
  // final=true. Marking the last slice final stopped after the first member of
  // a multi-member stream: gzip(100 B) || gzip(25,000 B) returned 100 bytes
  // instead of 25,100. The streaming flush does not itself detect a cut
  // stream (a half-length member returned a partial 2,741 of 30,000 bytes),
  // so every member's CRC32/ISIZE trailer is verified below.
  // Regression: tests/audit-9993-j1-scanners.test.mjs.
  const SLICE = 4096;
  for (let off = 0; off < gzBytes.length; off += SLICE) {
    const end = Math.min(gzBytes.length, off + SLICE);
    gunzip.push(gzBytes.subarray(off, end), false);
  }
  gunzip.push(new Uint8Array(0), true);
  if (gzBytes.length > 0 && !finished) {
    throw new Error('hexsig-hub: truncated gzip stream');
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  verifyGzipMemberTrailers(gzBytes, out, memberStarts, memberOutStarts);
  return out;
}

let crc32Table = null;
function crc32(bytes) {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crc32Table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crc32Table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// RFC 1952: each member ends with CRC32 and ISIZE (uncompressed length mod
// 2^32) of that member's data. A stream cut inside a member, or one that lost
// its trailer, fails closed instead of publishing a partial pack.
function verifyGzipMemberTrailers(gzBytes, out, memberStarts, memberOutStarts) {
  const view = new DataView(gzBytes.buffer, gzBytes.byteOffset, gzBytes.byteLength);
  for (let i = 0; i < memberStarts.length; i++) {
    const end = i + 1 < memberStarts.length ? memberStarts[i + 1] : gzBytes.length;
    const outEnd = i + 1 < memberOutStarts.length ? memberOutStarts[i + 1] : out.length;
    if (!(end - 8 >= memberStarts[i] + 10) || outEnd < memberOutStarts[i]) {
      throw new Error('hexsig-hub: truncated gzip stream');
    }
    const data = out.subarray(memberOutStarts[i], outEnd);
    if (view.getUint32(end - 4, true) !== (data.length >>> 0) || view.getUint32(end - 8, true) !== crc32(data)) {
      throw new Error('hexsig-hub: gzip member trailer mismatch (truncated or corrupt stream)');
    }
  }
}

export function gunzipBounded(
  gzBytes,
  maxBytes = HSIG1_MAX_SLOT4_BYTES,
  maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES
) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`hexsig-hub: invalid maxBytes (${maxBytes})`);
  }
  const clamped = Math.min(Math.floor(maxBytes), HSIG1_MAX_SLOT4_BYTES);
  return gunzipWithLimit(gzBytes, clamped, maxCompressedBytes);
}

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

function sha256PureJs(bytes) {
  const len = bytes.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000) >>> 0;
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = (len + 9 + 63) & ~63;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes, 0);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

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
      const ch = (e & f) ^ (~e & g);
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

export async function computeSha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', bytes);
    const arr = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < arr.length; i++) {
      hex += arr[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
  return sha256PureJs(bytes);
}

function assertSafePackFile(file, packId) {
  if (typeof file !== 'string' || !SAFE_PACK_FILE_RE.test(file) || file.includes('..')) {
    throw new Error(`hexsig-hub: unsafe pack filename "${file}" for ${packId || 'unknown'}`);
  }
}

function assertSha256Field(value, fieldName, packId) {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw new Error(`hexsig-hub: missing or invalid ${fieldName} for ${packId || 'unknown'}`);
  }
}

/**
 * Validate a parsed hexsig-hub manifest object (strict filename & SHA-256 checks).
 */
export function validateHexSigHubManifest(manifest, { verifySha256 = true } = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('hexsig-hub: invalid manifest object');
  }
  if (manifest.schema !== HEXSIG_HUB_SCHEMA) {
    throw new Error(`hexsig-hub: unsupported manifest schema "${manifest.schema}"`);
  }
  if (manifest.format !== 'HSIG1') {
    throw new Error(`hexsig-hub: unsupported pack format "${manifest.format}"`);
  }
  if (!Array.isArray(manifest.packs)) {
    throw new Error('hexsig-hub: manifest.packs must be an array');
  }
  for (const p of manifest.packs) {
    if (!p || typeof p !== 'object' || typeof p.packId !== 'string' || p.packId.length === 0) {
      throw new Error('hexsig-hub: invalid pack entry in manifest');
    }
    assertSafePackFile(p.file, p.packId);
    if (verifySha256) {
      assertSha256Field(p.gzipSha256, 'gzipSha256', p.packId);
      assertSha256Field(p.rawSha256, 'rawSha256', p.packId);
    }
  }
  return manifest;
}

/**
 * Decompress, SHA-256 verify (Fail-Closed when verifySha256=true), and decode a single .hsig1.gz pack.
 */
export async function loadHexSigPack(packMeta, {
  gzBytes = null,
  fetchBytes = null,
  baseUrl = '',
  maxBytes = HSIG1_MAX_SLOT4_BYTES,
  maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES,
  verifySha256 = true,
} = {}) {
  if (!packMeta || typeof packMeta !== 'object') {
    throw new Error('hexsig-hub: packMeta is required');
  }
  assertSafePackFile(packMeta.file, packMeta.packId);
  if (verifySha256) {
    assertSha256Field(packMeta.gzipSha256, 'gzipSha256', packMeta.packId);
    assertSha256Field(packMeta.rawSha256, 'rawSha256', packMeta.packId);
  }

  let compressed = gzBytes;
  if (!compressed) {
    if (typeof fetchBytes !== 'function') {
      throw new Error('hexsig-hub: gzBytes or fetchBytes callback is required');
    }
    const target = baseUrl
      ? `${baseUrl.replace(/\/+$/, '')}/${packMeta.file}`
      : packMeta.file;
    compressed = await fetchBytes(target, packMeta);
  }
  if (!(compressed instanceof Uint8Array)) {
    compressed = new Uint8Array(compressed);
  }

  const isGzip = compressed.byteLength >= 2 && compressed[0] === 0x1f && compressed[1] === 0x8b;
  if (verifySha256 && isGzip) {
    const actualGzSha = await computeSha256Hex(compressed);
    if (actualGzSha.toLowerCase() !== packMeta.gzipSha256.toLowerCase()) {
      throw new Error(`hexsig-hub: gzip SHA-256 mismatch for ${packMeta.packId}`);
    }
  }

  const rawBytes = gunzipBounded(compressed, maxBytes, maxCompressedBytes);

  if (verifySha256) {
    const actualRawSha = await computeSha256Hex(rawBytes);
    if (actualRawSha.toLowerCase() !== packMeta.rawSha256.toLowerCase()) {
      throw new Error(`hexsig-hub: raw HSIG1 SHA-256 mismatch for ${packMeta.packId}`);
    }
  }

  const decoded = decodeHsig1Pack(rawBytes);
  return { meta: packMeta, rawBytes, decoded };
}

/**
 * Mount a validated HSIG1 binary blob into WASM Slot 4 (`hex_type_arena_alloc_slot(4, ...)` + `hex_hexsig_mount`).
 * Fail-closed: returns null if Slot 4 is unavailable/OOM or any WASM error/exception occurs (never leaks scratch).
 */
export function mountHexSigPackToWasm(rawBytes, decoded = null, opts = {}) {
  try {
    let ex = opts.wasmExports ?? getHexEngineExports(opts);
    if (
      !ex ||
      typeof ex.hex_hexsig_mount !== 'function' ||
      typeof ex.hex_hexsig_match_fn !== 'function' ||
      typeof ex.hex_type_arena_alloc_slot !== 'function' ||
      typeof ex.hex_engine_scratch_alloc !== 'function'
    ) {
      recordFallback('hexsig:exports_missing');
      return null;
    }
    if (!(rawBytes instanceof Uint8Array) || rawBytes.length > HSIG1_MAX_SLOT4_BYTES) {
      recordFallback('hexsig:invalid_arg');
      return null;
    }

    const parsed = decoded || decodeHsig1Pack(rawBytes);

    // Strictly allocate pack in dedicated Slot 4 so scratch arena can always be reset safely per query
    let packPtr = ex.hex_type_arena_alloc_slot(4, rawBytes.length) >>> 0;
    if (!packPtr) {
      recordFallback('hexsig:oom');
      return null;
    }

    // Re-read ex.memory.buffer after arena allocation (memory.grow detach safety)
    new Uint8Array(ex.memory.buffer).set(rawBytes, packPtr);
    const mountStatus = ex.hex_hexsig_mount(packPtr, rawBytes.length);
    if (mountStatus !== 0) {
      recordFallback(`hexsig:wasm_status_${mountStatus}`);
      return null;
    }
    recordWasmCall('hexsig');

    const textDecoder = new TextDecoder();

    // REG-HEXSIG-STALE-MOUNT: the pack lives in the memory of the instance it
    // was mounted on. After a trap anywhere replaced that instance, matchFn kept
    // matching on the dropped, possibly corrupt one. Mount the pack again on the
    // live instance first. Test: tests/wasm-trap-recovery.test.mjs.
    function remountIfReplaced() {
      const live = opts.wasmExports ?? getHexEngineExports(opts);
      if (live === ex) return true;
      if (!live) return false;
      const ptr = live.hex_type_arena_alloc_slot(4, rawBytes.length) >>> 0;
      if (!ptr) return false;
      new Uint8Array(live.memory.buffer).set(rawBytes, ptr);
      if (live.hex_hexsig_mount(ptr, rawBytes.length) !== 0) return false;
      ex = live;
      packPtr = ptr;
      return true;
    }

    function matchFn(codeBytes, archId) {
      try {
        if (!(codeBytes instanceof Uint8Array) || codeBytes.length < 4) {
          return { matched: false, symbolName: null, confidence: 0, status: 0, entryIndex: -1 };
        }
        if (!remountIfReplaced()) {
          recordFallback('hexsig:remount_failed');
          return { matched: false, symbolName: null, confidence: 0, status: 0, entryIndex: -1 };
        }
        if (typeof ex.hex_engine_scratch_reset === 'function') {
          ex.hex_engine_scratch_reset();
        }
        const codePtr = ex.hex_engine_scratch_alloc(codeBytes.length, 8) >>> 0;
        const outPtr = ex.hex_engine_scratch_alloc(HSIG1_MATCH_RESULT_SIZE, 8) >>> 0;
        if (!codePtr || !outPtr) {
          recordFallback('hexsig:oom');
          return { matched: false, symbolName: null, confidence: 0, status: 0, entryIndex: -1 };
        }
        new Uint8Array(ex.memory.buffer).set(codeBytes, codePtr);
        const useCross = (opts.normalizationMode === 'cross-toolchain' || parsed.normalizationMode === 'cross-toolchain')
          && typeof ex.hex_hexsig_match_fn_ex === 'function';
        const st = useCross
          ? ex.hex_hexsig_match_fn_ex(codePtr, codeBytes.length, codeBytes.length, archId >>> 0, 1, 0, outPtr)
          : ex.hex_hexsig_match_fn(codePtr, codeBytes.length, archId >>> 0, outPtr);
        if (st !== 0) {
          recordFallback(`hexsig:wasm_status_${st}`);
          return { matched: false, symbolName: null, confidence: 0, status: 0, entryIndex: -1 };
        }
        recordWasmCall('hexsig');
        const res = decodeMatchResult32(new Uint8Array(ex.memory.buffer, outPtr, HSIG1_MATCH_RESULT_SIZE));
        const matched = (res.status === 1 || res.status === 2) && res.entryIndex < parsed.entryCount;
        let symbolName = null;
        if (matched) {
          if (parsed.entries[res.entryIndex]) {
            symbolName = parsed.entries[res.entryIndex].symbolName;
          } else if (res.nameOff !== 0xffffffff && res.nameLen > 0) {
            symbolName = textDecoder.decode(
              rawBytes.subarray(parsed.strPoolOff + res.nameOff, parsed.strPoolOff + res.nameOff + res.nameLen)
            );
          }
        }
        return {
          engine: 'wasm',
          matched,
          symbolName,
          confidence: res.confidence,
          runnerUpConf: res.runnerUpConf,
          status: res.status,
          entryIndex: matched ? res.entryIndex : -1,
          libId: res.libId,
          wasmResult: res,
        };
      } catch (err) {
        recordFallback('hexsig:wasm_exception', err);
        return { matched: false, symbolName: null, confidence: 0, status: 0, entryIndex: -1 };
      }
    }

    return {
      engine: 'wasm',
      usesSlot4: true,
      get packPtr() { return packPtr; },
      packLen: rawBytes.length,
      decoded: parsed,
      matchFn,
    };
  } catch (err) {
    recordFallback('hexsig:wasm_exception', err);
    return null;
  }
}

/**
 * High-level runtime hub loader supporting both HexSigIndex (JS) and WASM Slot 4 mounting,
 * with fail-closed offline degradation.
 */
export function createHexSigHubLoader({ manifest, baseUrl = '', fetchBytes = null, verifySha256 = true } = {}) {
  const validManifest = validateHexSigHubManifest(manifest, { verifySha256 });
  const packMap = new Map();
  for (const p of validManifest.packs) {
    packMap.set(p.packId, p);
  }
  const cache = new Map();

  return {
    manifest: validManifest,

    listPacks(archFilter = null) {
      if (!archFilter) return validManifest.packs.slice();
      return validManifest.packs.filter((p) => p.arch === archFilter || p.archMask === archFilter);
    },

    async loadPack(packId, opts = {}) {
      const effectiveVerify = opts.verifySha256 ?? verifySha256;
      if (cache.has(packId)) {
        const entry = cache.get(packId);
        if (!effectiveVerify || entry.verified) return entry.loaded;
      }
      const meta = packMap.get(packId);
      if (!meta) throw new Error(`hexsig-hub: unknown packId "${packId}"`);
      const loaded = await loadHexSigPack(meta, {
        baseUrl,
        fetchBytes,
        verifySha256,
        ...opts,
      });
      cache.set(packId, { loaded, verified: Boolean(effectiveVerify) });
      return loaded;
    },

    async mountToIndex(packIds = null, opts = {}) {
      const { failClosed = true, ...loadOpts } = opts;
      const ids = [...new Set(packIds || validManifest.packs.map((p) => p.packId))];
      const entries = [];
      const libs = [];
      for (const id of ids) {
        try {
          const { meta, decoded } = await this.loadPack(id, loadOpts);
          libs[meta.libId] = {
            libId: meta.libId,
            packId: meta.packId,
            vendor: meta.vendor,
            kind: meta.libKind,
            libName: meta.libName,
            format: meta.format, platforms: meta.platforms, sourceSig: meta.sourceSig,
            autoMounted: packIds == null,
          };
          for (const e of decoded.entries) {
            entries.push(e);
          }
        } catch (err) {
          if (!failClosed) throw err;
          recordFallback('hexsig:load_failed');
        }
      }
      return new HexSigIndex(entries, libs);
    },

    async mountToWasm(packId, opts = {}) {
      const { failClosed = true, ...loadOpts } = opts;
      try {
        const { rawBytes, decoded } = await this.loadPack(packId, loadOpts);
        return mountHexSigPackToWasm(rawBytes, decoded, opts);
      } catch (err) {
        if (!failClosed) throw err;
        recordFallback('hexsig:load_failed');
        return null;
      }
    },
  };
}


// Compatibility with catalogs published before target metadata was explicit.
// Exact source identifiers, not substring matches against user-supplied titles.
const LEGACY_CATALOG = [
  ['elf_arm_64_android-ndk.sig', 'android-ndk-arm64', 'elf', ['android']],
  ['elf_x86_64_android-ndk.sig', 'android-ndk-x64', 'elf', ['android']],
  ['elf_x86_64_ubuntu-openssl.sig', 'ubuntu-openssl-x64', 'elf', ['linux']],
  ['elf_x86_64_ubuntu-libc++-15.sig', 'ubuntu-libcxx15-x64', 'elf', ['linux']],
  ['elf_x86_64_fedora-zlib.sig', 'fedora-zlib-x64', 'elf', ['linux']],
  ['elf_x86_64_ubuntu-libgcc-12.sig', 'ubuntu-libgcc12-x64', 'elf', ['linux']],
  [null, 'ios-arm64-macho', 'macho', ['ios', 'ios-simulator', 'macos']],
];
const LEGACY_CATALOG_TARGETS = new Map();
for (const [source, id, format, platforms] of LEGACY_CATALOG) {
  const target = { format, platforms };
  if (source) LEGACY_CATALOG_TARGETS.set(source, target);
  LEGACY_CATALOG_TARGETS.set(id, target); // older mounted-index records retain only the canonical id
}

function normalizeSignatureFormat(value) {
  const id = String(value || '').trim().toLowerCase();
  if (/^mach[-_ ]?o(?:$|[ (])/.test(id)) return 'macho';
  if (/^elf(?:$|[ (]|32|64)/.test(id)) return 'elf';
  if (/^pe(?:$|[ (]|32\+?$|64$)/.test(id)) return 'pe';
  return id;
}

// The Mach-O parser says "iOS Simulator", the catalogs say "ios-simulator".
function normalizeSignaturePlatform(value) {
  return String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
}

// Returns -1 for an inadmissible auto match. A manually imported legacy
// index may not carry target metadata: the caller explicitly chose it, and
// existing no-metadata imports retain their semantics.
export function hexSigTargetScore(pack, target, { explicitImport = false } = {}) {
  const normFmt = normalizeSignatureFormat(target?.format);
  const normPlat = normalizeSignaturePlatform(target?.platform);
  const legacy = LEGACY_CATALOG_TARGETS.get(pack?.sourceSig) || LEGACY_CATALOG_TARGETS.get(pack?.packId);
  const pFmt = normalizeSignatureFormat(pack?.format || legacy?.format);
  if (!explicitImport && !normFmt) return -1;
  if (normFmt && pFmt !== normFmt && !(explicitImport && !pFmt)) return -1;
  const pPlats = Array.isArray(pack?.platforms)
    ? pack.platforms.map(normalizeSignaturePlatform)
    : (legacy?.platforms || []);
  // apple and sysv are generic labels emitted by Mach-O and ELF parsers;
  // neither proves a specific OS. Format filtering still applies.
  const genericPlatform = ['apple', 'darwin', 'sysv', 'unknown'].includes(normPlat);
  if (normPlat && !genericPlatform && (!explicitImport || pPlats.length) && !pPlats.includes(normPlat)) return -1;
  return 100 + (normFmt && pFmt === normFmt ? 200 : 0)
    + (normPlat && pPlats.includes(normPlat) ? 150 : 0);
}

/**
 * Select and rank HEX-SIG packs from a validated manifest for a target binary.
 * Automatically mounted packs must be compatible, not merely lower ranked.
 * Explicit/manual imports bypass this selector.
 */
export function selectHexSigPacksForBinary(manifest, {
  arch = 'arm64',
  format = '',
  platform = '',
} = {}) {
  const packs = Array.isArray(manifest?.packs) ? manifest.packs : [];
  const normalizePackArch = (raw) => {
    const a = String(raw || '').trim().toLowerCase();
    if (a === 'x86_64' || a === 'x86-64' || a === 'amd64' || a === 'x64') return 'x64';
    if (a === 'aarch64' || a === 'arm64' || a === 'arm64e' || a === 'arm64_32') return 'arm64';
    if (a === 'i386' || a === 'i686' || a === 'x86') return 'x86';
    if (a === 'armv7' || a === 'armv7a' || a === 'armv7s' || a === 'armv8' || a === 'arm' || a === 'arm32') return 'arm32';
    return a;
  };
  const normArch = normalizePackArch(arch);
  const scored = [];
  for (const p of packs) {
    const pArch = normalizePackArch(p.arch);
    if (normArch && pArch && pArch !== normArch) continue;
    const score = hexSigTargetScore(p, { format, platform });
    if (score < 0) continue;
    scored.push({ pack: p, score });
  }
  scored.sort((a, b) => (b.score - a.score) || (() => { const sa = String(a.pack.packId); const sb = String(b.pack.packId); return sa < sb ? -1 : sa > sb ? 1 : 0; })());
  return scored.map((s) => s.pack);
}
