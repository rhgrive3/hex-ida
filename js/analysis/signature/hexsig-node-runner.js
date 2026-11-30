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
  } else if ((w & 0xff000010) === 0x54000000) {
    // B.cond: wildcard imm19 [23:5]
    mask = 0xff00001f;
  } else if ((w & 0x7e000000) === 0x34000000) {
    // CBZ / CBNZ: wildcard imm19 [23:5]
    mask = 0xff00001f;
  } else if ((w & 0x7e000000) === 0x36000000) {
    // TBZ / TBNZ: wildcard imm14 [18:5]
    mask = 0xfff8001f;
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

  let structApplied = 0;
  if (options.enableStructural !== false) {
    try {
      structApplied = await runGlibcStructuralMatcher(app, { hubDir, maxFunctions: Math.min(8000, maxFunctions) });
      applied += structApplied;
    } catch { /* optional structural DB */ }
  }

  return {
    scanned,
    matched: matches.length + structApplied,
    applied,
    skippedNamed,
    ambiguous,
    matches,
    packs: packIndex.packs,
  };
}

const _structDbCache = new Map();
const STRUCT_LANDING_OR_NOP = new Set([
  0xd503201f, 0xd503241f, 0xd503245f, 0xd503249f, 0xd50324df,
  0xd503233f, 0xd503237f, 0xd50323bf, 0xd50323ff,
]);

function classifyArm64Op(w) {
  w = w >>> 0;
  if (STRUCT_LANDING_OR_NOP.has(w)) return -1;
  if (w === 0xd65f03c0 || (w & 0xfffffc1f) === 0xd65f0000) return 0;
  if (w === 0xd4000001) return 1;
  if ((w & 0xfc000000) === 0x94000000) return 2;
  if ((w & 0xfc000000) === 0x14000000) return 3;
  if ((w & 0xff000010) === 0x54000000 || (w & 0x7e000000) === 0x34000000 || (w & 0x7e000000) === 0x36000000) return 4;
  if ((w & 0xfffffc1f) === 0xd63f0000 || (w & 0xfffffc1f) === 0xd61f0000) return 5;
  if ((w & 0x1f000000) === 0x10000000) return 6;
  if ((w & 0x3a000000) === 0x28000000) return 7;
  if ((w & 0x3b000000) === 0x39000000 || (w & 0x3b200c00) === 0x38000000 || (w & 0x3b000000) === 0x18000000) {
    return ((w >>> 22) & 3) === 0 ? 8 : 9;
  }
  if ((w & 0x1f800000) === 0x12800000) return 10;
  if ((w & 0x1f000000) === 0x11000000 || (w & 0x1f000000) === 0x0b000000) {
    return (w & 0x20000000) ? 11 : 12;
  }
  if ((w & 0x1f000000) === 0x12000000 || (w & 0x1f000000) === 0x0a000000 || (w & 0x1f800000) === 0x13000000) return 13;
  if ((w & 0x1f000000) === 0x1b000000 || (w & 0x1fe00000) === 0x1ac00000) return 14;
  return 15;
}

function loadGlibcStructDb(hubDir = DEFAULT_HEXSIG_HUB_DIR) {
  if (_structDbCache.has(hubDir)) return _structDbCache.get(hubDir);
  const gzPath = path.join(hubDir, 'glibc-arm64-struct.json.gz');
  if (!fs.existsSync(gzPath)) return null;
  const db = JSON.parse(gunzipSync(fs.readFileSync(gzPath)).toString('utf8'));
  const byCallee = new Map();
  const byCaller = new Map();
  for (const [name, rec] of Object.entries(db.funcs || {})) {
    byCaller.set(name, new Set(rec.c || []));
    for (const callee of (rec.c || [])) {
      let s = byCallee.get(callee);
      if (!s) { s = []; byCallee.set(callee, s); }
      s.push(name);
    }
  }
  const indexed = { ...db, byCallee, byCaller };
  _structDbCache.set(hubDir, indexed);
  return indexed;
}

function cosineSim16(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < 16; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function readAsciiCStringAt(buf, off, maxLen = 128) {
  if (off < 0 || off >= buf.length) return null;
  let end = off;
  const lim = Math.min(buf.length, off + maxLen);
  while (end < lim && buf[end] !== 0) {
    const c = buf[end];
    if (c < 0x09 || (c > 0x0d && c < 0x20) || c > 0x7e) return null;
    end++;
  }
  if (end === lim || end - off < 5) return null;
  return Buffer.from(buf.buffer, buf.byteOffset + off, end - off).toString('utf8');
}

export async function runGlibcStructuralMatcher(app, { hubDir = DEFAULT_HEXSIG_HUB_DIR, maxFunctions = 8000 } = {}) {
  const db = loadGlibcStructDb(hubDir);
  if (!db) return 0;
  const symbols = app?.symbols;
  const file = app?.store?.get?.('file');
  const regions = app?.store?.get?.('regions') || [];
  if (!symbols?.funcs?.length || !file || typeof file.arrayBuffer !== 'function' || Number(file.size) > 32 * 1024 * 1024) return 0;

  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const mappedRegions = regions
    .filter((r) => r && r.vmAddr != null && r.size > 0n && r.fileOffset != null && !r.zerofill)
    .map((r) => ({ lo: BigInt(r.vmAddr), hi: BigInt(r.vmAddr) + BigInt(r.size), off: Number(r.fileOffset), exec: !!r.exec }));

  const vaToOff = (va) => {
    for (let i = 0; i < mappedRegions.length; i++) {
      const r = mappedRegions[i];
      if (va >= r.lo && va < r.hi) return r.off + Number(va - r.lo);
    }
    return -1;
  };

  const total = Math.min(symbols.funcs.length, maxFunctions);
  const feats = new Map();
  const namedByAddr = new Map();
  const assignedNames = new Set();

  for (let i = 0; i < total; i++) {
    const addr = symbols.funcs[i];
    const existing = symbols.nameAt?.(addr) || null;
    if (existing && !isStrippedFunctionName(existing)) {
      namedByAddr.set(addr, existing);
      assignedNames.add(existing);
    }
    const fnInfo = symbols.functionAt?.(addr);
    const bound = fnInfo?.end ?? symbols.functionWindowBound?.(addr) ?? null;
    if (bound == null || bound <= addr) continue;
    const size = Math.min(16384, Number(bound - addr));
    if (size < 16) continue;
    const fOff = vaToOff(addr);
    if (fOff < 0 || fOff + size > fileBytes.length) continue;

    const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset + fOff, size);
    const hist = new Array(16).fill(0);
    const syscalls = new Set();
    const consts = new Set();
    const strings = new Set();
    const adrpPage = new Map();
    let effectiveInsns = 0;
    let lastX8Imm = -1, lastX8Age = 99;
    const nInsns = size >>> 2;
    let seq20 = '', seq12 = '';
    for (let j = 0; j < nInsns; j++) {
      const w = dv.getUint32(j * 4, true);
      const cls = classifyArm64Op(w);
      if (cls >= 0) {
        hist[cls]++;
        effectiveInsns++;
        if (seq20.length < 20) {
          const ch = cls.toString(16);
          seq20 += ch;
          if (seq12.length < 12) seq12 += ch;
        }
      }
      if ((w & 0x7fe0001f) === 0x52800008) {
        lastX8Imm = (w >>> 5) & 0xffff; lastX8Age = 0;
      } else if (w === 0xd4000001 && lastX8Age <= 10 && lastX8Imm >= 0) {
        syscalls.add(lastX8Imm);
      } else {
        lastX8Age++;
      }
      if ((w & 0x7f800000) === 0x52800000 || (w & 0x7f800000) === 0x72800000) {
        const imm16 = (w >>> 5) & 0xffff;
        if (imm16 >= 0x100 && imm16 !== 0xffff && imm16 !== 0x1000 && imm16 !== 0x2000 && imm16 !== 0x4000 && imm16 !== 0x8000) consts.add(imm16);
      }
      // Track ADRP + ADD -> .rodata string
      if ((w & 0x9f000000) === 0x90000000) {
        const rd = w & 0x1f;
        const immlo = (w >>> 29) & 3;
        const immhi = (w >>> 5) & 0x7ffff;
        let imm = (immhi << 2) | immlo;
        if (imm & 0x100000) imm -= 0x200000;
        const pc = addr + BigInt(j * 4);
        adrpPage.set(rd, (pc & ~0xfffn) + (BigInt(imm) << 12n));
      } else if ((w & 0x7f800000) === 0x11000000) {
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const page = adrpPage.get(rn);
        if (page != null) {
          const imm12 = (w >>> 10) & 0xfff;
          const shift = ((w >>> 22) & 1) ? 12 : 0;
          const targetVa = page + BigInt(imm12 << shift);
          const sOff = vaToOff(targetVa);
          if (sOff >= 0) {
            const st = readAsciiCStringAt(fileBytes, sOff);
            if (st) strings.add(st);
          }
        }
        adrpPage.delete(rd);
      } else if ((w & 0x1f000000) === 0x0a000000 || (w & 0x1f000000) === 0x0b000000 || (w & 0x1f800000) === 0x12800000) {
        adrpPage.delete(w & 0x1f);
      }
    }
    feats.set(addr, { addr, end: bound, n: effectiveInsns, hist, syscalls: [...syscalls], consts, strings: [...strings], seq20, seq12 });
  }

  const newlyNamed = [];
  const assign = (addr, name, confidence) => {
    if (namedByAddr.has(addr) || assignedNames.has(name)) return false;
    namedByAddr.set(addr, name);
    assignedNames.add(name);
    newlyNamed.push({ addr, name, provenance: { source: 'hexsig-struct', confidence, confirmed: false } });
    return true;
  };

  // Pass 1A: Unique .rodata string anchors
  for (const f of feats.values()) {
    if (namedByAddr.has(f.addr) || f.n < 4) continue;
    const hits = new Set();
    for (const st of f.strings) {
      const owner = db.uniqueStrings?.[st];
      if (owner) hits.add(owner);
    }
    if (hits.size === 1) {
      const name = [...hits][0];
      const rec = db.funcs?.[name];
      if (!rec || Math.min(f.n, rec.n) / Math.max(f.n, rec.n) >= 0.30 || Math.abs(f.n - rec.n) <= 10) {
        assign(f.addr, name, 0.92);
      }
    }
  }

  // Pass 1B: Unique Linux aarch64 syscall anchors
  for (const f of feats.values()) {
    if (namedByAddr.has(f.addr) || f.syscalls.length !== 1) continue;
    const rec = db.uniqueSyscalls?.[String(f.syscalls[0])];
    if (rec && (Math.min(f.n, rec.n) / Math.max(f.n, rec.n) >= 0.30 || Math.abs(f.n - rec.n) <= 12)) {
      assign(f.addr, rec.name, 0.90);
    }
  }

  // Pass 1C: Unique 20-insn register-agnostic opcode-sequence anchors (strict cosine + size verification)
  if (db.uniqueSeq20) {
    for (const f of feats.values()) {
      if (namedByAddr.has(f.addr) || !f.seq20 || f.seq20.length !== 20) continue;
      const name = db.uniqueSeq20[f.seq20];
      if (!name) continue;
      const rec = db.funcs?.[name];
      if (!rec) continue;
      const sizeSim = Math.min(f.n, rec.n) / Math.max(f.n, rec.n);
      const opCos = cosineSim16(f.hist, rec.h);
      if (sizeSim >= 0.72 && opCos >= 0.95) {
        assign(f.addr, name, 0.91);
      }
    }
  }

  // Pass 1D: Unique 12-insn opcode-sequence + size-bucket anchors (strict cosine >= 0.97)
  if (db.uniqueSeq12) {
    for (const f of feats.values()) {
      if (namedByAddr.has(f.addr) || !f.seq12 || f.seq12.length !== 12 || f.n > 40) continue;
      const name = db.uniqueSeq12[`${f.seq12}:${Math.round(f.n / 2)}`];
      if (!name) continue;
      const rec = db.funcs?.[name];
      if (!rec) continue;
      const sizeSim = Math.min(f.n, rec.n) / Math.max(f.n, rec.n);
      const opCos = cosineSim16(f.hist, rec.h);
      if (sizeSim >= 0.85 && opCos >= 0.97) {
        assign(f.addr, name, 0.89);
      }
    }
  }

  // Pass 2: Iterative callgraph-anchored structural propagation (requires app.program)
  const prog = app?.program;
  if (prog && typeof prog.calleesOf === 'function') {
    const fnCallees = new Map();
    const fnCallers = new Map();
    for (const f of feats.values()) {
      const edges = prog.calleesOf(f.addr, f.end) || [];
      const cs = new Set();
      for (const e of edges) {
        const t = BigInt(e.target ?? e.addr ?? 0n);
        if (t !== f.addr && feats.has(t)) {
          cs.add(t);
          let set = fnCallers.get(t);
          if (!set) { set = new Set(); fnCallers.set(t, set); }
          set.add(f.addr);
        }
      }
      fnCallees.set(f.addr, cs);
    }

    for (let iter = 0; iter < 10; iter++) {
      const proposals = [];
      for (const f of feats.values()) {
        if (namedByAddr.has(f.addr) || f.n < 5) continue;
        const namedCallees = new Set();
        for (const t of (fnCallees.get(f.addr) || [])) {
          const n = namedByAddr.get(t);
          if (n) namedCallees.add(n);
        }
        const namedCallers = new Set();
        for (const c of (fnCallers.get(f.addr) || [])) {
          const n = namedByAddr.get(c);
          if (n) namedCallers.add(n);
        }
        if (namedCallees.size === 0 && namedCallers.size === 0) continue;

        const cands = new Set();
        for (const nc of namedCallees) {
          for (const dbFn of (db.byCallee.get(nc) || [])) {
            if (!assignedNames.has(dbFn)) cands.add(dbFn);
          }
        }
        for (const nCaller of namedCallers) {
          for (const dbCallee of (db.byCaller.get(nCaller) || [])) {
            if (!assignedNames.has(dbCallee) && db.funcs[dbCallee]) cands.add(dbCallee);
          }
        }
        if (cands.size === 0) continue;

        let best = null, second = null;
        for (const candName of cands) {
          const rec = db.funcs[candName];
          if (!rec) continue;
          const sizeSim = Math.min(f.n, rec.n) / Math.max(f.n, rec.n);
          if (sizeSim < 0.45 && Math.abs(f.n - rec.n) > 8) continue;
          const opCos = cosineSim16(f.hist, rec.h);
          if (opCos < 0.88) continue;

          const dbCalleeSet = db.byCaller.get(candName) || new Set();
          let sharedCallees = 0;
          for (const nc of namedCallees) if (dbCalleeSet.has(nc)) sharedCallees++;
          let sharedCallers = 0;
          for (const nCaller of namedCallers) {
            if (db.byCaller.get(nCaller)?.has(candName)) sharedCallers++;
          }
          const sharedEdges = sharedCallees + sharedCallers;
          if (sharedEdges === 0) continue;
          if (sharedEdges === 1) {
            // Only allow 1-edge propagation through a specific/rare neighbor (degree <= 6),
            // never through ubiquitous hubs like free/malloc/memcpy/abort (eliminates libgcc FPs).
            let hasRareEdge = false;
            for (const nc of namedCallees) {
              if (dbCalleeSet.has(nc) && (db.byCallee.get(nc)?.length ?? 99) <= 10) { hasRareEdge = true; break; }
            }
            if (!hasRareEdge) {
              for (const nCaller of namedCallers) {
                if (db.byCaller.get(nCaller)?.has(candName) && (db.byCaller.get(nCaller)?.size ?? 99) <= 10) { hasRareEdge = true; break; }
              }
            }
            if (!hasRareEdge || opCos < 0.95 || sizeSim < 0.74) continue;
          } else if (opCos < 0.90 || sizeSim < 0.50) {
            continue;
          }

          const unionEdges = Math.max(1, namedCallees.size + dbCalleeSet.size - sharedCallees + namedCallers.size);
          const edgeScore = sharedEdges / unionEdges;
          let constHits = 0;
          for (const k of (rec.k || [])) if (f.consts.has(k)) constHits++;
          const constBonus = constHits > 0 ? Math.min(0.15, constHits * 0.06) : 0;
          const sysBonus = (f.syscalls.length && rec.s?.length && f.syscalls.some((x) => rec.s.includes(x))) ? 0.20 : 0;
          const score = 0.42 * opCos + 0.16 * sizeSim + 0.32 * edgeScore + constBonus + sysBonus + (sharedEdges >= 2 ? 0.08 : 0);

          if (!best || score > best.score) { second = best; best = { name: candName, score, sharedEdges, opCos, sizeSim }; }
          else if (!second || score > second.score) { second = { name: candName, score }; }
        }
        if (!best) continue;
        const margin = second ? (best.score - second.score) : 0.5;
        if (margin >= 0.09) {
          proposals.push({ addr: f.addr, name: best.name, score: best.score, margin });
        }
      }
      if (!proposals.length) break;
      proposals.sort((a, b) => (b.margin - a.margin) || (b.score - a.score));
      let addedThisIter = 0;
      for (const prop of proposals) {
        if (assign(prop.addr, prop.name, Math.min(0.89, 0.75 + prop.margin * 0.3))) addedThisIter++;
      }
      if (addedThisIter === 0) break;
    }
  }

  if (newlyNamed.length > 0 && typeof symbols.addNames === 'function') {
    return symbols.addNames(newlyNamed, { source: 'hexsig-struct', confidence: 0.85, confirmed: false });
  }
  return 0;
}
