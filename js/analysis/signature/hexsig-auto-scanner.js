// Background automatic HEX-SIG signature scanner (v6 Track 2 + Review Item 5.2).
// INV-005 compliant: zero architecture or semantics imports.

import {
  AUTO_ANALYSIS_STATUS,
  isStrippedFunctionName,
  normalizeVaHex,
  safeInvokeCallback,
  toSafeByteSize,
} from '../common/v6-auto-contracts.js';
import {
  HEXSIG_ARCH_NONE,
  HEXSIG_ARCH_ARM64,
  HEXSIG_ARCH_X86_64,
  fnv1a64,
  crc16Ccitt,
  computeConstHash64,
  computeStringHash64,
} from './hex-sig-extractor.js';
import { HEXSIG_VERDICT, HEXSIG_THRESHOLDS } from './hex-sig-index.js';
import { selectHexSigPacksForBinary } from './hexsig-hub-loader.js';

export { isStrippedFunctionName };

const DEFAULT_CHUNK_SIZE = 32;
const DEFAULT_MAX_BUDGET_MS = 800;
const DEFAULT_MAX_PACKS = 2;
const DEFAULT_READ_BYTES = 64;
const MAX_READ_BYTES = 256;
const MIN_ANCHOR_STRING_LEN = 6;
const MASK64 = 0xffffffffffffffffn;

function safeMask64(value) {
  if (value === null || value === undefined) return 0n;
  try {
    return BigInt(value) & MASK64;
  } catch {
    return 0n;
  }
}

function defaultYield() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Resolve an architecture identifier or name into a numeric HEX-SIG arch ID.
 * Returns HEXSIG_ARCH_NONE (0) for unsupported or unknown architectures.
 * @param {number|string|null|undefined} arch
 * @returns {number}
 */
export function resolveHexSigArchId(arch) {
  if (arch === HEXSIG_ARCH_ARM64) return HEXSIG_ARCH_ARM64;
  if (arch === HEXSIG_ARCH_X86_64) return HEXSIG_ARCH_X86_64;
  if (typeof arch !== 'string') return HEXSIG_ARCH_NONE;
  const norm = arch.trim().toLowerCase();
  if (norm === 'arm64' || norm === 'aarch64' || norm === 'arm64e' || norm === 'arm64_32') {
    return HEXSIG_ARCH_ARM64;
  }
  if (norm === 'x86_64' || norm === 'x86-64' || norm === 'x64' || norm === 'amd64') {
    return HEXSIG_ARCH_X86_64;
  }
  return HEXSIG_ARCH_NONE;
}

function archIdToSelectionArch(archId) {
  if (archId === HEXSIG_ARCH_ARM64) return 'arm64';
  if (archId === HEXSIG_ARCH_X86_64) return 'x64';
  return '';
}

/**
 * Normalize a HexSig library descriptor or string into a displayable library name.
 * @param {string|object|null|undefined} lib
 * @returns {string}
 */
export function normalizeHexSigLibName(lib) {
  if (typeof lib === 'string') return lib.trim();
  if (!lib || typeof lib !== 'object') return '';
  for (const key of ['libName', 'name', 'vendorName', 'vendor', 'packId']) {
    const val = lib[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return '';
}

/**
 * Validate that a byte buffer contains plausible little-endian ARM64 machine code
 * rather than zero padding, 0xFF filler, ASCII text, or unallocated opcodes.
 * Pure bit-pattern check (INV-005 compliant).
 * @param {Uint8Array|ArrayLike<number>|null|undefined} codeBytes
 * @returns {boolean}
 */
export function isPlausibleArm64Code(codeBytes) {
  if (!codeBytes || codeBytes.length < 4) return false;
  const bytes = codeBytes instanceof Uint8Array ? codeBytes : new Uint8Array(codeBytes);
  const wordCount = Math.min(16, Math.floor(bytes.length / 4));
  if (wordCount === 0) return false;

  // Reject pure printable ASCII / NUL text buffers mistaken for code.
  const inspectByteLen = wordCount * 4;
  let asciiLikeBytes = 0;
  for (let i = 0; i < inspectByteLen; i++) {
    const b = bytes[i];
    if (b === 0x00 || b === 0x0a || b === 0x0d || b === 0x09 || (b >= 0x20 && b <= 0x7e)) {
      asciiLikeBytes++;
    }
  }
  if (inspectByteLen >= 8 && asciiLikeBytes === inspectByteLen) {
    return false;
  }

  let validInsns = 0;
  let firstInsnValid = false;
  for (let i = 0; i < wordCount; i++) {
    const off = i * 4;
    const word = (
      bytes[off]
      | (bytes[off + 1] << 8)
      | (bytes[off + 2] << 16)
      | (bytes[off + 3] << 24)
    ) >>> 0;
    if (word === 0x00000000 || word === 0xffffffff) {
      if (i === 0) return false;
      continue;
    }
    // In AArch64, major decode group bits [28:25]: 0..3 are reserved/unallocated in base A64.
    const op0 = (word >>> 25) & 0xf;
    if (op0 >= 4) {
      validInsns++;
      if (i === 0) firstInsnValid = true;
    }
  }

  if (!firstInsnValid) return false;
  return validInsns * 4 >= wordCount * 3; // >= 75% valid A64 instructions
}

/**
 * Check if an ARM64 byte prefix starts with a recognizable standard iOS function prologue
 * (PACIBSP/BTI, STP x29/x30, SUB SP, or register move/load/branch).
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function hasArm64PrologueHint(bytes) {
  if (!bytes || bytes.length < 4) return false;
  const w0 = (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0;
  // PACIBSP (0xd503237f) or BTI (0xd50324xx)
  if (w0 === 0xd503237f || ((w0 & 0xffffff1f) >>> 0) === 0xd503241f) return true;
  // STP pre-index/signed-offset involving SP (rn=31 -> bits [9:5]=0x1f)
  if (((w0 & 0x3a0003e0) >>> 0) === 0x280003e0) return true;
  // SUB SP, SP, #imm (0xd10xxxxx/0xd14xxxxx with rd=31, rn=31, bit23=0 excluding MTE SUBG)
  if (((w0 & 0xff8003ff) >>> 0) === 0xd10003ff) return true;
  return false;
}

function normalizeAnchorStrings(rawStrings) {
  if (!Array.isArray(rawStrings) || rawStrings.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const s of rawStrings) {
    if (typeof s !== 'string') continue;
    const trimmed = s.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeAnchorConstants(rawConstants) {
  if (!Array.isArray(rawConstants) || rawConstants.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const c of rawConstants) {
    if (c === null || c === undefined) continue;
    let v;
    try {
      v = BigInt(c) & MASK64;
    } catch {
      continue;
    }
    if (v <= 16n || v === MASK64) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function normalizePrologueBytesForArch(bytes, archId, maxBytes = 32, normalizerVersion = 2) {
  const limit = Math.min(maxBytes, bytes.length);
  if (limit <= 0) return new Uint8Array(0);
  if (archId === HEXSIG_ARCH_ARM64) {
    const aligned = limit & ~3;
    const out = new Uint8Array(limit);
    let adrpRegMask = 0;
    for (let off = 0; off < aligned; off += 4) {
      const w = (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
      let m = 0xffffffff;
      if ((w & 0x1f000000) === 0x10000000) {
        m = 0x9f00001f;
        const rd = w & 31;
        if (rd < 31) adrpRegMask = (adrpRegMask | (1 << rd)) >>> 0;
      } else if ((w & 0x7c000000) === 0x14000000) {
        m = 0xfc000000;
        if (((w & 0x80000000) >>> 0) !== 0) adrpRegMask = (adrpRegMask & ~0x4007ffff) >>> 0;
      } else if (((w & 0xfffffc1f) >>> 0) === 0xd63f0000) {
        adrpRegMask = (adrpRegMask & ~0x4007ffff) >>> 0;
      } else if (((w & 0xff000010) >>> 0) === 0x54000000 || (w & 0x7e000000) === 0x34000000) {
        m = 0xff00001f;
      } else if ((w & 0x7e000000) === 0x36000000) {
        m = 0xfff8001f;
      } else if ((w & 0x3b000000) === 0x18000000) {
        m = 0xff00001f;
        const isFp = (w & 0x04000000) !== 0;
        const isPrfm = !isFp && ((w >>> 30) === 3);
        if (!isFp && !isPrfm) {
          const rt = w & 31;
          if (rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
        }
      } else if ((w & 0x7f800000) === 0x11000000) {
        const rn = (w >>> 5) & 31;
        const rd = w & 31;
        if (rn < 31 && ((adrpRegMask & (1 << rn)) !== 0)) m = 0xff8003ff;
        if (rd < 31) adrpRegMask = (adrpRegMask & ~(1 << rd)) >>> 0;
      } else if ((w & 0x3b000000) === 0x39000000) {
        const rn = (w >>> 5) & 31;
        const rt = w & 31;
        if (rn < 31 && ((adrpRegMask & (1 << rn)) !== 0)) m = 0xffc003ff;
        const opc = (w >>> 22) & 3;
        const isFp = (w & 0x04000000) !== 0;
        const isPrfm = !isFp && ((w >>> 30) === 3) && (opc === 2);
        if (!isFp && !isPrfm && opc !== 0 && rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
      } else if ((w & 0x3a000000) === 0x28000000) {
        const isFp = (w & 0x04000000) !== 0;
        const isLoad = (w & 0x00400000) !== 0;
        if (!isFp && isLoad) {
          const rt = w & 31;
          const rt2 = (w >>> 10) & 31;
          if (rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
          if (rt2 < 31) adrpRegMask = (adrpRegMask & ~(1 << rt2)) >>> 0;
        }
        const wbMode = (w >>> 23) & 3;
        if (wbMode === 1 || wbMode === 3) {
          const rn = (w >>> 5) & 31;
          if (rn < 31) adrpRegMask = (adrpRegMask & ~(1 << rn)) >>> 0;
        }
      } else if ((w & 0x3b000000) === 0x38000000) {
        const opc = (w >>> 22) & 3;
        const isFp = (w & 0x04000000) !== 0;
        const isPrfm = !isFp && ((w >>> 30) === 3) && (opc === 2);
        if (!isFp && !isPrfm && opc !== 0) {
          const rt = w & 31;
          if (rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
        }
        // bit 21 == 0 and bit 10 == 1: immediate pre/post-index, not register offset.
        if (normalizerVersion !== 1 && (w & 0x00200400) === 0x00000400) {
          const rn = (w >>> 5) & 31;
          if (rn < 31) adrpRegMask = (adrpRegMask & ~(1 << rn)) >>> 0;
        }
      } else {
        const rd = w & 31;
        if (rd < 31) adrpRegMask = (adrpRegMask & ~(1 << rd)) >>> 0;
      }
      const nw = (w & m) >>> 0;
      out[off] = nw & 0xff;
      out[off + 1] = (nw >>> 8) & 0xff;
      out[off + 2] = (nw >>> 16) & 0xff;
      out[off + 3] = (nw >>> 24) & 0xff;
    }
    for (let k = aligned; k < limit; k++) out[k] = bytes[k];
    return out;
  }
  return bytes.subarray(0, limit);
}

function countMaskedPrefixMatches(codeBytes, entry) {
  if (!codeBytes || !entry?.pattern || !entry?.mask) return { matchedBytes: 0, totalBytes: 0, fullMatch: false };
  const len = Math.min(entry.prologueLen ?? entry.length ?? 0, entry.pattern.length, entry.mask.length, codeBytes.length);
  if (len <= 0) return { matchedBytes: 0, totalBytes: 0, fullMatch: false };
  const entryArch = entry.arch ?? entry.archId ?? HEXSIG_ARCH_NONE;
  const cmpBytes = entryArch === HEXSIG_ARCH_ARM64
    ? normalizePrologueBytesForArch(codeBytes, HEXSIG_ARCH_ARM64, len, entry.normalizerVersion ?? 1)
    : codeBytes;
  let matchedBytes = 0;
  let allMatch = true;
  for (let i = 0; i < len; i++) {
    const m = entry.mask[i] & 0xff;
    if ((cmpBytes[i] & m) === (entry.pattern[i] & m)) {
      if (allMatch) matchedBytes++;
    } else {
      allMatch = false;
    }
  }
  return { matchedBytes, totalBytes: len, fullMatch: allMatch && len >= 12 };
}

/**
 * Check whether a query provides at least one corroborating string or constant
 * anchor that matches `entry` (used to gate generic-prologue `requireAnchor` entries).
 */
function hasCorroboratingAnchor(query, entry) {
  if (!query || !entry) return false;
  const qFp = query.fingerprint || {};
  const eFp = entry.fingerprint || {};
  const qStrHash = safeMask64(qFp.l3StrHash64);
  const eStrHash = safeMask64(eFp.l3StrHash64);
  const qConstHash = safeMask64(qFp.l3ConstHash64);
  const eConstHash = safeMask64(eFp.l3ConstHash64);

  if (qStrHash !== 0n && eStrHash !== 0n && qStrHash === eStrHash) return true;
  if (qConstHash !== 0n && eConstHash !== 0n && qConstHash === eConstHash) return true;

  const qStrings = normalizeAnchorStrings(query.strings);
  const eStrings = Array.isArray(entry.strings) ? entry.strings : [];
  if (qStrings.length > 0 && eStrings.length > 0) {
    const qStrSet = new Set(qStrings);
    for (const es of eStrings) {
      if (typeof es === 'string' && es.length >= MIN_ANCHOR_STRING_LEN && qStrSet.has(es)) {
        return true;
      }
    }
  }

  const qConstants = normalizeAnchorConstants(query.constants);
  const eConstants = Array.isArray(entry.constants) ? entry.constants : [];
  if (qConstants.length > 0 && eConstants.length > 0) {
    const qConstSet = new Set(qConstants);
    let matchedConsts = 0;
    let hasLargeConst = false;
    for (const ec of eConstants) {
      const v = safeMask64(ec);
      if (v > 16n && qConstSet.has(v)) {
        matchedConsts++;
        if (v >= 0x10000n) hasLargeConst = true;
      }
    }
    if (matchedConsts >= 2 || (matchedConsts === 1 && hasLargeConst)) {
      return true;
    }
  }

  return false;
}

/**
 * Anchor-assisted matcher for stripped library functions when exact prologue bytes
 * vary across compiler/SDK builds, gated by ARM64 code validation and strict confidence/margin thresholds.
 */
function matchByAnchors(hexSigIndex, codeBytes, archId, query, matchOpts = {}) {
  if (!hexSigIndex || !Array.isArray(hexSigIndex.entries) || hexSigIndex.entries.length === 0) {
    return null;
  }
  if (archId === HEXSIG_ARCH_ARM64 && !isPlausibleArm64Code(codeBytes)) {
    return null;
  }

  const qFp = query?.fingerprint || {};
  const qStrHash = safeMask64(qFp.l3StrHash64);
  const qConstHash = safeMask64(qFp.l3ConstHash64);
  const qStrings = normalizeAnchorStrings(query?.strings);
  const qConstants = normalizeAnchorConstants(query?.constants);

  if (qStrHash === 0n && qConstHash === 0n && qStrings.length === 0 && qConstants.length === 0) {
    return null;
  }

  const qStrSet = new Set(qStrings);
  const qConstSet = new Set(qConstants);
  const qCryptoMask = (qFp.l3CryptoMask ?? 0) & 0xffff;
  const qLibHintMask = (qFp.l3LibHintMask ?? 0) & 0xffff;

  const minScore = Number.isFinite(matchOpts.anchorMinScore)
    ? matchOpts.anchorMinScore
    : HEXSIG_THRESHOLDS.AUTO_NAME_SCORE;
  const minMargin = Number.isFinite(matchOpts.anchorMinMargin)
    ? matchOpts.anchorMinMargin
    : HEXSIG_THRESHOLDS.AUTO_NAME_MARGIN;

  const prologueHint = archId === HEXSIG_ARCH_ARM64 && hasArm64PrologueHint(codeBytes);

  let bestIdx = -1;
  let bestScore = 0;
  let secondScore = 0;

  // Track how many entries match each query anchor to guard against ambiguous anchors.
  const candidates = [];
  const archIndices = hexSigIndex.byArch instanceof Map
    ? (hexSigIndex.byArch.get(archId) || [])
    : null;
  const scanIndices = archIndices
    ? archIndices
    : Array.from({ length: hexSigIndex.entries.length }, (_, idx) => idx);
  for (const i of scanIndices) {
    const entry = hexSigIndex.entries[i];
    if (!entry) continue;
    if (!archIndices) {
      const entryArch = entry.arch ?? entry.archId ?? HEXSIG_ARCH_ARM64;
      if (entryArch !== archId) continue;
    }

    const eFp = entry.fingerprint || {};
    const eStrHash = safeMask64(eFp.l3StrHash64);
    const eConstHash = safeMask64(eFp.l3ConstHash64);

    const exactStrHashHit = qStrHash !== 0n && eStrHash !== 0n && qStrHash === eStrHash;
    const exactConstHashHit = qConstHash !== 0n && eConstHash !== 0n && qConstHash === eConstHash;

    // Individual string anchor overlap (for functions referencing extra strings beyond the signature anchor)
    let matchedStrings = 0;
    let maxMatchedStrLen = 0;
    const eStrings = Array.isArray(entry.strings) ? entry.strings : [];
    if (eStrings.length > 0 && qStrSet.size > 0) {
      for (const es of eStrings) {
        if (typeof es === 'string' && es.length >= MIN_ANCHOR_STRING_LEN && qStrSet.has(es)) {
          matchedStrings++;
          if (es.length > maxMatchedStrLen) maxMatchedStrLen = es.length;
        }
      }
    }

    // Individual constant anchor overlap
    let matchedConstants = 0;
    let hasLargeConstHit = false;
    const eConstants = Array.isArray(entry.constants) ? entry.constants : [];
    if (eConstants.length > 0 && qConstSet.size > 0) {
      for (const ec of eConstants) {
        const v = safeMask64(ec);
        if (v > 16n && qConstSet.has(v)) {
          matchedConstants++;
          if (v >= 0x10000n) hasLargeConstHit = true;
        }
      }
    }

    const hasStrSignal = exactStrHashHit || matchedStrings > 0;
    const hasConstSignal = exactConstHashHit || matchedConstants >= 2 || (matchedConstants === 1 && eConstants.length === 1 && hasLargeConstHit);

    if (!hasStrSignal && !hasConstSignal) continue;

    // Compute anchor confidence score (0..1000)
    let anchorScore = 0;
    if (exactStrHashHit) {
      anchorScore += 560;
    } else if (matchedStrings > 0) {
      const allEntryStrings = eStrings.length > 0 && matchedStrings >= eStrings.length;
      if (allEntryStrings) {
        anchorScore += 560;
      } else if (maxMatchedStrLen >= 10 || matchedStrings >= 2) {
        anchorScore += Math.min(540, 460 + (matchedStrings - 1) * 40);
      } else {
        anchorScore += 380;
      }
    }

    if (exactConstHashHit) {
      anchorScore += 520;
    } else if (matchedConstants > 0) {
      const allEntryConsts = eConstants.length > 0 && matchedConstants >= eConstants.length;
      if (allEntryConsts && (eConstants.length >= 2 || hasLargeConstHit)) {
        anchorScore += 520;
      } else if (matchedConstants >= 2) {
        anchorScore += 460;
      } else if (hasLargeConstHit) {
        anchorScore += 340;
      }
    }

    // Cap combined raw anchor contribution before code/prologue/crypto bonuses
    anchorScore = Math.min(760, anchorScore);

    // Code validation & prologue/pattern compatibility bonus
    const codeBonus = 180;
    const prefix = countMaskedPrefixMatches(codeBytes, entry);
    let prologueBonus = 0;
    if (prefix.fullMatch) {
      prologueBonus = 140;
    } else if (prefix.matchedBytes >= 8) {
      prologueBonus = 100;
    } else if (prologueHint) {
      prologueBonus = 60;
    }

    // Crypto & library hint bonuses/penalties
    let metaBonus = 0;
    const eCryptoMask = (eFp.l3CryptoMask ?? 0) & 0xffff;
    if (eCryptoMask !== 0 && qCryptoMask !== 0) {
      if ((eCryptoMask & qCryptoMask) !== 0) {
        metaBonus += 100;
      } else {
        metaBonus -= 220;
      }
    }
    const eLibHintMask = (eFp.l3LibHintMask ?? 0) & 0xffff;
    if (eLibHintMask !== 0 && qLibHintMask !== 0 && (eLibHintMask & qLibHintMask) !== 0) {
      metaBonus += 60;
    }

    const effectiveStrMatches = matchedStrings > 0
      ? matchedStrings
      : (exactStrHashHit ? Math.max(1, eStrings.length) : 0);
    const effectiveConstMatches = matchedConstants > 0
      ? matchedConstants
      : (exactConstHashHit ? Math.max(1, eConstants.length) : 0);
    // Single-string-only matches (no corroborating 2nd string, constant, or full byte pattern)
    // must never auto-name (e.g., callers/wrappers referencing a single shared library string).
    const isSingleStringOnly = effectiveStrMatches <= 1
      && effectiveConstMatches === 0
      && !prefix.fullMatch;

    let total = Math.max(0, Math.min(1000, anchorScore + codeBonus + prologueBonus + metaBonus));
    if (isSingleStringOnly) {
      total = Math.min(total, HEXSIG_THRESHOLDS.AUTO_NAME_SCORE - 1);
    }
    candidates.push({
      idx: i,
      score: total,
      exactStrHashHit,
      exactConstHashHit,
      matchedStrings,
      matchedConstants,
      isSingleStringOnly,
    });
  }

  if (candidates.length === 0) return null;

  // Uniqueness bonus: if exactly 1 entry in the DB matched the strong anchor, boost slightly.
  for (const c of candidates) {
    let finalScore = c.score;
    if (
      !c.isSingleStringOnly
      && candidates.length === 1
      && (c.exactStrHashHit || c.exactConstHashHit || c.matchedStrings >= 2 || c.matchedConstants >= 2 || (c.matchedStrings >= 1 && c.matchedConstants >= 1))
    ) {
      finalScore = Math.min(1000, finalScore + 100);
    }
    if (c.isSingleStringOnly) {
      finalScore = Math.min(finalScore, HEXSIG_THRESHOLDS.AUTO_NAME_SCORE - 1);
    }
    if (finalScore > bestScore) {
      secondScore = bestScore;
      bestScore = finalScore;
      bestIdx = c.idx;
    } else if (finalScore > secondScore) {
      secondScore = finalScore;
    }
  }

  const margin = Math.max(0, bestScore - secondScore);
  if (bestIdx < 0 || bestScore < minScore || margin < minMargin) {
    return null;
  }

  const entry = hexSigIndex.entries[bestIdx];
  const libObj = typeof hexSigIndex.getLib === 'function'
    ? hexSigIndex.getLib(entry.libId)
    : (Array.isArray(hexSigIndex.libs) ? hexSigIndex.libs[entry.libId] : null);

  return {
    engine: 'js',
    matched: true,
    entryIndex: bestIdx,
    symbolName: entry.symbolName,
    libId: entry.libId,
    lib: libObj || null,
    score1: bestScore,
    score2: secondScore,
    margin,
    verdict: HEXSIG_VERDICT.AUTO_NAME,
    anchorMatched: true,
  };
}

/**
 * Return a non-destructive copy of a HexSig hub manifest whose pack `arch` fields
 * are normalized to `'arm64'` or `'x64'` so `selectHexSigPacksForBinary` matches accurately.
 * @param {object|null|undefined} manifest
 * @returns {object}
 */
export function normalizeHexSigManifestForSelection(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    return { packs: [] };
  }
  const rawPacks = Array.isArray(manifest.packs) ? manifest.packs : [];
  const packs = [];
  for (const p of rawPacks) {
    if (!p || typeof p !== 'object') continue;
    let archId = resolveHexSigArchId(p.arch);
    if (archId === HEXSIG_ARCH_NONE && (p.arch == null || p.arch === '')) {
      archId = resolveHexSigArchId(p.archMask);
    }
    const normalizedArch = archIdToSelectionArch(archId);
    packs.push({
      ...p,
      arch: normalizedArch || (typeof p.arch === 'string' ? p.arch.trim().toLowerCase() : p.arch),
    });
  }
  return {
    ...manifest,
    packs,
  };
}

/**
 * Build a HexSigIndex.match() query object from raw function prologue bytes.
 * Merges optional custom `extractQuery(bytes, archId)` output and optional anchor metadata
 * (`strings`, `constants`, `cryptoMask`, `libHintMask`, `fingerprint`) when provided.
 * @param {Uint8Array|ArrayLike<number>} codeBytes
 * @param {number|string} archId
 * @param {Function|null} [extractQuery=null]
 * @param {object|null} [anchorContext=null]
 * @returns {object}
 */
// Pure bit-pattern prologue normalizer for patternHash64 parity with .hsig1 (INV-005 compliant).
function normalizePrologueBytesForHash(bytes, archId, normalizerVersion = 2) {
  if (!bytes || bytes.length === 0) return new Uint8Array(0);
  if (archId === HEXSIG_ARCH_ARM64) {
    const normLen = Math.min(32, bytes.length & ~3);
    if (normLen === 0) return bytes.subarray(0, Math.min(32, bytes.length));
    const out = new Uint8Array(normLen);
    let adrpRegMask = 0;
    for (let off = 0; off < normLen; off += 4) {
      const w = (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
      let m = 0xffffffff;
      if ((w & 0x1f000000) === 0x10000000) {
        m = 0x9f00001f;
        const rd = w & 31;
        if (rd < 31) adrpRegMask = (adrpRegMask | (1 << rd)) >>> 0;
      } else if ((w & 0x7c000000) === 0x14000000) {
        m = 0xfc000000;
        if (((w & 0x80000000) >>> 0) !== 0) adrpRegMask = (adrpRegMask & ~0x4007ffff) >>> 0;
      } else if (((w & 0xfffffc1f) >>> 0) === 0xd63f0000) {
        adrpRegMask = (adrpRegMask & ~0x4007ffff) >>> 0;
      } else if (((w & 0xff000010) >>> 0) === 0x54000000 || (w & 0x7e000000) === 0x34000000) {
        m = 0xff00001f;
      } else if ((w & 0x7e000000) === 0x36000000) {
        m = 0xfff8001f;
      } else if ((w & 0x3b000000) === 0x18000000) {
        m = 0xff00001f;
        const isFp = (w & 0x04000000) !== 0;
        const isPrfm = !isFp && ((w >>> 30) === 3);
        if (!isFp && !isPrfm) {
          const rt = w & 31;
          if (rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
        }
      } else if ((w & 0x7f800000) === 0x11000000) {
        const rn = (w >>> 5) & 31;
        const rd = w & 31;
        if (rn < 31 && ((adrpRegMask & (1 << rn)) !== 0)) m = 0xff8003ff;
        if (rd < 31) adrpRegMask = (adrpRegMask & ~(1 << rd)) >>> 0;
      } else if ((w & 0x3b000000) === 0x39000000) {
        const rn = (w >>> 5) & 31;
        const rt = w & 31;
        if (rn < 31 && ((adrpRegMask & (1 << rn)) !== 0)) m = 0xffc003ff;
        const opc = (w >>> 22) & 3;
        const isFp = (w & 0x04000000) !== 0;
        const isPrfm = !isFp && ((w >>> 30) === 3) && (opc === 2);
        if (!isFp && !isPrfm && opc !== 0 && rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
      } else if ((w & 0x3a000000) === 0x28000000) {
        const isFp = (w & 0x04000000) !== 0;
        const isLoad = (w & 0x00400000) !== 0;
        if (!isFp && isLoad) {
          const rt = w & 31;
          const rt2 = (w >>> 10) & 31;
          if (rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
          if (rt2 < 31) adrpRegMask = (adrpRegMask & ~(1 << rt2)) >>> 0;
        }
        const wbMode = (w >>> 23) & 3;
        if (wbMode === 1 || wbMode === 3) {
          const rn = (w >>> 5) & 31;
          if (rn < 31) adrpRegMask = (adrpRegMask & ~(1 << rn)) >>> 0;
        }
      } else if ((w & 0x3b000000) === 0x38000000) {
        const opc = (w >>> 22) & 3;
        const isFp = (w & 0x04000000) !== 0;
        const isPrfm = !isFp && ((w >>> 30) === 3) && (opc === 2);
        if (!isFp && !isPrfm && opc !== 0) {
          const rt = w & 31;
          if (rt < 31) adrpRegMask = (adrpRegMask & ~(1 << rt)) >>> 0;
        }
        // bit 21 == 0 and bit 10 == 1: immediate pre/post-index, not register offset.
        if (normalizerVersion !== 1 && (w & 0x00200400) === 0x00000400) {
          const rn = (w >>> 5) & 31;
          if (rn < 31) adrpRegMask = (adrpRegMask & ~(1 << rn)) >>> 0;
        }
      } else {
        const rd = w & 31;
        if (rd < 31) adrpRegMask = (adrpRegMask & ~(1 << rd)) >>> 0;
      }
      const nw = (w & m) >>> 0;
      out[off] = nw & 0xff;
      out[off + 1] = (nw >>> 8) & 0xff;
      out[off + 2] = (nw >>> 16) & 0xff;
      out[off + 3] = (nw >>> 24) & 0xff;
    }
    return out;
  }
  if (archId === HEXSIG_ARCH_X86_64) {
    const normLen = Math.min(32, bytes.length);
    const out = bytes.slice(0, normLen);
    const maskRange = (start, count) => {
      for (let k = 0; k < count && (start + k) < normLen; k++) out[start + k] = 0;
    };
    const consumeModrm = (p) => {
      if (p >= normLen) return normLen;
      const modrm = bytes[p++];
      const mod = (modrm >>> 6) & 3;
      const rm = modrm & 7;
      let sibDisp32 = false;
      if (mod !== 3 && rm === 4) {
        if (p >= normLen) return normLen;
        const sib = bytes[p++];
        if (mod === 0 && (sib & 7) === 5) sibDisp32 = true;
      }
      if (mod === 0 && rm === 5) {
        maskRange(p, 4);
        return (p + 4 <= normLen) ? (p + 4) : normLen;
      }
      if (sibDisp32 || mod === 2) return (p + 4 <= normLen) ? (p + 4) : normLen;
      if (mod === 1) return (p + 1 <= normLen) ? (p + 1) : normLen;
      return p;
    };
    const twoByteHasModrm = (op2) => (
      (op2 >= 0x40 && op2 <= 0x4f) || (op2 >= 0x90 && op2 <= 0x9f)
      || op2 === 0xb6 || op2 === 0xb7 || op2 === 0xbe || op2 === 0xbf || op2 === 0xaf || op2 === 0x1f
      || op2 === 0xa3 || op2 === 0xab || op2 === 0xb3 || op2 === 0xbb || op2 === 0xbc || op2 === 0xbd
      || (op2 >= 0x10 && op2 <= 0x17) || (op2 >= 0x28 && op2 <= 0x2f)
    );
    const modrmOps = new Set([
      0x00, 0x01, 0x02, 0x03, 0x08, 0x09, 0x0a, 0x0b,
      0x20, 0x21, 0x22, 0x23, 0x28, 0x29, 0x2a, 0x2b,
      0x30, 0x31, 0x32, 0x33, 0x38, 0x39, 0x3a, 0x3b,
      0x63, 0x69, 0x6b,
      0x80, 0x81, 0x83, 0x84, 0x85, 0x86, 0x87,
      0x88, 0x89, 0x8a, 0x8b, 0x8d,
      0xc0, 0xc1, 0xc6, 0xc7,
      0xd0, 0xd1, 0xd2, 0xd3,
      0xf6, 0xf7, 0xfe, 0xff,
    ]);
    let pos = 0;
    while (pos < normLen) {
      if (pos + 4 <= normLen && bytes[pos] === 0xf3 && bytes[pos + 1] === 0x0f && bytes[pos + 2] === 0x1e && bytes[pos + 3] === 0xfa) {
        pos += 4;
        continue;
      }
      let p = pos;
      let has66 = false;
      while (p < normLen) {
        const b = bytes[p];
        if (b === 0x66) { has66 = true; p++; }
        else if (b === 0x67 || b === 0xf0 || b === 0xf2 || b === 0xf3 || b === 0x2e || b === 0x3e || b === 0x26 || b === 0x64 || b === 0x65) p++;
        else break;
      }
      let rex = 0;
      if (p < normLen && (bytes[p] & 0xf0) === 0x40) { rex = bytes[p++]; }
      if (p >= normLen) break;
      const op = bytes[p++];
      if (op === 0xe8 || op === 0xe9) {
        maskRange(p, 4);
        pos = (p + 4 <= normLen) ? (p + 4) : normLen;
      } else if (op === 0xeb || (op >= 0x70 && op <= 0x7f)) {
        maskRange(p, 1);
        pos = (p + 1 <= normLen) ? (p + 1) : normLen;
      } else if (op === 0x0f && p < normLen) {
        const op2 = bytes[p++];
        if (op2 >= 0x80 && op2 <= 0x8f) {
          maskRange(p, 4);
          pos = (p + 4 <= normLen) ? (p + 4) : normLen;
        } else if (op2 === 0xba) {
          p = consumeModrm(p);
          pos = (p + 1 <= normLen) ? (p + 1) : normLen;
        } else if (twoByteHasModrm(op2)) {
          pos = consumeModrm(p);
        } else {
          pos = p;
        }
      } else if ((op >= 0x50 && op <= 0x5f) || op === 0x90 || op === 0xc3) {
        pos = p;
      } else if (op >= 0xb8 && op <= 0xbf) {
        const immLen = ((rex & 0x08) !== 0) ? 8 : (has66 ? 2 : 4);
        if (immLen >= 4) maskRange(p, immLen);
        pos = (p + immLen <= normLen) ? (p + immLen) : normLen;
      } else if (op === 0x6a || (op >= 0xb0 && op <= 0xb7) || op === 0x04 || op === 0x0c || op === 0x14 || op === 0x1c || op === 0x24 || op === 0x2c || op === 0x34 || op === 0x3c || op === 0xa8) {
        pos = (p + 1 <= normLen) ? (p + 1) : normLen;
      } else if (op === 0x68 || op === 0x05 || op === 0x0d || op === 0x15 || op === 0x1d || op === 0x25 || op === 0x2d || op === 0x35 || op === 0x3d || op === 0xa9) {
        const ilen = has66 ? 2 : 4;
        pos = (p + ilen <= normLen) ? (p + ilen) : normLen;
      } else if (op === 0xc2) {
        pos = (p + 2 <= normLen) ? (p + 2) : normLen;
      } else if (modrmOps.has(op) && p < normLen) {
        const modrm = bytes[p];
        p = consumeModrm(p);
        if (op === 0x80 || op === 0x83 || op === 0xc0 || op === 0xc1 || op === 0xc6 || op === 0x6b) {
          p = (p + 1 <= normLen) ? (p + 1) : normLen;
        } else if (op === 0x81 || op === 0xc7 || op === 0x69) {
          const ilen = has66 ? 2 : 4;
          p = (p + ilen <= normLen) ? (p + ilen) : normLen;
        } else if (op === 0xf6 && (((modrm >>> 3) & 7) <= 1)) {
          p = (p + 1 <= normLen) ? (p + 1) : normLen;
        } else if (op === 0xf7 && (((modrm >>> 3) & 7) <= 1)) {
          const ilen = has66 ? 2 : 4;
          p = (p + ilen <= normLen) ? (p + ilen) : normLen;
        }
        pos = p;
      } else {
        pos = p;
      }
    }
    return out;
  }
  return bytes.subarray(0, Math.min(32, bytes.length));
}

export function buildHexSigMatchQuery(codeBytes, archId, extractQuery = null, anchorContext = null) {
  const bytes = codeBytes instanceof Uint8Array
    ? codeBytes
    : new Uint8Array(codeBytes || 0);
  const resolvedArch = typeof archId === 'number'
    ? archId
    : resolveHexSigArchId(archId);

  const pattern = normalizePrologueBytesForArch(bytes, resolvedArch, 32);
  const normPattern = normalizePrologueBytesForHash(bytes, resolvedArch);
  const patternHash64 = fnv1a64(normPattern);
  const tailLen = Math.min(32, Math.max(0, bytes.length - pattern.length));
  const crc16 = tailLen > 0
    ? crc16Ccitt(normalizePrologueBytesForArch(bytes.subarray(pattern.length, pattern.length + tailLen), resolvedArch, tailLen))
    : crc16Ccitt(pattern, pattern.length > 16 ? 16 : 0, pattern.length);

  const normalizerVersion = resolvedArch === HEXSIG_ARCH_ARM64 ? 2 : 1;
  const legacyPattern = normalizerVersion === 2 ? normalizePrologueBytesForArch(bytes, resolvedArch, 32, 1) : null;
  const legacyV1 = legacyPattern ? {
    pattern: legacyPattern,
    length: legacyPattern.length,
    patternHash64: fnv1a64(normalizePrologueBytesForHash(bytes, resolvedArch, 1)),
    crc16: tailLen > 0
      ? crc16Ccitt(normalizePrologueBytesForArch(bytes.subarray(pattern.length, pattern.length + tailLen), resolvedArch, tailLen, 1))
      : crc16Ccitt(legacyPattern, legacyPattern.length > 16 ? 16 : 0, legacyPattern.length),
    tailOffset: tailLen > 0 ? pattern.length : 0,
    tailLen,
  } : undefined;
  const baseQuery = {
    normalizerVersion,
    legacyV1,
    arch: resolvedArch,
    archId: resolvedArch,
    codeBytes: bytes,
    pattern,
    length: pattern.length,
    patternHash64,
    crc16,
    tailOffset: tailLen > 0 ? pattern.length : 0,
    tailLen,
  };

  if (anchorContext && typeof anchorContext === 'object') {
    const strings = normalizeAnchorStrings(anchorContext.strings);
    const constants = normalizeAnchorConstants(anchorContext.constants);
    const baseFp = anchorContext.fingerprint && typeof anchorContext.fingerprint === 'object'
      ? { ...anchorContext.fingerprint }
      : {};
    if (strings.length > 0) {
      baseQuery.strings = strings;
      if (baseFp.l3StrHash64 === undefined || baseFp.l3StrHash64 === 0n) {
        baseFp.l3StrHash64 = computeStringHash64(strings);
      }
    }
    if (constants.length > 0) {
      baseQuery.constants = constants;
      if (baseFp.l3ConstHash64 === undefined || baseFp.l3ConstHash64 === 0n) {
        baseFp.l3ConstHash64 = computeConstHash64(constants);
      }
    }
    if (typeof anchorContext.cryptoMask === 'number' && baseFp.l3CryptoMask === undefined) {
      baseFp.l3CryptoMask = anchorContext.cryptoMask & 0xffff;
    }
    if (typeof anchorContext.libHintMask === 'number' && baseFp.l3LibHintMask === undefined) {
      baseFp.l3LibHintMask = anchorContext.libHintMask & 0xffff;
    }
    if (Object.keys(baseFp).length > 0) {
      baseQuery.fingerprint = baseFp;
    }
  }

  if (typeof extractQuery === 'function') {
    const custom = extractQuery(bytes, resolvedArch, anchorContext);
    if (custom && typeof custom === 'object') {
      const mergedArch = custom.arch ?? custom.archId ?? resolvedArch;
      const mergedFp = (baseQuery.fingerprint && custom.fingerprint)
        ? { ...baseQuery.fingerprint, ...custom.fingerprint }
        : (custom.fingerprint ?? baseQuery.fingerprint);
      const merged = {
        ...baseQuery,
        ...custom,
        arch: mergedArch,
        archId: custom.archId ?? mergedArch,
        codeBytes: custom.codeBytes ?? bytes,
      };
      if (mergedFp !== undefined) {
        merged.fingerprint = mergedFp;
      }
      return merged;
    }
  }

  return baseQuery;
}

function toUint8ArrayOrNull(raw) {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  return null;
}

/**
 * Create a budgeted, abortable background HEX-SIG auto-scanner.
 */
export function createHexSigAutoScanner({
  hexSigIndex,
  hubLoader = null,
  mountPack = null,
  mountedPackIds = null,
  isPackMounted = null,
  extractQuery = null,
  getFunctionAnchors = null,
  matchOpts = null,
  chunkSize = DEFAULT_CHUNK_SIZE,
  maxBudgetMs = DEFAULT_MAX_BUDGET_MS,
  maxPacks = DEFAULT_MAX_PACKS,
  yieldFn = null,
  nowFn = () => Date.now(),
} = {}) {
  const safeChunkSize = Number.isFinite(Number(chunkSize)) && Number(chunkSize) >= 1
    ? Math.floor(Number(chunkSize))
    : DEFAULT_CHUNK_SIZE;
  const safeMaxBudgetMs = Number.isFinite(Number(maxBudgetMs)) && Number(maxBudgetMs) >= 0
    ? Number(maxBudgetMs)
    : DEFAULT_MAX_BUDGET_MS;
  const safeMaxPacks = Number.isFinite(Number(maxPacks)) && Number(maxPacks) >= 0
    ? Math.floor(Number(maxPacks))
    : DEFAULT_MAX_PACKS;
  const effectiveYieldFn = typeof yieldFn === 'function' ? yieldFn : defaultYield;
  const effectiveNowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
  const mountedSet = mountedPackIds instanceof Set ? mountedPackIds : new Set();

  function checkPackMounted(packId) {
    if (typeof isPackMounted === 'function') {
      try {
        if (isPackMounted(packId)) return true;
      } catch {
        // Ignore callback failure and fall back to internal set.
      }
    }
    return mountedSet.has(packId);
  }

  return {
    async run({
      binaryMeta = {},
      functions = [],
      readFunctionBytes,
      getFunctionAnchors: runGetFunctionAnchors = null,
      signal = null,
      onNamed = null,
      onBatchNamed = null,
      onProgress = null,
    } = {}) {
      const results = [];
      const errors = [];
      let scanned = 0;
      let named = 0;
      let skippedNamed = 0;
      const effectiveGetAnchors = typeof runGetFunctionAnchors === 'function'
        ? runGetFunctionAnchors
        : (typeof getFunctionAnchors === 'function' ? getFunctionAnchors : null);

      if (signal?.aborted) {
        safeInvokeCallback(onProgress, {
          phase: 'hexsig',
          status: AUTO_ANALYSIS_STATUS.ABORTED,
          completed: 0,
          total: 0,
        });
        return {
          status: AUTO_ANALYSIS_STATUS.ABORTED,
          scanned,
          named,
          skippedNamed,
          results,
          errors,
        };
      }

      if (!hexSigIndex || typeof hexSigIndex.match !== 'function') {
        safeInvokeCallback(onProgress, {
          phase: 'hexsig',
          status: AUTO_ANALYSIS_STATUS.SKIPPED,
          completed: 0,
          total: 0,
        });
        return {
          status: AUTO_ANALYSIS_STATUS.SKIPPED,
          scanned,
          named,
          skippedNamed,
          results,
          errors,
        };
      }

      const archId = resolveHexSigArchId(binaryMeta?.arch ?? binaryMeta?.archId);
      if (archId === HEXSIG_ARCH_NONE) {
        safeInvokeCallback(onProgress, {
          phase: 'hexsig',
          status: AUTO_ANALYSIS_STATUS.UNSUPPORTED_ARCH,
          completed: 0,
          total: 0,
        });
        return {
          status: AUTO_ANALYSIS_STATUS.UNSUPPORTED_ARCH,
          scanned,
          named,
          skippedNamed,
          results,
          errors,
        };
      }

      const startMs = effectiveNowFn();
      const isBudgetExceeded = () => (effectiveNowFn() - startMs) >= safeMaxBudgetMs;
      const funcList = Array.isArray(functions) ? functions : [];
      const totalFuncs = funcList.length;

      // Phase 1: Select & load packs via hubLoader (if configured).
      if (
        hubLoader
        && hubLoader.manifest
        && typeof hubLoader.loadPack === 'function'
        && safeMaxPacks > 0
      ) {
        const normalizedManifest = normalizeHexSigManifestForSelection(hubLoader.manifest);
        const selectedPacks = selectHexSigPacksForBinary(normalizedManifest, {
          arch: archIdToSelectionArch(archId),
          format: binaryMeta?.format || '',
          platform: binaryMeta?.platform || '',
        }).slice(0, safeMaxPacks);

        if (selectedPacks.length > 0) {
          safeInvokeCallback(onProgress, {
            phase: 'hexsig',
            status: AUTO_ANALYSIS_STATUS.RUNNING,
            completed: 0,
            total: totalFuncs,
            detail: 'loading_packs',
          });
        }

        for (const pack of selectedPacks) {
          if (signal?.aborted) {
            safeInvokeCallback(onProgress, {
              phase: 'hexsig',
              status: AUTO_ANALYSIS_STATUS.ABORTED,
              completed: 0,
              total: totalFuncs,
            });
            return {
              status: AUTO_ANALYSIS_STATUS.ABORTED,
              scanned,
              named,
              skippedNamed,
              results,
              errors,
            };
          }
          if (isBudgetExceeded()) {
            safeInvokeCallback(onProgress, {
              phase: 'hexsig',
              status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
              completed: 0,
              total: totalFuncs,
            });
            return {
              status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
              scanned,
              named,
              skippedNamed,
              results,
              errors,
            };
          }
          if (checkPackMounted(pack.packId)) continue;

          try {
            const loaded = await hubLoader.loadPack(pack.packId, { signal });
            if (signal?.aborted) {
              safeInvokeCallback(onProgress, {
                phase: 'hexsig',
                status: AUTO_ANALYSIS_STATUS.ABORTED,
                completed: 0,
                total: totalFuncs,
              });
              return {
                status: AUTO_ANALYSIS_STATUS.ABORTED,
                scanned,
                named,
                skippedNamed,
                results,
                errors,
              };
            }
            if (isBudgetExceeded()) {
              safeInvokeCallback(onProgress, {
                phase: 'hexsig',
                status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
                completed: 0,
                total: totalFuncs,
              });
              return {
                status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
                scanned,
                named,
                skippedNamed,
                results,
                errors,
              };
            }

            if (typeof mountPack === 'function') {
              const mRes = await mountPack(loaded);
              if (signal?.aborted) {
                safeInvokeCallback(onProgress, {
                  phase: 'hexsig',
                  status: AUTO_ANALYSIS_STATUS.ABORTED,
                  completed: 0,
                  total: totalFuncs,
                });
                return {
                  status: AUTO_ANALYSIS_STATUS.ABORTED,
                  scanned,
                  named,
                  skippedNamed,
                  results,
                  errors,
                };
              }
              if (mRes && mRes.ok === false) {
                errors.push({
                  packId: pack.packId,
                  reason: mRes.reason || 'mount_failed',
                });
              } else {
                mountedSet.add(pack.packId);
              }
            } else {
              const meta = loaded?.meta || pack;
              const decoded = loaded?.decoded;
              if (
                meta
                && Number.isSafeInteger(meta.libId)
                && meta.libId >= 0
                && meta.libId < 0xffff
                && Array.isArray(hexSigIndex.libs)
              ) {
                hexSigIndex.libs[meta.libId] = {
                  libId: meta.libId,
                  packId: meta.packId,
                  vendor: meta.vendor,
                  kind: meta.libKind,
                  libName: meta.libName,
                };
              }
              if (decoded && Array.isArray(decoded.entries) && typeof hexSigIndex.addEntry === 'function') {
                for (const entry of decoded.entries) {
                  hexSigIndex.addEntry(entry);
                }
              }
              mountedSet.add(pack.packId);
            }
          } catch (err) {
            errors.push({
              packId: pack.packId,
              reason: err?.message || String(err),
            });
            if (signal?.aborted) {
              safeInvokeCallback(onProgress, {
                phase: 'hexsig',
                status: AUTO_ANALYSIS_STATUS.ABORTED,
                completed: 0,
                total: totalFuncs,
              });
              return {
                status: AUTO_ANALYSIS_STATUS.ABORTED,
                scanned,
                named,
                skippedNamed,
                results,
                errors,
              };
            }
          }
        }
      }

      // Phase 2: Guard against empty index or missing reader.
      const entryCount = Array.isArray(hexSigIndex.entries) ? hexSigIndex.entries.length : 0;
      if (entryCount === 0) {
        const status = errors.length > 0
          ? AUTO_ANALYSIS_STATUS.OFFLINE
          : AUTO_ANALYSIS_STATUS.SKIPPED;
        safeInvokeCallback(onProgress, {
          phase: 'hexsig',
          status,
          completed: 0,
          total: totalFuncs,
        });
        return {
          status,
          scanned,
          named,
          skippedNamed,
          results,
          errors,
        };
      }

      if (typeof readFunctionBytes !== 'function') {
        safeInvokeCallback(onProgress, {
          phase: 'hexsig',
          status: AUTO_ANALYSIS_STATUS.SKIPPED,
          completed: 0,
          total: totalFuncs,
        });
        return {
          status: AUTO_ANALYSIS_STATUS.SKIPPED,
          scanned,
          named,
          skippedNamed,
          results,
          errors,
        };
      }

      // Phase 3: Chunked function scanning with WASM auto-demotion and budget enforcement.
      const baseMatchOpts = matchOpts && typeof matchOpts === 'object' ? { ...matchOpts } : {};
      let sessionPreferWasm = baseMatchOpts.preferWasm !== false;
      let chunkBatch = [];

      function flushChunkBatch() {
        if (chunkBatch.length === 0) return;
        const batch = chunkBatch;
        chunkBatch = [];
        safeInvokeCallback(onBatchNamed, batch);
      }

      safeInvokeCallback(onProgress, {
        phase: 'hexsig',
        status: AUTO_ANALYSIS_STATUS.RUNNING,
        completed: 0,
        total: totalFuncs,
      });

      for (let i = 0; i < totalFuncs; i++) {
        if (signal?.aborted) {
          flushChunkBatch();
          safeInvokeCallback(onProgress, {
            phase: 'hexsig',
            status: AUTO_ANALYSIS_STATUS.ABORTED,
            completed: i,
            total: totalFuncs,
          });
          return {
            status: AUTO_ANALYSIS_STATUS.ABORTED,
            scanned,
            named,
            skippedNamed,
            results,
            errors,
          };
        }

        if (isBudgetExceeded()) {
          flushChunkBatch();
          safeInvokeCallback(onProgress, {
            phase: 'hexsig',
            status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
            completed: i,
            total: totalFuncs,
          });
          return {
            status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
            scanned,
            named,
            skippedNamed,
            results,
            errors,
          };
        }

        const fn = funcList[i];
        if (fn && typeof fn === 'object') {
          const vaHex = normalizeVaHex(fn.vaHex ?? fn.va ?? fn.addr ?? fn.address);
          if (vaHex) {
            const oldName = typeof fn.name === 'string'
              ? fn.name
              : (fn.name == null ? null : String(fn.name));

            if (!isStrippedFunctionName(oldName)) {
              skippedNamed++;
            } else {
              const readLen = fn.size == null
                ? DEFAULT_READ_BYTES
                : Math.min(toSafeByteSize(fn.size, DEFAULT_READ_BYTES), MAX_READ_BYTES);

              if (readLen > 0) {
                let rawBytes = null;
                let readFailed = false;
                try {
                  rawBytes = await readFunctionBytes(vaHex, readLen, { signal });
                } catch (err) {
                  readFailed = true;
                  errors.push({
                    vaHex,
                    reason: err?.message || String(err),
                  });
                }

                if (signal?.aborted) {
                  flushChunkBatch();
                  safeInvokeCallback(onProgress, {
                    phase: 'hexsig',
                    status: AUTO_ANALYSIS_STATUS.ABORTED,
                    completed: i,
                    total: totalFuncs,
                  });
                  return {
                    status: AUTO_ANALYSIS_STATUS.ABORTED,
                    scanned,
                    named,
                    skippedNamed,
                    results,
                    errors,
                  };
                }

                if (!readFailed) {
                  const codeBytes = toUint8ArrayOrNull(rawBytes);
                  if (codeBytes && codeBytes.length >= 4) {
                    let anchorContext = null;
                    if (
                      Array.isArray(fn.strings)
                      || Array.isArray(fn.constants)
                      || typeof fn.cryptoMask === 'number'
                      || typeof fn.libHintMask === 'number'
                      || (fn.fingerprint && typeof fn.fingerprint === 'object')
                    ) {
                      anchorContext = {
                        strings: fn.strings,
                        constants: fn.constants,
                        cryptoMask: fn.cryptoMask,
                        libHintMask: fn.libHintMask,
                        fingerprint: fn.fingerprint,
                      };
                    }
                    if (effectiveGetAnchors) {
                      try {
                        const extraAnchors = await effectiveGetAnchors(vaHex, fn, { signal });
                        if (extraAnchors && typeof extraAnchors === 'object') {
                          if (anchorContext) {
                            const mergedFingerprint = (
                              anchorContext.fingerprint
                              && typeof anchorContext.fingerprint === 'object'
                              && extraAnchors.fingerprint
                              && typeof extraAnchors.fingerprint === 'object'
                            )
                              ? { ...anchorContext.fingerprint, ...extraAnchors.fingerprint }
                              : (extraAnchors.fingerprint !== undefined ? extraAnchors.fingerprint : anchorContext.fingerprint);
                            anchorContext = {
                              ...anchorContext,
                              ...extraAnchors,
                              ...(mergedFingerprint !== undefined ? { fingerprint: mergedFingerprint } : {}),
                              strings: [
                                ...(Array.isArray(anchorContext.strings) ? anchorContext.strings : []),
                                ...(Array.isArray(extraAnchors.strings) ? extraAnchors.strings : []),
                              ],
                              constants: [
                                ...(Array.isArray(anchorContext.constants) ? anchorContext.constants : []),
                                ...(Array.isArray(extraAnchors.constants) ? extraAnchors.constants : []),
                              ],
                            };
                          } else {
                            anchorContext = extraAnchors;
                          }
                        }
                      } catch {
                        // Ignore optional anchor provider errors and proceed with prologue matching.
                      }
                      if (signal?.aborted) {
                        flushChunkBatch();
                        safeInvokeCallback(onProgress, {
                          phase: 'hexsig',
                          status: AUTO_ANALYSIS_STATUS.ABORTED,
                          completed: i,
                          total: totalFuncs,
                        });
                        return {
                          status: AUTO_ANALYSIS_STATUS.ABORTED,
                          scanned,
                          named,
                          skippedNamed,
                          results,
                          errors,
                        };
                      }
                    }

                    scanned++;
                    try {

                      const query = buildHexSigMatchQuery(codeBytes, archId, extractQuery, anchorContext);
                      let res = hexSigIndex.match(query, {
                        ...baseMatchOpts,
                        preferWasm: sessionPreferWasm,
                      });

                      if (
                        sessionPreferWasm === true
                        && codeBytes.length >= 4
                        && hexSigIndex.entries.length > 0
                        && res?.engine === 'js'
                      ) {
                        sessionPreferWasm = false;
                      }

                      // Re-evaluate WASM prologue-only matches (HEX_SIG_MATCH_PROLOGUE, status === 1)
                      // through the JS path only when the matched entry has no tail-CRC16 contract
                      // (!(matchedEntry?.tailLen > 0)), preserving strict tail-CRC16 enforcement for
                      // tailLen > 0 entries while restoring JS/WASM parity for tailLen === 0 built-in signatures.
                      if (
                        res
                        && res.engine === 'wasm'
                        && res.verdict === HEXSIG_VERDICT.VENDOR_FOLD_ONLY
                        && res.wasmResult?.status === 1
                      ) {
                        const matchedEntry = (
                          typeof res.entryIndex === 'number'
                          && res.entryIndex >= 0
                          && Array.isArray(hexSigIndex.entries)
                        )
                          ? hexSigIndex.entries[res.entryIndex]
                          : null;
                        if (!(matchedEntry?.tailLen > 0)) {
                          const jsRes = hexSigIndex.match(query, {
                            ...baseMatchOpts,
                            preferWasm: false,
                          });
                          if (jsRes) {
                            res = jsRes;
                          }
                        }
                      }

                      // Promote high-confidence WASM prologue-only matches (VENDOR_FOLD_ONLY) to AUTO_NAME
                      // when corroborated by a string or constant anchor (e.g., tailLen=0 entries after callgraph/xref pass).
                      if (
                        res
                        && res.engine === 'wasm'
                        && res.matched === true
                        && res.verdict === HEXSIG_VERDICT.VENDOR_FOLD_ONLY
                        && Boolean(res.symbolName)
                        && (res.score1 ?? 0) >= HEXSIG_THRESHOLDS.AUTO_NAME_SCORE
                        && (res.margin ?? 0) >= HEXSIG_THRESHOLDS.AUTO_NAME_MARGIN
                      ) {
                        const matchedEntry = (
                          typeof res.entryIndex === 'number'
                          && res.entryIndex >= 0
                          && Array.isArray(hexSigIndex.entries)
                        )
                          ? hexSigIndex.entries[res.entryIndex]
                          : null;
                        if (matchedEntry && hasCorroboratingAnchor(query, matchedEntry)) {
                          res = {
                            ...res,
                            verdict: HEXSIG_VERDICT.AUTO_NAME,
                          };
                        }
                      }

                      // Gate generic-prologue (`requireAnchor`) entries: never promote to AUTO_NAME
                      // on prologue bytes alone without a corroborating string or constant anchor.
                      if (
                        res
                        && res.matched === true
                        && res.verdict === HEXSIG_VERDICT.AUTO_NAME
                        && Boolean(res.symbolName)
                      ) {
                        const matchedEntry = (
                          typeof res.entryIndex === 'number'
                          && res.entryIndex >= 0
                          && Array.isArray(hexSigIndex.entries)
                        )
                          ? hexSigIndex.entries[res.entryIndex]
                          : null;
                        if (matchedEntry?.requireAnchor === true && !hasCorroboratingAnchor(query, matchedEntry)) {
                          res = {
                            ...res,
                            matched: false,
                            verdict: HEXSIG_VERDICT.VENDOR_FOLD_ONLY,
                          };
                        }
                      }

                      // Anchor-assisted fallback for stripped functions with string/constant anchors
                      // when exact prologue bytes differ across SDK/compiler builds.
                      if (
                        !(res && res.matched === true && res.verdict === HEXSIG_VERDICT.AUTO_NAME && Boolean(res.symbolName))
                        && baseMatchOpts.enableAnchorMatch !== false
                      ) {
                        const anchorHit = matchByAnchors(hexSigIndex, codeBytes, archId, query, baseMatchOpts);
                        if (anchorHit) {
                          res = anchorHit;
                        }
                      }

                      if (
                        res
                        && res.matched === true
                        && res.verdict === HEXSIG_VERDICT.AUTO_NAME
                        && Boolean(res.symbolName)
                      ) {
                        const libObj = res.lib
                          ?? (typeof hexSigIndex.getLib === 'function' ? hexSigIndex.getLib(res.libId) : null);
                        const matchRecord = {
                          vaHex,
                          oldName,
                          newName: String(res.symbolName),
                          libId: typeof res.libId === 'number' ? res.libId : 0xffff,
                          libName: normalizeHexSigLibName(libObj),
                          score: typeof res.score1 === 'number'
                            ? res.score1
                            : (typeof res.confidence === 'number' ? res.confidence : 0),
                          margin: typeof res.margin === 'number' ? res.margin : 0,
                          engine: res.engine === 'wasm' ? 'wasm' : 'js',
                          verdict: res.verdict,
                        };
                        named++;
                        results.push(matchRecord);
                        chunkBatch.push(matchRecord);
                        safeInvokeCallback(onNamed, matchRecord);
                      }
                    } catch (err) {
                      errors.push({
                        vaHex,
                        reason: err?.message || String(err),
                      });
                    }
                  }
                }
              }
            }
          }
        }

        if ((i + 1) % safeChunkSize === 0 && (i + 1) < totalFuncs) {
          flushChunkBatch();
          safeInvokeCallback(onProgress, {
            phase: 'hexsig',
            status: AUTO_ANALYSIS_STATUS.RUNNING,
            completed: i + 1,
            total: totalFuncs,
          });
          if (isBudgetExceeded()) {
            safeInvokeCallback(onProgress, {
              phase: 'hexsig',
              status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
              completed: i + 1,
              total: totalFuncs,
            });
            return {
              status: AUTO_ANALYSIS_STATUS.BUDGET_EXHAUSTED,
              scanned,
              named,
              skippedNamed,
              results,
              errors,
            };
          }
          await effectiveYieldFn();
          if (signal?.aborted) {
            safeInvokeCallback(onProgress, {
              phase: 'hexsig',
              status: AUTO_ANALYSIS_STATUS.ABORTED,
              completed: i + 1,
              total: totalFuncs,
            });
            return {
              status: AUTO_ANALYSIS_STATUS.ABORTED,
              scanned,
              named,
              skippedNamed,
              results,
              errors,
            };
          }
        }
      }

      flushChunkBatch();
      safeInvokeCallback(onProgress, {
        phase: 'hexsig',
        status: AUTO_ANALYSIS_STATUS.DONE,
        completed: totalFuncs,
        total: totalFuncs,
      });
      return {
        status: AUTO_ANALYSIS_STATUS.DONE,
        scanned,
        named,
        skippedNamed,
        results,
        errors,
      };
    },
  };
}
