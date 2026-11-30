// Headless Node HEX-SIG runner & cross-version AArch64 normalizer.
// Loads local HSIG1 packs from dist/hexsig-hub/, normalizes leading BTI/PAC
// landing-pad instructions and relocation-sensitive AArch64 immediate bits,
// and applies high-confidence AUTO_NAME matches to app.symbols.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import {
  HEXSIG_ARCH_ARM64,
  HEXSIG_PATTERN_LEN,
  HEXSIG_ENTRY_FLAGS,
  fnv1a64,
  crc16Ccitt,
} from './hex-sig-extractor.js';
import { decodeHsig1Pack } from './hex-sig-pack.js';
import { validateHexSigHubManifest, selectHexSigPacksForBinary } from './hexsig-hub-loader.js';
import { isStrippedFunctionName } from '../common/v6-auto-contracts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_HEXSIG_HUB_DIR = fs.existsSync(path.resolve(__dirname, './packs/manifest.json')) ? path.resolve(__dirname, './packs') : path.resolve(__dirname, '../../../dist/hexsig-hub');

// Leading landing-pad instructions emitted by -mbranch-protection=standard (GCC/Clang)
export const ARM64_LANDING_PAD_INSNS = new Set([
  0xd503245f, // bti c
  0xd50324df, // bti jc
  0xd503233f, // paciasp
  0xd503237f, // pacibsp
]);

const MAX_LEADING_LANDING_PADS = 2;

/**
 * Skip up to `maxSkip` leading AArch64 landing-pad instructions (bti c / bti jc /
 * paciasp / pacibsp) so signatures match across toolchains with and without
 * `-mbranch-protection=standard` (e.g. Debian 12 glibc 2.36 vs Ubuntu 24.04 glibc 2.39).
 */
export function stripArm64LandingPads(codeBytes, maxSkip = MAX_LEADING_LANDING_PADS) {
  const bytes = codeBytes instanceof Uint8Array ? codeBytes : new Uint8Array(codeBytes || 0);
  if (bytes.length < 8) {
    return { bytes, skippedBytes: 0, skippedCount: 0 };
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let skippedCount = 0;
  let offset = 0;
  while (skippedCount < maxSkip && offset + 8 <= bytes.length) {
    const w = dv.getUint32(offset, true);
    if (!ARM64_LANDING_PAD_INSNS.has(w)) break;
    offset += 4;
    skippedCount++;
  }
  return {
    bytes: offset > 0 ? bytes.subarray(offset) : bytes,
    skippedBytes: offset,
    skippedCount,
  };
}

/**
 * Normalize a single 32-bit little-endian AArch64 instruction word by masking
 * relocation-sensitive immediate fields:
 *   - `b` / `bl` imm26
 *   - `adr` / `adrp` imm21 (immlo + immhi)
 *   - `ldr` (literal pool) imm19
 *   - `add`/`sub` imm12 and `ldr`/`str` unsigned imm12 paired with an `adrp` base reg
 */
export function normalizeArm64Instruction(word, adrpRegs) {
  const w = word >>> 0;
  let mask = 0xffffffff;

  if ((w & 0x7c000000) === 0x14000000) {
    // B / BL: wildcard imm26 [25:0]
    mask = 0xfc000000;
  } else if ((w & 0x1f000000) === 0x10000000) {
    // ADR / ADRP: wildcard immlo [30:29] and immhi [23:5], keep op + opcode + Rd
    mask = 0x9f00001f;
    const rd = w & 0x1f;
    if ((w & 0x80000000) !== 0) {
      if (rd !== 31) adrpRegs.add(rd);
    } else {
      adrpRegs.delete(rd);
    }
  } else if ((w & 0x3b000000) === 0x18000000) {
    // LDR (literal) / LDRSW (literal) / PRFM (literal): wildcard imm19 [23:5]
    mask = 0xff00001f;
    adrpRegs.delete(w & 0x1f);
  } else if ((w & 0x1f800000) === 0x11000000) {
    // ADD / SUB (immediate): wildcard sh+imm12 [22:10] when Rn was loaded by ADRP
    const rn = (w >>> 5) & 0x1f;
    const rd = w & 0x1f;
    if (adrpRegs.has(rn)) {
      mask = 0xff8003ff;
    }
    adrpRegs.delete(rd);
  } else if ((w & 0x3b000000) === 0x39000000) {
    // LDR / STR (unsigned immediate): wildcard imm12 [21:10] when Rn was loaded by ADRP
    const rn = (w >>> 5) & 0x1f;
    const rt = w & 0x1f;
    if (adrpRegs.has(rn)) {
      mask = 0xffc003ff;
    }
    // Load writes Rt; store (opc == 00) does not
    if (((w >>> 22) & 0x3) !== 0) {
      adrpRegs.delete(rt);
    }
  } else if ((w & 0x1f800000) === 0x12800000) {
    // MOVZ / MOVN / MOVK: overwrites Rd
    adrpRegs.delete(w & 0x1f);
  } else if ((w & 0x1f000000) === 0x0a000000 || (w & 0x1f000000) === 0x0b000000) {
    // Logical / Add-Sub shifted register: overwrites Rd
    adrpRegs.delete(w & 0x1f);
  }

  return {
    maskedWord: (w & mask) >>> 0,
    maskWord: mask >>> 0,
  };
}

/**
 * Normalize up to `maxBytes` (4-byte aligned, <= 32) of AArch64 code (already past
 * any skipped landing pads) into `{ pattern, mask, length, patternHash64, activeBits }`.
 */
export function normalizeArm64Slice(bytes, maxBytes = HEXSIG_PATTERN_LEN) {
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const limit = Math.min(HEXSIG_PATTERN_LEN, maxBytes, src.length) & ~3;
  const pattern = new Uint8Array(HEXSIG_PATTERN_LEN);
  const mask = new Uint8Array(HEXSIG_PATTERN_LEN);
  if (limit < 4) {
    return { pattern, mask, length: 0, patternHash64: 0n, activeBits: 0 };
  }

  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const adrpRegs = new Set();
  let activeBits = 0;

  for (let off = 0; off < limit; off += 4) {
    const word = dv.getUint32(off, true);
    const { maskedWord, maskWord } = normalizeArm64Instruction(word, adrpRegs);
    pattern[off] = maskedWord & 0xff;
    pattern[off + 1] = (maskedWord >>> 8) & 0xff;
    pattern[off + 2] = (maskedWord >>> 16) & 0xff;
    pattern[off + 3] = (maskedWord >>> 24) & 0xff;
    mask[off] = maskWord & 0xff;
    mask[off + 1] = (maskWord >>> 8) & 0xff;
    mask[off + 2] = (maskWord >>> 16) & 0xff;
    mask[off + 3] = (maskWord >>> 24) & 0xff;
    // Popcount maskWord
    let m = maskWord;
    m = m - ((m >>> 1) & 0x55555555);
    m = (m & 0x33333333) + ((m >>> 2) & 0x33333333);
    activeBits += (((m + (m >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }

  const patternHash64 = fnv1a64(pattern.subarray(0, limit));
  return { pattern, mask, length: limit, patternHash64, activeBits };
}

/**
 * Compute normalized CRC-16/CCITT over a tail slice of `effBytes`.
 */
export function computeArm64TailCrc16(effBytes, tailOffset, tailLen) {
  if (!effBytes || tailLen < 4 || tailOffset < 0 || tailOffset + tailLen > effBytes.length) {
    return null;
  }
  const alignedLen = tailLen & ~3;
  if (alignedLen < 4) return null;
  const norm = normalizeArm64Slice(effBytes.subarray(tailOffset, tailOffset + alignedLen), alignedLen);
  if (norm.length !== alignedLen) return null;
  return crc16Ccitt(norm.pattern, 0, alignedLen);
}

function maskedPatternMatches(queryPattern, entryPattern, entryMask, length) {
  if (!queryPattern || !entryPattern || !entryMask || length < 4) return false;
  const n = Math.min(HEXSIG_PATTERN_LEN, length, queryPattern.length, entryPattern.length, entryMask.length);
  if (n < length) return false;
  let active = 0;
  for (let i = 0; i < n; i++) {
    const m = entryMask[i] & 0xff;
    if (m === 0) continue;
    active++;
    if ((queryPattern[i] & m) !== (entryPattern[i] & m)) return false;
  }
  return active > 0;
}

const _packCache = new Map();

/**
 * Load and index all matching arm64 packs from a local `hexsig-hub` directory.
 */
export function loadLocalArm64Packs(hubDir = DEFAULT_HEXSIG_HUB_DIR, { arch = 'arm64', format = 'elf', platform = 'linux', packIds = null } = {}) {
  const cacheKey = `${hubDir}|${arch}|${format}|${platform}|${packIds ? packIds.join(',') : '*'}`;
  if (_packCache.has(cacheKey)) return _packCache.get(cacheKey);

  const manifestPath = path.join(hubDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { manifest: null, packs: [], entries: [], byLenAndHash: new Map(), lengths: [] };
  }

  const manifest = validateHexSigHubManifest(
    JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
    { verifySha256: false }
  );

  let selected = selectHexSigPacksForBinary(manifest, { arch, format, platform });
  if (Array.isArray(packIds) && packIds.length > 0) {
    const wanted = new Set(packIds);
    selected = selected.filter((p) => wanted.has(p.packId));
  }

  const entries = [];
  const loadedPacks = [];
  const byLenAndHash = new Map();
  const lengthSet = new Set();

  for (const meta of selected) {
    const packPath = path.join(hubDir, meta.file);
    if (!fs.existsSync(packPath)) continue;
    const gz = fs.readFileSync(packPath);
    const raw = new Uint8Array(gunzipSync(gz));
    const decoded = decodeHsig1Pack(raw);
    loadedPacks.push({ meta, entryCount: decoded.entryCount, rawBytes: raw.length, gzBytes: gz.length });
    for (const e of decoded.entries) {
      if (e.arch !== HEXSIG_ARCH_ARM64) continue;
      entries.push(e);
      const key = `${e.prologueLen}:${e.prologueHash64}`;
      let bucket = byLenAndHash.get(key);
      if (!bucket) {
        bucket = [];
        byLenAndHash.set(key, bucket);
      }
      bucket.push(e);
      lengthSet.add(e.prologueLen);
    }
  }

  const lengths = [...lengthSet].sort((a, b) => b - a);
  const result = { manifest, packs: loadedPacks, entries, byLenAndHash, lengths };
  _packCache.set(cacheKey, result);
  return result;
}

/**
 * Match a single function's raw bytes against a loaded local arm64 pack index.
 * Returns `{ matched, symbolName, confidence, entry, skippedLandingPads }` or `{ matched: false }`.
 */
export function matchArm64FunctionBytes(codeBytes, packIndex, { funcSize = null, minConfidence = 800 } = {}) {
  if (!codeBytes || codeBytes.length < 16 || !packIndex || !packIndex.byLenAndHash?.size) {
    return { matched: false };
  }

  const { bytes: effBytes, skippedBytes, skippedCount } = stripArm64LandingPads(codeBytes);
  if (effBytes.length < 12) return { matched: false };

  const effectiveFuncSize = funcSize != null
    ? Math.max(0, Number(funcSize) - skippedBytes)
    : effBytes.length;

  const maxInspectLen = Math.min(HEXSIG_PATTERN_LEN, effBytes.length) & ~3;
  if (maxInspectLen < 12) return { matched: false };

  const fullNorm = normalizeArm64Slice(effBytes, maxInspectLen);
  const hits = [];
  const seenNames = new Set();

  for (const len of packIndex.lengths) {
    if (len > fullNorm.length) continue;
    // Prevent short-stub signatures (< 32B) from matching long unrelated functions
    if (len < HEXSIG_PATTERN_LEN && effectiveFuncSize > len + 8) continue;

    const hash64 = len === fullNorm.length
      ? fullNorm.patternHash64
      : fnv1a64(fullNorm.pattern.subarray(0, len));
    const bucket = packIndex.byLenAndHash.get(`${len}:${hash64}`);
    if (!bucket) continue;

    for (const entry of bucket) {
      if (effectiveFuncSize < entry.minFuncLen) continue;
      if (entry.baseConfidence < minConfidence) continue;
      if (!maskedPatternMatches(fullNorm.pattern, entry.pattern, entry.mask, entry.prologueLen)) continue;

      if ((entry.flags & HEXSIG_ENTRY_FLAGS.HAS_TAIL_CRC) && entry.tailLen > 0) {
        if (effBytes.length < entry.tailOffset + entry.tailLen) continue;
        const actualCrc = computeArm64TailCrc16(effBytes, entry.tailOffset, entry.tailLen);
        if (actualCrc === null || actualCrc !== entry.tailCrc16) continue;
      }

      hits.push(entry);
      seenNames.add(entry.symbolName);
    }

    // Prefer longest matching prologue length if we found a unique high-confidence match
    if (seenNames.size === 1) break;
    if (seenNames.size > 1) {
      return { matched: false, ambiguous: true, candidates: [...seenNames] };
    }
  }

  if (seenNames.size !== 1) return { matched: false };
  const winner = hits[0];
  return {
    matched: true,
    symbolName: winner.symbolName,
    confidence: winner.baseConfidence / 1000,
    baseConfidence: winner.baseConfidence,
    entry: winner,
    skippedLandingPads: skippedCount,
  };
}

async function readBytesFromApp(app, addrBig, readLen, customReader) {
  if (typeof customReader === 'function') {
    const out = await customReader(addrBig, readLen);
    return out instanceof Uint8Array ? out : null;
  }
  if (!app?.backend || typeof app.backend.readAt !== 'function') return null;
  const res = await app.backend.readAt(addrBig, readLen);
  if (res instanceof Uint8Array) return res;
  if (res && res.bytes instanceof Uint8Array && res.found !== false) return res.bytes;
  return null;
}

/**
 * Headless Node runner: scans unnamed functions in `app.symbols` against local
 * `dist/hexsig-hub/` arm64 packs and applies high-confidence matches via
 * `app.symbols.addNames(..., { source: 'hexsig', confidence, confirmed: false })`.
 */
export async function runLocalHexSigScan(app, options = {}) {
  const symbols = app?.symbols;
  if (!symbols || !symbols.funcs || symbols.funcs.length === 0) {
    return { scanned: 0, matched: 0, applied: 0, skippedNamed: 0, ambiguous: 0, packs: [] };
  }

  const hubDir = options.hubDir || DEFAULT_HEXSIG_HUB_DIR;
  const arch = options.arch || 'arm64';
  const format = options.format || 'elf';
  const platform = options.platform || 'linux';
  const minConfidence = options.minConfidence ?? 800;
  const readFunctionBytes = options.readFunctionBytes || null;
  const maxFunctions = options.maxFunctions ?? symbols.funcs.length;

  const packIndex = loadLocalArm64Packs(hubDir, {
    arch,
    format,
    platform,
    packIds: options.packIds || null,
  });

  if (!packIndex.entries.length) {
    return { scanned: 0, matched: 0, applied: 0, skippedNamed: 0, ambiguous: 0, packs: [] };
  }

  const toAdd = [];
  const matches = [];
  let scanned = 0;
  let skippedNamed = 0;
  let ambiguous = 0;
  const total = Math.min(symbols.funcs.length, maxFunctions);

  for (let i = 0; i < total; i++) {
    const addr = symbols.funcs[i];
    const existingName = typeof symbols.nameAt === 'function' ? symbols.nameAt(addr) : null;
    if (existingName && !isStrippedFunctionName(existingName)) {
      skippedNamed++;
      continue;
    }

    // Determine bounded function size if available
    const fnInfo = typeof symbols.functionAt === 'function' ? symbols.functionAt(addr) : null;
    const bound = fnInfo?.end ?? (typeof symbols.functionWindowBound === 'function' ? symbols.functionWindowBound(addr) : null);
    const funcSize = (bound != null && bound > addr) ? Number(bound - addr) : null;
    const readLen = funcSize != null ? Math.min(192, funcSize) : 192;
    if (readLen < 16) continue;

    const bytes = await readBytesFromApp(app, addr, readLen, readFunctionBytes);
    if (!bytes || bytes.length < 16) continue;

    scanned++;
    const res = matchArm64FunctionBytes(bytes, packIndex, { funcSize, minConfidence });
    if (res.ambiguous) {
      ambiguous++;
      continue;
    }
    if (!res.matched) continue;

    toAdd.push({
      addr,
      name: res.symbolName,
      provenance: {
        source: 'hexsig',
        confidence: res.confidence,
        confirmed: false,
      },
    });
    matches.push({
      addr,
      name: res.symbolName,
      confidence: res.confidence,
      skippedLandingPads: res.skippedLandingPads,
    });
  }

  let applied = 0;
  if (toAdd.length > 0 && typeof symbols.addNames === 'function') {
    applied = symbols.addNames(toAdd, { source: 'hexsig', confidence: 0.9, confirmed: false });
  }

  return {
    scanned,
    matched: matches.length,
    applied,
    skippedNamed,
    ambiguous,
    matches,
    packs: packIndex.packs,
  };
}
