/**
 * WASM-first HEX-SIG & ARM64 glibc structural signature runner.
 *
 * Works identically in Browser / iPad Safari / Userscript and Node.js:
 * - Zero direct imports of hex-engine-wasm.js (routes exclusively through hex-engine-bridge.js)
 * - Zero node:zlib / node:path / node:url / Buffer / DecompressionStream dependencies
 * - Zero whole-file file.arrayBuffer() allocations (chunked bounded app.backend.readAt only)
 * - 2-phase sequential Slot 4 pack mounting + cross-pack longest-match & ambiguity merge
 * - Full integer structural feature extraction & scoring/margin gates in WASM
 */

import {
  HEX_SIG_ARCH_ARM64,
  HEX_SIG_FLAG_CROSS_TOOLCHAIN,
  HEX_SIG_FLAG_STRIP_LANDING_PADS,
  HEX_SIG_FLAG_SHORT_STUB_GUARD,
  HEX_SIG_FLAG_HASH_PREFILTER,
  HEX_SIG_MATCH_PROLOGUE,
  HEX_SIG_MATCH_FULL,
  HEX_SIG_MATCH_AMBIGUOUS,
  HEX_STRUCT_PASS_STRING,
  HEX_STRUCT_PASS_SYSCALL,
  HEX_STRUCT_PASS_SEQ20,
  HEX_STRUCT_PASS_CALLGRAPH,
  HEX_STRUCT_PASS_HSIG_VERIFY,
  HEX_STRUCT_CAND_HAS_REC,
  HEX_STRUCT_GROUP_PASS,
  ensureHexSigWasmReady,
  hexsigStripArm64LandingPads,
  hexsigNormalizeArm64Ex,
  hexsigMountPack,
  hexsigMatchBatch,
  hexsigMatchFnCandidates,
  hexsigExtractArm64StructFeaturesBatch,
  hexsigScoreStructBatch,
} from '../../core/hex-engine-bridge.js';
import { crc16Ccitt } from './hex-sig-extractor.js';
import { HSIG1_MAX_SLOT4_BYTES, decodeHsig1Pack } from './hex-sig-pack.js';
import { gunzipWithLimit, computeSha256Hex } from './hexsig-hub-loader.js';
import { recordFallback } from '../../core/wasm-telemetry.js';

const HEX_SIG_CAND_MATCH_FULL = 1;
const HEX_SIG_CAND_MATCH_PROLOGUE = 2;
const HEX_SIG_CAND_MATCH_VERSION_MASKED = 4;
const GENERIC_NAME_RE = /^(?:(?:sub|fun|fn|func|loc|nullsub|unk)_[0-9a-f]+|unnamed_.*)$/i;
const SAFE_PACK_FILE_RE = /^[A-Za-z0-9._-]+\.hsig1\.gz$/;
const SAFE_STRUCT_FILE_RE = /^[A-Za-z0-9._-]+\.json\.gz$/;
const SAFE_MANIFEST_FILE_RE = /^[A-Za-z0-9._-]+\.json$/;
const MAX_FUNCTIONS_SCAN = 8000;
const PROLOGUE_READ_LEN = 192;
const MAX_STRUCT_DB_RAW_BYTES = 4 * 1024 * 1024;
const MAX_STRUCT_DB_GZ_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_RODATA_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_FN_STRUCT_READ_BYTES = 16384;
const IO_CHUNK_BYTES = 128 * 1024;
const EXTRACT_BYTE_BUDGET = 96 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_GROUP_MARGIN_X1000 = 120;
const DEFAULT_MIN_CONFIDENCE = 800;

const textDecoder = new TextDecoder('utf-8');
const FNV64_OFFSET = 0xcbf29ce484222325n;

function ownProp(obj, key) {
  return obj != null && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function stripArm64LandingPads(bytes, maxSkip = 2) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) {
    return { bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(0), skippedBytes: 0, skippedCount: 0 };
  }
  const skippedBytes = hexsigStripArm64LandingPads(bytes, maxSkip);
  return {
    bytes: skippedBytes > 0 ? bytes.subarray(skippedBytes) : bytes,
    skippedBytes,
    skippedCount: skippedBytes >>> 2,
  };
}

export function normalizeArm64Slice(bytes, maxBytes = 32) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) {
    return { pattern: new Uint8Array(32), mask: new Uint8Array(32), hash64: FNV64_OFFSET, patternHash64: FNV64_OFFSET, len: 0, length: 0 };
  }
  const effMax = Math.min(32, Math.max(4, maxBytes & ~3));
  const slice = bytes.subarray(0, Math.min(bytes.length, effMax));
  const res = hexsigNormalizeArm64Ex(slice, HEX_SIG_FLAG_CROSS_TOOLCHAIN);
  if (!res) {
    return { pattern: new Uint8Array(32), mask: new Uint8Array(32), hash64: FNV64_OFFSET, patternHash64: FNV64_OFFSET, len: 0, length: 0 };
  }
  const len = slice.length & ~3;
  return {
    pattern: res.norm,
    mask: res.mask,
    hash64: res.hash64,
    patternHash64: res.hash64,
    len,
    length: len,
  };
}

export function computeArm64TailCrc16(bytes, tailOffset, tailLen, normalizerVersion = 2) {
  if (normalizerVersion !== 1 && normalizerVersion !== 2) return null;
  if (
    !(bytes instanceof Uint8Array)
    || !Number.isSafeInteger(tailOffset) || tailOffset < 0
    || !Number.isSafeInteger(tailLen) || tailLen <= 0
    || tailOffset + tailLen > bytes.length
  ) {
    return null;
  }
  // Normalize continuously across the entire tail window (carrying ADRP register state across 32B boundaries)
  // with exact parity to C++ compute_normalized_tail_crc16(HEX_SIG_FLAG_CROSS_TOOLCHAIN).
  const normBuf = new Uint8Array(tailLen);
  const aligned = tailLen & ~3;
  let adrpRegMask = 0;
  for (let off = 0; off < aligned; off += 4) {
    if (normalizerVersion === 1 && (off & 31) === 0) adrpRegMask = 0;
    const srcOff = tailOffset + off;
    const w = (
      bytes[srcOff]
      | (bytes[srcOff + 1] << 8)
      | (bytes[srcOff + 2] << 16)
      | (bytes[srcOff + 3] << 24)
    ) >>> 0;
    let mask = 0xffffffff;
    if (((w & 0x9f000000) >>> 0) === 0x90000000) {
      mask = 0x9f00001f;
      const rd = w & 31;
      if (rd < 31) adrpRegMask |= (1 << rd);
    } else if (((w & 0x9f000000) >>> 0) === 0x10000000) {
      mask = 0x9f00001f;
      const rd = w & 31;
      if (rd < 31) adrpRegMask &= ~(1 << rd);
    } else if ((w & 0x7c000000) === 0x14000000) {
      mask = 0xfc000000;
      if ((w >>> 31) !== 0) adrpRegMask &= ~0x4007ffff;
    } else if (((w & 0xfffffc1f) >>> 0) === 0xd63f0000) {
      adrpRegMask &= ~0x4007ffff;
    } else if (((w & 0xff000010) >>> 0) === 0x54000000) {
      mask = 0xff00001f;
    } else if ((w & 0x7e000000) === 0x34000000) {
      mask = 0xff00001f;
    } else if ((w & 0x7e000000) === 0x36000000) {
      mask = 0xfff8001f;
    } else if ((w & 0x3b000000) === 0x18000000) {
      mask = 0xff00001f;
      const isFp = (w & 0x04000000) !== 0;
      const isPrfm = !isFp && (w >>> 30) === 3;
      if (!isFp && !isPrfm) {
        const rt = w & 31;
        if (rt < 31) adrpRegMask &= ~(1 << rt);
      }
    } else if ((w & 0x1f800000) === 0x11000000) {
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      if (rn < 31 && (adrpRegMask & (1 << rn)) !== 0) {
        mask = 0xff8003ff;
      }
      if (rd < 31) adrpRegMask &= ~(1 << rd);
    } else if ((w & 0x3b000000) === 0x39000000) {
      const rn = (w >>> 5) & 31;
      const rt = w & 31;
      if (rn < 31 && (adrpRegMask & (1 << rn)) !== 0) {
        mask = 0xffc003ff;
      }
      const opc = (w >>> 22) & 3;
      const isFp = (w & 0x04000000) !== 0;
      const isPrfm = !isFp && (w >>> 30) === 3 && opc === 2;
      if (!isFp && !isPrfm && opc !== 0 && rt < 31) {
        adrpRegMask &= ~(1 << rt);
      }
    } else if ((w & 0x3a000000) === 0x28000000) {
      const isFp = (w & 0x04000000) !== 0;
      const isLoad = (w & 0x00400000) !== 0;
      if (!isFp && isLoad) {
        const rt = w & 31;
        const rt2 = (w >>> 10) & 31;
        if (rt < 31) adrpRegMask &= ~(1 << rt);
        if (rt2 < 31) adrpRegMask &= ~(1 << rt2);
      }
      const wbMode = (w >>> 23) & 3;
      if (wbMode === 1 || wbMode === 3) {
        const rn = (w >>> 5) & 31;
        if (rn < 31) adrpRegMask &= ~(1 << rn);
      }
    } else if ((w & 0x3b000000) === 0x38000000) {
      const opc = (w >>> 22) & 3;
      const isFp = (w & 0x04000000) !== 0;
      const isPrfm = !isFp && (w >>> 30) === 3 && opc === 2;
      if (!isFp && !isPrfm && opc !== 0) {
        const rt = w & 31;
        if (rt < 31) adrpRegMask &= ~(1 << rt);
      }
      if (normalizerVersion !== 1 && (w & 0x00200400) === 0x00000400) {
        const rn = (w >>> 5) & 31;
        if (rn < 31) adrpRegMask &= ~(1 << rn);
      }
    } else if (
      (w & 0x1f800000) === 0x12800000
      || (w & 0x1f000000) === 0x0a000000
      || (w & 0x1f000000) === 0x0b000000
    ) {
      const rd = w & 31;
      if (rd < 31) adrpRegMask &= ~(1 << rd);
    }
    const nw = (w & mask) >>> 0;
    normBuf[off] = nw & 0xff;
    normBuf[off + 1] = (nw >>> 8) & 0xff;
    normBuf[off + 2] = (nw >>> 16) & 0xff;
    normBuf[off + 3] = (nw >>> 24) & 0xff;
  }
  for (let k = aligned; k < tailLen; k++) {
    normBuf[k] = bytes[tailOffset + k];
  }
  return crc16Ccitt(normBuf);
}

function isNodeRuntime() {
  return typeof globalThis.process !== 'undefined' && Boolean(globalThis.process?.versions?.node);
}

let cachedNodeFs = null;
async function getNodeFs() {
  if (cachedNodeFs) return cachedNodeFs;
  if (!isNodeRuntime()) return null;
  try {
    const builtin = globalThis.process?.getBuiltinModule?.('node:fs');
    if (builtin && typeof builtin.readFileSync === 'function') {
      cachedNodeFs = builtin;
      return cachedNodeFs;
    }
  } catch { recordFallback('hexsig-wasm-runner:catch_L138'); /* fallback below */ }
  try {
    // Avoid static literal 'node:fs' so esbuild browser bundling does not fail.
    const modName = ['node', 'fs'].join(':');
    const mod = await import(/* @vite-ignore */ modName);
    cachedNodeFs = mod?.default || mod || null;
    return cachedNodeFs;
  } catch {
    return null;
  }
}

function isSafeFilename(name, regex) {
  return typeof name === 'string' && regex.test(name) && !name.includes('..') && !name.includes('/') && !name.includes('\\');
}

function isGzipMagic(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function resolveBrowserHubBaseUrl() {
  const apiBase = typeof globalThis.__HEX_API_BASE__ === 'string' && globalThis.__HEX_API_BASE__
    ? globalThis.__HEX_API_BASE__.replace(/\/+$/, '')
    : '';
  if (apiBase) return `${apiBase}/hexsig-hub`;
  if (typeof globalThis.location !== 'undefined' && typeof globalThis.location.pathname === 'string') {
    const p = globalThis.location.pathname;
    if (p.startsWith('/embed/')) return '/hexsig-hub';
  }
  return './hexsig-hub';
}

async function fetchBytesBrowser(url, fetchImpl, maxBytes = MAX_STRUCT_DB_RAW_BYTES) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== 'function') return null;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch { recordFallback('hexsig-wasm-runner:catch_L174'); /* ignore */ } }, FETCH_TIMEOUT_MS) : null;
  try {
    const res = ctrl ? await fn(url, { signal: ctrl.signal }) : await fn(url);
    if (!res || !res.ok) return null;
    const clHeader = res.headers?.get?.('content-length');
    if (clHeader != null) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) return null;
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { recordFallback('hexsig-wasm-runner:catch_L193'); /* ignore */ }
          return null;
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    }
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) return null;
    return new Uint8Array(ab);
  } catch {
    return null;
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

async function readPackAssetBytes(filename, { fetchImpl = null, baseUrl = null, hubDir = null } = {}, maxBytes = MAX_STRUCT_DB_RAW_BYTES) {
  if (isNodeRuntime() && !fetchImpl && !baseUrl) {
    const fsMod = await getNodeFs();
    if (!fsMod) return null;
    try {
      const target = hubDir
        ? `${String(hubDir).replace(/\/+$/, '')}/${filename}`
        : new URL(`./packs/${filename}`, import.meta.url);
      const data = fsMod.readFileSync(target);
      const u8 = data instanceof Uint8Array
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      return u8.length <= maxBytes ? u8 : null;
    } catch {
      return null;
    }
  }

  const primaryBase = (baseUrl || resolveBrowserHubBaseUrl()).replace(/\/+$/, '');
  const primary = await fetchBytesBrowser(`${primaryBase}/${filename}`, fetchImpl, maxBytes);
  if (primary) return primary;

  if (!baseUrl) {
    const fallbackName = filename === 'glibc-manifest.json' ? 'manifest.json' : filename;
    return fetchBytesBrowser(`./js/analysis/signature/packs/${fallbackName}`, fetchImpl, maxBytes);
  }
  return null;
}

let cachedPacksPromise = null;
let cachedStructDbPromise = null;

export function clearHexSigRunnerCache() {
  cachedPacksPromise = null;
  cachedStructDbPromise = null;
}

export async function loadLocalArm64Packs(opts = {}) {
  const useCache = !opts.fetchImpl && !opts.baseUrl && !opts.hubDir && !opts.bypassCache;
  if (useCache && cachedPacksPromise) return cachedPacksPromise;

  const loader = (async () => {
    const manifestName = (isNodeRuntime() && !opts.fetchImpl && !opts.baseUrl)
      ? 'manifest.json'
      : 'glibc-manifest.json';
    if (!isSafeFilename(manifestName, SAFE_MANIFEST_FILE_RE)) return { packs: [], entries: [] };
    const manifestBytes = await readPackAssetBytes(manifestName, opts, MAX_MANIFEST_BYTES);
    if (!manifestBytes) return { packs: [], entries: [] };

    let manifest;
    try {
      manifest = JSON.parse(textDecoder.decode(manifestBytes));
    } catch {
      return { packs: [], entries: [] };
    }
    if (!manifest || !Array.isArray(manifest.packs)) return { packs: [], entries: [] };

    const packs = [];
    const entries = [];
    for (const meta of manifest.packs) {
      if (!meta || meta.arch !== 'arm64' || !isSafeFilename(meta.file, SAFE_PACK_FILE_RE)) continue;
      const gzBytes = await readPackAssetBytes(meta.file, opts, HSIG1_MAX_SLOT4_BYTES * 2);
      if (!gzBytes) continue;
      try {
        const gzipped = isGzipMagic(gzBytes);
        const expectedGzSha = (typeof meta.gzipSha256 === 'string' && meta.gzipSha256.length === 64)
          ? meta.gzipSha256.toLowerCase()
          : null;
        const expectedRawSha = (typeof meta.rawSha256 === 'string' && meta.rawSha256.length === 64)
          ? meta.rawSha256.toLowerCase()
          : null;

        if (gzipped && expectedGzSha) {
          if (await computeSha256Hex(gzBytes) !== expectedGzSha) continue;
        } else if (!gzipped && !expectedRawSha && expectedGzSha) {
          // Transparently decompressed payload without rawSha256 cannot be verified -> fail-closed
          continue;
        }
        const rawBytes = gunzipWithLimit(gzBytes, HSIG1_MAX_SLOT4_BYTES, HSIG1_MAX_SLOT4_BYTES * 2);
        if (expectedRawSha) {
          if (await computeSha256Hex(rawBytes) !== expectedRawSha) continue;
        }
        const decoded = decodeHsig1Pack(rawBytes);
        packs.push({
          packId: meta.packId || meta.file,
          meta,
          rawBytes,
          decoded,
        });
        for (const e of decoded.entries) entries.push(e);
      } catch { recordFallback('hexsig-wasm-runner:catch_L306');
        /* fail-closed per pack */
      }
    }
    return { packs, entries };
  })();

  const cached = loader.then(
    (res) => {
      if (useCache && (!res || !Array.isArray(res.packs) || res.packs.length === 0) && cachedPacksPromise === cached) {
        cachedPacksPromise = null;
      }
      return res;
    },
    (err) => {
      if (useCache && cachedPacksPromise === cached) cachedPacksPromise = null;
      throw err;
    },
  );
  if (useCache) cachedPacksPromise = cached;
  return cached;
}

export async function loadGlibcStructDb(opts = {}) {
  const useCache = !opts.fetchImpl && !opts.baseUrl && !opts.hubDir && !opts.bypassCache;
  if (useCache && cachedStructDbPromise) return cachedStructDbPromise;

  const loader = (async () => {
    const manifestName = (isNodeRuntime() && !opts.fetchImpl && !opts.baseUrl)
      ? 'manifest.json'
      : 'glibc-manifest.json';
    let expectedGzSha = null;
    let expectedRawSha = null;
    let structFile = 'glibc-arm64-struct.json.gz';

    const manifestBytes = await readPackAssetBytes(manifestName, opts, MAX_MANIFEST_BYTES);
    if (manifestBytes) {
      try {
        const manifest = JSON.parse(textDecoder.decode(manifestBytes));
        if (manifest?.structDb && typeof manifest.structDb.file === 'string') {
          if (!isSafeFilename(manifest.structDb.file, SAFE_STRUCT_FILE_RE)) return null;
          structFile = manifest.structDb.file;
          if (typeof manifest.structDb.gzipSha256 === 'string' && manifest.structDb.gzipSha256.length === 64) {
            expectedGzSha = manifest.structDb.gzipSha256.toLowerCase();
          }
          if (typeof manifest.structDb.rawSha256 === 'string' && manifest.structDb.rawSha256.length === 64) {
            expectedRawSha = manifest.structDb.rawSha256.toLowerCase();
          }
        }
      } catch { recordFallback('hexsig-wasm-runner:catch_L355'); /* ignore */ }
    }
    if (!isSafeFilename(structFile, SAFE_STRUCT_FILE_RE)) return null;

    const gzBytes = await readPackAssetBytes(structFile, opts, MAX_STRUCT_DB_RAW_BYTES);
    if (!gzBytes) return null;
    try {
      const gzipped = isGzipMagic(gzBytes);
      if (gzipped && expectedGzSha) {
        if (await computeSha256Hex(gzBytes) !== expectedGzSha) return null;
      } else if (!gzipped && !expectedRawSha && expectedGzSha) {
        // Transparently decompressed struct DB without rawSha256 -> fail-closed
        return null;
      }
      const rawBytes = gunzipWithLimit(gzBytes, MAX_STRUCT_DB_RAW_BYTES, MAX_STRUCT_DB_GZ_BYTES);
      if (expectedRawSha) {
        if (await computeSha256Hex(rawBytes) !== expectedRawSha) return null;
      }
      return JSON.parse(textDecoder.decode(rawBytes));
    } catch {
      return null;
    }
  })();

  const cached = loader.then(
    (res) => {
      if (useCache && res == null && cachedStructDbPromise === cached) {
        cachedStructDbPromise = null;
      }
      return res;
    },
    (err) => {
      if (useCache && cachedStructDbPromise === cached) cachedStructDbPromise = null;
      throw err;
    },
  );
  if (useCache) cachedStructDbPromise = cached;
  return cached;
}

function isUnnamed(name) {
  return !name || GENERIC_NAME_RE.test(name);
}

function readAsciiCStringAt(buf, off, maxLen = 128) {
  if (!(buf instanceof Uint8Array) || off < 0 || off >= buf.length) return null;
  let end = off;
  const lim = Math.min(buf.length, off + maxLen);
  while (end < lim && buf[end] !== 0) {
    const c = buf[end];
    if (c < 0x09 || (c > 0x0d && c < 0x20) || c > 0x7e) return null;
    end++;
  }
  if (end === lim || end - off < 5) return null;
  return textDecoder.decode(buf.subarray(off, end));
}

async function readBoundedBytes(backend, va, len) {
  if (!backend || typeof backend.readAt !== 'function' || len <= 0) return null;
  try {
    const r = await backend.readAt(va, len);
    if (r instanceof Uint8Array && r.length > 0) return r;
    if (r?.found && r.bytes instanceof Uint8Array && r.bytes.length > 0) {
      return r.bytes;
    }
  } catch { recordFallback('hexsig-wasm-runner:catch_L420'); /* ignore */ }
  return null;
}

async function readSectionBounded(backend, region, maxBytes) {
  if (!region || region.size <= 0n || maxBytes <= 0) return null;
  const total = Number(region.size < BigInt(maxBytes) ? region.size : BigInt(maxBytes));
  if (total <= 0) return null;
  const out = new Uint8Array(total);
  const chunk = 65536;
  let off = 0;
  while (off < total) {
    const want = Math.min(chunk, total - off);
    const b = await readBoundedBytes(backend, region.vmAddr + BigInt(off), want);
    if (!b || b.length === 0) break;
    const take = Math.min(b.length, want);
    out.set(b.subarray(0, take), off);
    off += take;
    if (take < want) break;
  }
  return off > 0 ? out.subarray(0, off) : null;
}

/**
 * Chunked bounded reader for sorted function spans inside executable regions.
 * Collapses thousands of individual per-function backend.readAt calls into
 * ~tens of 128 KiB window reads, while still falling back to single-span reads
 * for sparse synthetic mocks.
 */
class ChunkedCodeReader {
  constructor(backend) {
    this.backend = backend;
    this.winStart = 0n;
    this.winEnd = 0n;
    this.winBytes = null;
  }

  async readSlice(va, len, regionEnd) {
    if (len <= 0) return null;
    const end = va + BigInt(len);
    if (this.winBytes && va >= this.winStart && end <= this.winEnd) {
      const off = Number(va - this.winStart);
      return this.winBytes.subarray(off, off + len);
    }
    const maxAvail = (regionEnd != null && regionEnd > va)
      ? Number(regionEnd - va > BigInt(IO_CHUNK_BYTES) ? BigInt(IO_CHUNK_BYTES) : (regionEnd - va))
      : len;
    const want = Math.max(len, Math.min(IO_CHUNK_BYTES, maxAvail));
    const fetched = await readBoundedBytes(this.backend, va, want);
    if (!fetched || fetched.length === 0) return null;
    if (fetched.length >= len) {
      this.winStart = va;
      this.winEnd = va + BigInt(fetched.length);
      this.winBytes = fetched;
      return fetched.subarray(0, len);
    }
    return fetched;
  }

  clear() {
    this.winBytes = null;
    this.winStart = 0n;
    this.winEnd = 0n;
  }
}

function resolveFunctionEnd(symbols, va, nextVa, regEnd) {
  const fnInfo = typeof symbols.functionAt === 'function' ? symbols.functionAt(va) : null;
  let bound = null;
  if (fnInfo?.end != null) {
    bound = BigInt(fnInfo.end);
  } else if (typeof symbols.functionWindowBound === 'function') {
    const wb = symbols.functionWindowBound(va);
    if (wb != null) bound = BigInt(wb);
  }
  if (bound == null || bound <= va) bound = nextVa;
  if (regEnd != null && bound > regEnd) bound = regEnd;
  if (nextVa != null && nextVa > va && bound > nextVa) bound = nextVa;
  return bound;
}

/**
 * Merge per-pack WASM batch results across multiple packs:
 * - Longest prologueLen wins.
 * - At equal longest prologueLen, AMBIGUOUS overrides unique match.
 * - Two or more distinct symbol names at the same longest prologueLen become AMBIGUOUS.
 */
export function mergeMultiPackMatchResults(packBatchResults) {
  if (!Array.isArray(packBatchResults) || packBatchResults.length === 0) return [];
  const fnCount = packBatchResults[0].results.length;
  const merged = new Array(fnCount);

  for (let i = 0; i < fnCount; i++) {
    let bestPlen = 0;
    let bestName = null;
    let bestConf = 0;
    let bestTailMatched = false;
    let ambiguous = false;

    for (const { pack, results } of packBatchResults) {
      const r = results[i];
      if (!r) continue;
      const st = r.status;
      if (st !== HEX_SIG_MATCH_PROLOGUE && st !== HEX_SIG_MATCH_FULL && st !== HEX_SIG_MATCH_AMBIGUOUS) {
        continue;
      }
      const entry = pack.decoded.entries[r.entryIndex];
      if (!entry) continue;
      const plen = entry.prologueLen || 0;

      if (plen < bestPlen) continue;
      if (plen > bestPlen) {
        bestPlen = plen;
        if (st === HEX_SIG_MATCH_AMBIGUOUS) {
          ambiguous = true;
          bestName = null;
          bestConf = r.confidence;
          bestTailMatched = false;
        } else {
          ambiguous = false;
          bestName = entry.symbolName;
          bestConf = r.confidence;
          bestTailMatched = (st === HEX_SIG_MATCH_FULL);
        }
        continue;
      }

      if (st === HEX_SIG_MATCH_AMBIGUOUS) {
        ambiguous = true;
        bestName = null;
      } else if (!ambiguous) {
        if (bestName && bestName !== entry.symbolName) {
          ambiguous = true;
          bestName = null;
        } else if (!bestName || r.confidence > bestConf || (st === HEX_SIG_MATCH_FULL && !bestTailMatched)) {
          bestName = entry.symbolName;
          bestConf = r.confidence;
          bestTailMatched = bestTailMatched || (st === HEX_SIG_MATCH_FULL);
        }
      }
    }

    merged[i] = (!ambiguous && bestName)
      ? { name: bestName, confidence: bestConf, prologueLen: bestPlen, tailMatched: bestTailMatched, ambiguous: false }
      : { name: null, confidence: 0, prologueLen: bestPlen, tailMatched: false, ambiguous };
  }

  return merged;
}

export function mergeMultiPackCandidates(packCandidateLists, maxOut = 8) {
  if (!Array.isArray(packCandidateLists) || packCandidateLists.length === 0) return [];
  const fnCount = packCandidateLists[0].candidates.length;
  const merged = new Array(fnCount);

  for (let i = 0; i < fnCount; i++) {
    const byName = new Map();
    for (const { pack, candidates } of packCandidateLists) {
      const list = candidates[i];
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        const entry = pack.decoded.entries[c.entryIndex];
        const name = entry?.symbolName;
        if (!name) continue;
        const prev = byName.get(name);
        const isFull = c.matchKind === HEX_SIG_CAND_MATCH_FULL;
        if (!prev ||
            c.prologueLen > prev.prologueLen ||
            (c.prologueLen === prev.prologueLen && (
              (isFull && !prev.tailMatched) ||
              (isFull === prev.tailMatched && c.confidence > prev.confidence)
            ))) {
          byName.set(name, {
            name,
            confidence: c.confidence,
            prologueLen: c.prologueLen,
            matchKind: c.matchKind,
            tailMatched: isFull,
            versionMasked: c.matchKind === HEX_SIG_CAND_MATCH_VERSION_MASKED,
          });
        }
      }
    }
    const sorted = Array.from(byName.values()).sort((a, b) =>
      (b.prologueLen - a.prologueLen) ||
      ((b.tailMatched ? 1 : 0) - (a.tailMatched ? 1 : 0)) ||
      (b.confidence - a.confidence) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    );
    merged[i] = sorted.slice(0, maxOut);
  }
  return merged;
}

async function loadRodataRegions(backend, regions) {
  // Prefer dedicated .rodata* sections; fall back to non-zerofill non-exec RO regions
  // (or PT_LOAD segments when section headers are stripped).
  const roCandidates = regions.filter((r) => {
    if (!r || r.zerofill || r.size <= 0n) return false;
    const sec = String(r.section || r.name || '');
    return sec === '.rodata' || sec.startsWith('.rodata.');
  });
  const list = roCandidates.length > 0
    ? roCandidates
    : regions.filter((r) => r && !r.zerofill && !r.exec && r.size > 0n && r.vmAddr > 0n);

  const loaded = [];
  let remaining = MAX_RODATA_TOTAL_BYTES;
  let minLo = null;
  let maxHi = null;
  for (const reg of list) {
    if (remaining <= 0) break;
    const bytes = await readSectionBounded(backend, reg, remaining);
    if (!bytes || bytes.length === 0) continue;
    const lo = reg.vmAddr;
    const hi = lo + BigInt(bytes.length);
    loaded.push({ lo, hi, bytes });
    remaining -= bytes.length;
    if (minLo == null || lo < minLo) minLo = lo;
    if (maxHi == null || hi > maxHi) maxHi = hi;
  }
  return { regions: loaded, minLo: minLo ?? 0n, maxHi: maxHi ?? 0n };
}

function readStringFromRodataRegions(roRegions, va) {
  for (const r of roRegions) {
    if (va >= r.lo && va < r.hi) {
      return readAsciiCStringAt(r.bytes, Number(va - r.lo));
    }
  }
  return null;
}

async function runGlibcStructuralMatcherWasm(app, db, hsMatchedAddrs, pendingPrologueVerify = null, opts = {}, expectedEpoch = undefined) {
  const symbols = app?.symbols;
  const program = app?.program;
  const backend = app?.backend;
  if (!db || !symbols?.funcs?.length || !backend) return 0;
  const currentEpoch = expectedEpoch !== undefined ? expectedEpoch : backend.gen;
  const isStale = () => currentEpoch != null && backend.gen !== currentEpoch;
  if (isStale()) return 0;

  const regions = app.store?.get?.('regions') || [];
  const textRegions = regions.filter((r) => r && r.exec && r.size > 0n);
  if (textRegions.length === 0) return 0;

  const roData = await loadRodataRegions(backend, regions);
  if (isStale()) return 0;

  const rawFuncs = Array.from(new Set(symbols.funcs)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const limit = Math.min(rawFuncs.length, opts.maxFunctions || MAX_FUNCTIONS_SCAN);
  const funcList = [];
  for (let i = 0; i < limit; i++) {
    const va = rawFuncs[i];
    const reg = textRegions.find((r) => va >= r.vmAddr && va < r.vmAddr + r.size);
    if (!reg) continue;
    const regEnd = reg.vmAddr + reg.size;
    const nextVa = (i + 1 < rawFuncs.length && rawFuncs[i + 1] < regEnd) ? rawFuncs[i + 1] : regEnd;
    const endVa = resolveFunctionEnd(symbols, va, nextVa, regEnd);
    const size = Number(endVa - va > BigInt(MAX_FN_STRUCT_READ_BYTES) ? BigInt(MAX_FN_STRUCT_READ_BYTES) : (endVa - va));
    if (size < 4) continue;
    funcList.push({ va, end: endVa, regEnd, size });
  }
  if (funcList.length === 0) return 0;

  // Byte-budgeted (<= 96 KiB) chunked extraction via WASM with ChunkedCodeReader
  const feats = new Map();
  const reader = new ChunkedCodeReader(backend);
  let batchFns = [];
  let batchBufs = [];
  let batchReqs = [];
  let batchBytes = 0;

  const flushExtractBatch = () => {
    if (batchFns.length === 0) return true;
    const packed = new Uint8Array(Math.max(4, batchBytes));
    let pos = 0;
    for (const b of batchBufs) {
      if (b && b.length > 0) {
        packed.set(b, pos);
        pos += b.length;
      }
    }
    const batchFeats = hexsigExtractArm64StructFeaturesBatch(packed, batchReqs, roData.minLo, roData.maxHi);
    if (!batchFeats) return false;
    for (let i = 0; i < batchFeats.length; i++) {
      const f = batchFeats[i];
      const strings = [];
      if (roData.regions.length > 0 && f.rodataVas.length > 0) {
        const seen = new Set();
        for (const rva of f.rodataVas) {
          const s = readStringFromRodataRegions(roData.regions, rva);
          if (s && !seen.has(s)) {
            seen.add(s);
            strings.push(s);
          }
        }
      }
      feats.set(batchFns[i].va, {
        effectiveInsns: f.effectiveInsns,
        hist: f.hist,
        syscalls: f.syscalls,
        consts: f.consts,
        constSet: new Set(f.consts),
        seq20: f.seq20,
        strings,
      });
    }
    batchFns = [];
    batchBufs = [];
    batchReqs = [];
    batchBytes = 0;
    return true;
  };

  for (const fn of funcList) {
    const b = await reader.readSlice(fn.va, fn.size, fn.regEnd);
    if (isStale()) { reader.clear(); return 0; }
    const len = b ? b.length : 0;
    if (batchFns.length > 0 && (batchBytes + len > EXTRACT_BYTE_BUDGET || batchFns.length >= 128)) {
      if (!flushExtractBatch()) { reader.clear(); return 0; }
    }
    batchFns.push(fn);
    batchBufs.push(b ? b.slice() : null);
    batchReqs.push({ funcVa: fn.va, codeOff: batchBytes, codeLen: len });
    batchBytes += len;
  }
  if (!flushExtractBatch()) { reader.clear(); return 0; }
  reader.clear();

  const assignedByVa = new Map();
  const assignedNames = new Set();
  // Primary anchors ONLY (HSIG1 + Pass 1A/1B/1C); Pass 2 results are never promoted to anchorVas.
  const anchorVas = new Set();
  const toAdd = [];

  for (const fn of funcList) {
    const existing = symbols.nameAt?.(fn.va);
    if (existing && !isUnnamed(existing)) {
      assignedByVa.set(fn.va, existing);
      assignedNames.add(existing);
      if (hsMatchedAddrs.has(fn.va)) anchorVas.add(fn.va);
    }
  }

  const dbFuncs = db.funcs || {};
  const fnCallees = new Map();
  const fnCallers = new Map();
  const dbCallersOf = new Map();
  const dbCalleesOf = new Map();
  const dbCoreCalleesOf = new Map();
  const hasCallGraph = Boolean(program && typeof program.calleesOf === 'function');

  if (hasCallGraph) {
    for (const fn of funcList) {
      const raw = program.calleesOf(fn.va, fn.end) || [];
      const set = new Set();
      for (const edge of raw) {
        const target = typeof edge === 'bigint' ? edge : (edge?.target ?? edge?.addr ?? edge?.to ?? null);
        if (target != null && target !== fn.va && feats.has(target)) {
          set.add(target);
          let callers = fnCallers.get(target);
          if (!callers) { callers = new Set(); fnCallers.set(target, callers); }
          callers.add(fn.va);
        }
      }
      fnCallees.set(fn.va, set);
    }
    for (const [name, rec] of Object.entries(dbFuncs)) {
      const callees = Array.isArray(rec.c) ? rec.c : (Array.isArray(rec.callees) ? rec.callees : []);
      dbCalleesOf.set(name, new Set(callees));
      const core = Array.isArray(rec.cc) ? rec.cc : null;
      if (core) dbCoreCalleesOf.set(name, new Set(core));
      for (const c of callees) {
        let s = dbCallersOf.get(c);
        if (!s) { s = new Set(); dbCallersOf.set(c, s); }
        s.add(name);
      }
    }
  }

  const isHubName = (name) => (dbCallersOf.get(name)?.size || 0) > 20;

  function checkSizeRange(fnN, rec) {
    if (!rec) return true;
    const lo = rec.nMin != null ? rec.nMin : rec.n;
    const hi = rec.nMax != null ? rec.nMax : rec.n;
    if (fnN >= lo * 0.65 && fnN <= hi * 1.45) return true;
    return false;
  }

  function evaluateCgCompatibility(va, candName, f) {
    if (!hasCallGraph) return { ok: true, bonus: 0, sharedNonHub: 0 };
    const rec = ownProp(dbFuncs, candName);
    if (!rec) return { ok: true, bonus: 0, sharedNonHub: 0 };

    const dbCal = dbCalleesOf.get(candName) || new Set();
    const dbClr = dbCallersOf.get(candName) || new Set();
    const binCallees = fnCallees.get(va) || new Set();
    const binCallers = fnCallers.get(va) || new Set();

    // Syscall consistency
    const recSyscalls = Array.isArray(rec.s) ? rec.s : [];
    if (f && f.syscalls.length > 0) {
      if (recSyscalls.length === 0) return { ok: false, bonus: -500, sharedNonHub: 0 };
      const hit = f.syscalls.some((nr) => recSyscalls.includes(nr));
      if (!hit) return { ok: false, bonus: -500, sharedNonHub: 0 };
    }

    // Core callee count sanity: if DB says >= 2 core callees, binary shouldn't be pure 0-callee leaf
    const core = dbCoreCalleesOf.get(candName);
    if (core && core.size >= 2 && binCallees.size === 0) {
      return { ok: false, bonus: -300, sharedNonHub: 0 };
    }

    const namedNonHubCallees = [];
    for (const c of binCallees) {
      const cn = assignedByVa.get(c);
      if (cn && !isHubName(cn)) namedNonHubCallees.push(cn);
    }
    const namedNonHubCallers = [];
    for (const p of binCallers) {
      const pn = assignedByVa.get(p);
      if (pn && !isHubName(pn)) namedNonHubCallers.push(pn);
    }

    let sharedCal = 0;
    let unexplainedCal = 0;
    let invertedEdge = false;
    for (const cn of namedNonHubCallees) {
      if (dbCal.has(cn)) {
        sharedCal++;
      } else {
        unexplainedCal++;
        // Check caller/callee inversion (e.g. setlocale <-> _nl_find_locale)
        if (dbClr.has(cn) && !dbCal.has(cn)) invertedEdge = true;
      }
    }

    let sharedClr = 0;
    for (const pn of namedNonHubCallers) {
      if (dbClr.has(pn)) sharedClr++;
    }

    if (invertedEdge && sharedCal === 0) {
      return { ok: false, bonus: -400, sharedNonHub: 0 };
    }
    if (namedNonHubCallees.length >= 1 && dbCal.size >= 1 && sharedCal === 0 && sharedClr === 0) {
      return { ok: false, bonus: -300, sharedNonHub: 0 };
    }
    if (unexplainedCal >= 2 && sharedCal === 0) {
      return { ok: false, bonus: -300, sharedNonHub: 0 };
    }

    return {
      ok: true,
      bonus: (sharedCal + sharedClr) * 140 - unexplainedCal * 80,
      sharedNonHub: sharedCal + sharedClr,
    };
  }

  // Track which VAs are Tier-0 high-confidence anchors (immune to Pass 3 purge)
  const tier0Vas = new Set(hsMatchedAddrs);
  const nonTier0VerifyMap = new Map(); // va -> { name, source }

  if (pendingPrologueVerify && pendingPrologueVerify.size > 0) {
    for (const [va, candInput] of pendingPrologueVerify) {
      if (assignedByVa.has(va)) continue;
      const candList = Array.isArray(candInput) ? candInput : [candInput];
      const f = feats.get(va);

      const evaluated = [];
      for (const cand of candList) {
        if (!cand?.name || assignedNames.has(cand.name)) continue;
        const rec = ownProp(dbFuncs, cand.name);
        if (!f || !rec) {
          evaluated.push({ cand, score: cand.confidence * 1000, hasRec: false });
          continue;
        }
        const isUniqueUnmasked = !cand.versionMasked && candList.length === 1;
        let structScore = Math.round(cand.confidence * 1000);
        if (!isUniqueUnmasked) {
          if (!checkSizeRange(f.effectiveInsns, rec)) continue;
          const scored = hexsigScoreStructBatch(f.hist, f.effectiveInsns, [{
            candHist: rec.h,
            candN: rec.n,
            passMode: HEX_STRUCT_PASS_HSIG_VERIFY,
            candFlags: HEX_STRUCT_CAND_HAS_REC,
          }], 0);
          if (scored?.group?.status !== HEX_STRUCT_GROUP_PASS) continue;
          structScore = scored.scores?.[0]?.scoreX1000 || 0;
          const cosX1000 = scored.scores?.[0]?.cosX1000 || 0;
          if (cand.versionMasked && cosX1000 < 820) continue;
        }

        const cg = evaluateCgCompatibility(va, cand.name, f);
        if (!cg.ok) continue;

        let constHits = 0;
        if (Array.isArray(rec.k)) {
          for (const k of rec.k) if (f.constSet.has(k)) constHits++;
        }
        const totalScore = structScore + cg.bonus + Math.min(120, constHits * 40) + Math.round(cand.confidence * 100);
        evaluated.push({ cand, score: totalScore, hasRec: true, cg });
      }

      if (evaluated.length === 0) continue;
      evaluated.sort((a, b) => b.score - a.score);
      const top = evaluated[0];
      const second = evaluated[1];
      if (second && (top.score - second.score) < 80) continue;

      assignedByVa.set(va, top.cand.name);
      assignedNames.add(top.cand.name);
      anchorVas.add(va);
      nonTier0VerifyMap.set(va, top.cand.name);
      toAdd.push({
        addr: va,
        name: top.cand.name,
        provenance: { source: top.cand.versionMasked ? 'hexsig-masked' : 'hexsig', confidence: top.cand.confidence, confirmed: false },
      });
    }
  }
  const uniqueStrings = db.uniqueStrings || {};
  const uniqueSyscalls = db.uniqueSyscalls || {};
  const uniqueSeq20 = db.uniqueSeq20 || {};

  // Pass 1A: Unique .rodata strings (WASM gate; only fires on unique dictionary hits)
  for (const [va, f] of feats) {
    if (assignedByVa.has(va) || f.strings.length === 0) continue;
    const cands = [];
    const candNames = [];
    const seenName = new Set();
    for (const s of f.strings) {
      const name = ownProp(uniqueStrings, s);
      if (!name || assignedNames.has(name) || seenName.has(name)) continue;
      seenName.add(name);
      const rec = ownProp(dbFuncs, name);
      cands.push({
        candHist: rec ? rec.h : new Array(16).fill(0),
        candN: rec ? rec.n : 0,
        passMode: HEX_STRUCT_PASS_STRING,
        strLen: s.length,
        candFlags: rec ? HEX_STRUCT_CAND_HAS_REC : 0,
      });
      candNames.push(name);
    }
    if (cands.length !== 1) continue;
    const scored = hexsigScoreStructBatch(f.hist, f.effectiveInsns, cands, DEFAULT_GROUP_MARGIN_X1000);
    if (scored?.group?.status === HEX_STRUCT_GROUP_PASS && scored.group.bestIdx < candNames.length) {
      const winName = candNames[scored.group.bestIdx];
      assignedByVa.set(va, winName);
      assignedNames.add(winName);
      anchorVas.add(va);
      tier0Vas.add(va);
      toAdd.push({ addr: va, name: winName, provenance: { source: 'hexsig-struct', confidence: 0.9, confirmed: false } });
    }
  }

  // Pass 1B: Unique syscalls (WASM gate; fires only on unique syscall dict hits <= 205)
  for (const [va, f] of feats) {
    if (assignedByVa.has(va) || f.syscalls.length !== 1) continue;
    const sysEntry = ownProp(uniqueSyscalls, String(f.syscalls[0]));
    if (!sysEntry || !sysEntry.name || assignedNames.has(sysEntry.name)) continue;
    const rec = ownProp(dbFuncs, sysEntry.name);
    const scored = hexsigScoreStructBatch(f.hist, f.effectiveInsns, [{
      candHist: rec ? rec.h : new Array(16).fill(0),
      candN: rec ? rec.n : (sysEntry.n || 0),
      passMode: HEX_STRUCT_PASS_SYSCALL,
      candFlags: rec ? HEX_STRUCT_CAND_HAS_REC : 0,
    }], 0);
    if (scored?.group?.status === HEX_STRUCT_GROUP_PASS) {
      assignedByVa.set(va, sysEntry.name);
      assignedNames.add(sysEntry.name);
      anchorVas.add(va);
      tier0Vas.add(va);
      toAdd.push({ addr: va, name: sysEntry.name, provenance: { source: 'hexsig-struct', confidence: 0.88, confirmed: false } });
    }
  }

  // Pass 1C: Unique seq20 (WASM gate; Pass 1D uniqueSeq12 is intentionally disabled)
  for (const [va, f] of feats) {
    if (assignedByVa.has(va) || f.seq20.length < 20) continue;
    const name = ownProp(uniqueSeq20, f.seq20);
    if (!name || assignedNames.has(name)) continue;
    const rec = ownProp(dbFuncs, name);
    if (!rec) continue;
    const scored = hexsigScoreStructBatch(f.hist, f.effectiveInsns, [{
      candHist: rec.h,
      candN: rec.n,
      passMode: HEX_STRUCT_PASS_SEQ20,
      candFlags: HEX_STRUCT_CAND_HAS_REC,
    }], 0);
    if (scored?.group?.status === HEX_STRUCT_GROUP_PASS) {
      assignedByVa.set(va, name);
      assignedNames.add(name);
      anchorVas.add(va);
      toAdd.push({ addr: va, name, provenance: { source: 'hexsig-struct', confidence: 0.86, confirmed: false } });
    }
  }

  // Pass 2: Iterative call-graph propagation with WASM scoring + CG contradiction & hub gates
  if (hasCallGraph) {

  // Pass 2: Iterative call-graph propagation with WASM scoring + group margin >= 120
  for (let iter = 0; iter < 10; iter++) {
    const proposals = [];
    for (const [va, f] of feats) {
      if (assignedByVa.has(va)) continue;
      const callees = fnCallees.get(va);
      const callers = fnCallers.get(va);
      const namedCallees = new Set();
      const namedCallers = new Set();
      const anchorNeighbors = new Set();

      if (callees) {
        for (const c of callees) {
          const n = assignedByVa.get(c);
          if (n) {
            namedCallees.add(n);
            if (anchorVas.has(c)) anchorNeighbors.add(n);
          }
        }
      }
      if (callers) {
        for (const p of callers) {
          const n = assignedByVa.get(p);
          if (n) {
            namedCallers.add(n);
            if (anchorVas.has(p)) anchorNeighbors.add(n);
          }
        }
      }
      if (namedCallees.size === 0 && namedCallers.size === 0) continue;

      const candNameSet = new Set();
      for (const n of namedCallees) {
        const callersInDb = dbCallersOf.get(n);
        if (callersInDb) for (const cn of callersInDb) if (!assignedNames.has(cn)) candNameSet.add(cn);
      }
      for (const n of namedCallers) {
        const calleesInDb = dbCalleesOf.get(n);
        if (calleesInDb) for (const cn of calleesInDb) if (!assignedNames.has(cn)) candNameSet.add(cn);
      }
      if (candNameSet.size === 0) continue;

      const candNames = [];
      const cands = [];
      for (const cn of candNameSet) {
        const rec = ownProp(dbFuncs, cn);
        if (!rec) continue;
        const dbCal = dbCalleesOf.get(cn) || new Set();
        const dbClr = dbCallersOf.get(cn) || new Set();
        let sharedCal = 0;
        let sharedClr = 0;
        let minDeg = 0xffff;
        let touchesAnchor = false;

        for (const n of namedCallees) {
          if (dbCal.has(n)) {
            sharedCal++;
            const d = dbCallersOf.get(n)?.size || 1;
            if (d < minDeg) minDeg = d;
            if (anchorNeighbors.has(n)) touchesAnchor = true;
          }
        }
        for (const n of namedCallers) {
          if (dbClr.has(n)) {
            sharedClr++;
            const d = dbCalleesOf.get(n)?.size || 1;
            if (d < minDeg) minDeg = d;
            if (anchorNeighbors.has(n)) touchesAnchor = true;
          }
        }
        if (sharedCal + sharedClr === 0) continue;
        // Reject single-edge propagation through high-degree generic hubs
        if (sharedCal + sharedClr === 1 && minDeg > 16) continue;
        // Unexplained non-hub callee gate
        let unexplainedNonHub = 0;
        for (const n of namedCallees) {
          if (!isHubName(n) && !dbCal.has(n)) unexplainedNonHub++;
        }
        if (unexplainedNonHub >= 2 || (unexplainedNonHub >= 1 && sharedCal === 0 && sharedClr === 0)) continue;
        if (!checkSizeRange(f.effectiveInsns, rec)) continue;

        const unionEdges = namedCallees.size + dbCal.size - sharedCal + namedCallers.size + Math.min(4, dbClr.size - sharedClr);
        let constHits = 0;
        const recConsts = Array.isArray(rec.k) ? rec.k : (Array.isArray(rec.consts) ? rec.consts : null);
        if (recConsts) {
          for (const k of recConsts) if (f.constSet.has(k)) constHits++;
        }
        let sysHit = false;
        const recSyscalls = Array.isArray(rec.s) ? rec.s : (Array.isArray(rec.syscalls) ? rec.syscalls : null);
        if (recSyscalls && f.syscalls.length > 0) {
          for (const s of recSyscalls) if (f.syscalls.includes(s)) { sysHit = true; break; }
        }

        candNames.push(cn);
        cands.push({
          candHist: rec.h,
          candN: rec.n,
          sharedCallees: sharedCal,
          sharedCallers: sharedClr,
          unionEdges: Math.max(1, unionEdges),
          minNeighborDeg: minDeg,
          constHits,
          sysHit,
          isAnchorNeighbor: touchesAnchor,
          passMode: HEX_STRUCT_PASS_CALLGRAPH,
          candFlags: HEX_STRUCT_CAND_HAS_REC,
        });
      }

      if (cands.length === 0) continue;
      const scored = hexsigScoreStructBatch(f.hist, f.effectiveInsns, cands, DEFAULT_GROUP_MARGIN_X1000);
      if (scored?.group?.status === HEX_STRUCT_GROUP_PASS && scored.group.bestIdx < candNames.length) {
        proposals.push({
          va,
          name: candNames[scored.group.bestIdx],
          score: scored.group.bestScoreX1000,
          margin: scored.group.marginX1000,
        });
      }
    }

    if (proposals.length === 0) break;
    proposals.sort((a, b) => (b.margin - a.margin) || (b.score - a.score));
    let addedThisIter = 0;
    for (const p of proposals) {
      if (assignedByVa.has(p.va) || assignedNames.has(p.name)) continue;
      assignedByVa.set(p.va, p.name);
      assignedNames.add(p.name);
      toAdd.push({ addr: p.va, name: p.name, provenance: { source: 'hexsig-struct', confidence: 0.85, confirmed: false } });
      addedThisIter++;
    }
    if (addedThisIter === 0) break;
  }

  // Pass 3: Global call-graph consistency sweep over non-Tier-0 names
  const purgedVas = new Set();
  for (let i = 0; i < toAdd.length; i++) {
    const item = toAdd[i];
    if (tier0Vas.has(item.addr)) continue;
    const f = feats.get(item.addr);
    const cg = evaluateCgCompatibility(item.addr, item.name, f);
    if (!cg.ok) {
      purgedVas.add(item.addr);
    }
  }
  if (purgedVas.size > 0) {
    for (let i = toAdd.length - 1; i >= 0; i--) {
      if (purgedVas.has(toAdd[i].addr)) {
        toAdd.splice(i, 1);
      }
    }
  }

  fnCallees.clear();
  fnCallers.clear();
  dbCallersOf.clear();
  dbCalleesOf.clear();
  dbCoreCalleesOf.clear();
  }

  feats.clear();

  if (isStale()) return 0;
  if (toAdd.length > 0 && typeof symbols.addNames === 'function') {
    symbols.addNames(toAdd, { source: 'hexsig-struct', confidence: 0.85, confirmed: false });
  }
  return toAdd.length;
}

export async function runLocalHexSigScan(app, opts = {}) {
  const ready = await ensureHexSigWasmReady();
  if (!ready) return { skippedNamed: 0, matched: 0, applied: 0, structMatched: 0, totalMatched: 0, packs: 0 };

  const symbols = app?.symbols;
  const backend = app?.backend;
  if (!symbols?.funcs?.length || !backend) {
    return { skippedNamed: 0, matched: 0, applied: 0, structMatched: 0, totalMatched: 0, packs: 0 };
  }

  const currentEpoch = backend.gen;
  const isStale = () => currentEpoch != null && backend.gen !== currentEpoch;
  const emptyResult = () => ({ skippedNamed: 0, matched: 0, applied: 0, structMatched: 0, totalMatched: 0, packs: 0 });
  if (!opts.force && currentEpoch != null && app._hexsigPacksAppliedEpoch === currentEpoch) {
    return emptyResult();
  }

  const loaded = await loadLocalArm64Packs(opts);
  if (isStale()) return emptyResult();
  const packs = loaded?.packs || [];
  if (packs.length === 0) {
    return emptyResult();
  }

  const prevAppliedEpoch = app._hexsigPacksAppliedEpoch;
  if (currentEpoch != null) {
    app._hexsigPacksAppliedEpoch = currentEpoch;
  }
  try {
  const rawFuncs = Array.from(new Set(symbols.funcs)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const regions = app.store?.get?.('regions') || [];
  const textRegions = regions.filter((r) => r && r.exec && r.size > 0n);

  const targets = [];
  let skippedNamed = 0;
  const maxFuncs = opts.maxFunctions || MAX_FUNCTIONS_SCAN;
  const reader = new ChunkedCodeReader(backend);

  for (let i = 0; i < rawFuncs.length && targets.length < maxFuncs; i++) {
    const va = rawFuncs[i];
    const existing = symbols.nameAt?.(va);
    if (!isUnnamed(existing)) { skippedNamed++; continue; }
    const reg = textRegions.find((r) => va >= r.vmAddr && va < r.vmAddr + r.size);
    const regEnd = reg ? reg.vmAddr + reg.size : null;
    const nextVa = (i + 1 < rawFuncs.length && (regEnd == null || rawFuncs[i + 1] < regEnd))
      ? rawFuncs[i + 1]
      : (regEnd ?? (va + BigInt(PROLOGUE_READ_LEN)));
    const endVa = resolveFunctionEnd(symbols, va, nextVa, regEnd);
    const funcSize = Number(endVa > va ? (endVa - va > 0xffffffffn ? 0xffffffffn : endVa - va) : 0n);
    const readLen = funcSize > 0 ? Math.min(PROLOGUE_READ_LEN, funcSize) : PROLOGUE_READ_LEN;
    const bytes = await reader.readSlice(va, readLen, regEnd);
    if (isStale()) { reader.clear(); return emptyResult(); }
    if (!bytes || bytes.length < 4) continue;
    targets.push({ va, funcSize, bytes: bytes.slice() });
  }
  reader.clear();

  let matched = 0;
  const hsMatchedAddrs = new Set();
  const minConfidence = opts.minConfidence ?? DEFAULT_MIN_CONFIDENCE;

  if (targets.length > 0) {
    let totalBytes = 0;
    const reqs = new Array(targets.length);
    for (let i = 0; i < targets.length; i++) {
      reqs[i] = { codeOff: totalBytes, codeLen: targets[i].bytes.length, funcSize: targets[i].funcSize };
      totalBytes += targets[i].bytes.length;
    }
    const codeBuf = new Uint8Array(totalBytes);
    let pos = 0;
    for (let i = 0; i < targets.length; i++) {
      codeBuf.set(targets[i].bytes, pos);
      pos += targets[i].bytes.length;
    }

    const matchFlags =
      HEX_SIG_FLAG_CROSS_TOOLCHAIN |
      HEX_SIG_FLAG_STRIP_LANDING_PADS |
      HEX_SIG_FLAG_SHORT_STUB_GUARD |
      HEX_SIG_FLAG_HASH_PREFILTER;

    // 2-phase sequential pack mount + WASM multi-candidate (or fallback batch) match
    const packCandidateLists = [];
    const packBatchResults = [];
    let candApiAvailable = true;

    for (const pack of packs) {
      const ok = hexsigMountPack(pack.rawBytes);
      if (!ok) continue;
      if (candApiAvailable) {
        const probe = hexsigMatchFnCandidates(targets[0].bytes, {
          funcSize: targets[0].funcSize,
          arch: HEX_SIG_ARCH_ARM64,
          flags: matchFlags,
          minConfidence,
          maxCandidates: 8,
        });
        if (probe === null) {
          candApiAvailable = false;
        } else {
          const candidates = new Array(targets.length);
          candidates[0] = probe;
          for (let ti = 1; ti < targets.length; ti++) {
            candidates[ti] = hexsigMatchFnCandidates(targets[ti].bytes, {
              funcSize: targets[ti].funcSize,
              arch: HEX_SIG_ARCH_ARM64,
              flags: matchFlags,
              minConfidence,
              maxCandidates: 8,
            }) || [];
          }
          packCandidateLists.push({ pack, candidates });
          continue;
        }
      }
      const results = hexsigMatchBatch(codeBuf, reqs, HEX_SIG_ARCH_ARM64, matchFlags, minConfidence);
      if (Array.isArray(results) && results.length === targets.length) {
        packBatchResults.push({ pack, results });
      }
    }

    const db = opts.enableStruct !== false ? await loadGlibcStructDb(opts) : null;
    if (isStale()) return emptyResult();
    const dbFuncs = db?.funcs || null;
    const toAdd = [];
    const pendingPrologueVerify = new Map();

    if (candApiAvailable && packCandidateLists.length > 0) {
      const mergedCands = mergeMultiPackCandidates(packCandidateLists, 8);
      for (let i = 0; i < mergedCands.length; i++) {
        const cands = mergedCands[i];
        if (!cands || cands.length === 0) continue;
        const va = targets[i].va;
        if (hsMatchedAddrs.has(va)) continue;
        const top = cands[0];
        const sameLenCount = cands.filter((c) => c.prologueLen === top.prologueLen).length;
        const canDeferVerify = Boolean(dbFuncs && textRegions.length > 0);
        if ((top.tailMatched && sameLenCount === 1) || (!canDeferVerify && !top.versionMasked && sameLenCount === 1)) {
          hsMatchedAddrs.add(va);
          toAdd.push({
            addr: va,
            name: top.name,
            provenance: { source: 'hexsig', confidence: Math.min(1, top.confidence / 1000), confirmed: false },
          });
          continue;
        }
        if (!canDeferVerify) continue;
        pendingPrologueVerify.set(
          va,
          cands.map((c) => ({
            name: c.name,
            confidence: Math.min(1, c.confidence / 1000),
            versionMasked: c.versionMasked,
          })),
        );
      }
    } else {
      const merged = mergeMultiPackMatchResults(packBatchResults);
      for (let i = 0; i < merged.length; i++) {
        const m = merged[i];
        if (!m || m.ambiguous || !m.name) continue;
        const va = targets[i].va;
        if (hsMatchedAddrs.has(va)) continue;
        const conf = Math.min(1, m.confidence / 1000);
        if (!m.tailMatched && dbFuncs && ownProp(dbFuncs, m.name) && textRegions.length > 0) {
          pendingPrologueVerify.set(va, { name: m.name, confidence: conf });
          continue;
        }
        hsMatchedAddrs.add(va);
        toAdd.push({
          addr: va,
          name: m.name,
          provenance: { source: 'hexsig', confidence: conf, confirmed: false },
        });
      }
    }
    if (isStale()) return emptyResult();
    if (toAdd.length > 0 && typeof symbols.addNames === 'function') {
      symbols.addNames(toAdd, { source: 'hexsig', confidence: 0.9, confirmed: false });
      matched = toAdd.length;
    }

    let structMatched = 0;
    if (db) {
      structMatched = await runGlibcStructuralMatcherWasm(app, db, hsMatchedAddrs, pendingPrologueVerify, opts, currentEpoch);
    }
    return {
      skippedNamed,
      matched,
      applied: matched + structMatched,
      structMatched,
      totalMatched: matched + structMatched,
      packs: packs.length,
    };
  }

  let structMatched = 0;
  if (opts.enableStruct !== false) {
    const db = await loadGlibcStructDb(opts);
    if (isStale()) return emptyResult();
    if (db) {
      structMatched = await runGlibcStructuralMatcherWasm(app, db, hsMatchedAddrs, null, opts, currentEpoch);
    }
  }

  return {
    skippedNamed,
    matched,
    applied: matched + structMatched,
    structMatched,
    totalMatched: matched + structMatched,
    packs: packs.length,
  };
  } catch (err) {
    if (currentEpoch != null && app._hexsigPacksAppliedEpoch === currentEpoch) {
      app._hexsigPacksAppliedEpoch = prevAppliedEpoch;
    }
    throw err;
  }
}
