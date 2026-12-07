// Architecture-agnostic HEX-SIG function fingerprint & prologue signature extractor.
// 100% parity with cpp/include/hex_hexsig.hpp & cpp/src/analysis/hexsig_engine.cpp.
// INV-005: ZERO direct imports from js/targets/architecture/ or js/targets/abi/.

export const HEXSIG_PATTERN_LEN = 32;
export const HEXSIG_FP_BYTE_LEN = 64;

// Exact C++ HexSigArch constants (hex_hexsig.hpp)
export const HEXSIG_ARCH_NONE = 0;
export const HEXSIG_ARCH_ARM64 = 1; // 1 << 0
export const HEXSIG_ARCH_X86_64 = 2; // 1 << 1

export const HEXSIG_ENTRY_FLAGS = Object.freeze({
  NONE: 0,
  HAS_WILDCARDS: 1 << 0,
  HAS_TAIL_CRC: 1 << 1,
  VENDOR_LIB: 1 << 2,
  CRYPTO_LIB: 1 << 3,
  VERSION_MASKED: 1 << 4,
});

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

const FNV32_OFFSET = 0x811c9dc5;
const FNV32_PRIME = 0x01000193;

const MINHASH_SEEDS = [0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f];

/**
 * Exact 64-bit FNV-1a hash over a Uint8Array (matches C++ fnv1a_64).
 */
export function fnv1a64(bytes, seed = FNV64_OFFSET) {
  let h = BigInt(seed) & MASK64;
  if (!bytes || bytes.length === 0) return h;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i] & 0xff);
    h = (h * FNV64_PRIME) & MASK64;
  }
  return h;
}

/**
 * Exact 32-bit FNV-1a hash over a Uint8Array.
 */
export function fnv1a32(bytes, seed = FNV32_OFFSET) {
  let h = seed >>> 0;
  if (!bytes || bytes.length === 0) return h;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i] & 0xff;
    h = Math.imul(h, FNV32_PRIME) >>> 0;
  }
  return h;
}

/**
 * Standard CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), matches C++ crc16_ccitt_update.
 */
export function crc16Ccitt(bytes, start = 0, end = bytes ? bytes.length : 0, init = 0xffff) {
  let crc = init & 0xffff;
  if (!bytes || end <= start) return crc;
  const limit = Math.min(bytes.length, end);
  for (let i = Math.max(0, start); i < limit; i++) {
    crc ^= (bytes[i] & 0xff) << 8;
    for (let bit = 0; bit < 8; bit++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc & 0xffff;
}

export function fnv1a64Hex(hashBigInt) {
  return (BigInt(hashBigInt) & MASK64).toString(16).padStart(16, '0');
}

function mix32(v) {
  let x = v >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function hash4Gram64(t0, t1, t2, t3) {
  let h = FNV64_OFFSET;
  const vals = [t0, t1, t2, t3];
  for (let i = 0; i < 4; i++) {
    const v = vals[i] & 0xffff;
    h ^= BigInt(v & 0xff);
    h = (h * FNV64_PRIME) & MASK64;
    h ^= BigInt((v >>> 8) & 0xff);
    h = (h * FNV64_PRIME) & MASK64;
  }
  return h;
}

export function computeSimHash64(tokens) {
  if (!tokens || tokens.length === 0) return 0n;
  const acc = new Int32Array(64);
  const count = tokens.length >= 4 ? tokens.length - 3 : 1;
  for (let i = 0; i < count; i++) {
    const t0 = tokens[i] ?? 0;
    const t1 = tokens[i + 1] ?? 0;
    const t2 = tokens[i + 2] ?? 0;
    const t3 = tokens[i + 3] ?? 0;
    const h = hash4Gram64(t0, t1, t2, t3);
    for (let b = 0; b < 64; b++) {
      if ((h >> BigInt(b)) & 1n) acc[b] += 1;
      else acc[b] -= 1;
    }
  }
  let out = 0n;
  for (let b = 0; b < 64; b++) {
    if (acc[b] >= 0) out |= 1n << BigInt(b);
  }
  return out & MASK64;
}

export function computeMinHash4(tokens) {
  const sketch = new Uint32Array(4);
  sketch.fill(0xffffffff);
  if (!tokens || tokens.length === 0) return sketch;
  const count = tokens.length >= 4 ? tokens.length - 3 : 1;
  for (let i = 0; i < count; i++) {
    const t0 = tokens[i] ?? 0;
    const t1 = tokens[i + 1] ?? 0;
    const t2 = tokens[i + 2] ?? 0;
    const t3 = tokens[i + 3] ?? 0;
    const base = mix32(((t0 & 0xffff) | ((t1 & 0xffff) << 16)) ^ Math.imul((t2 & 0xffff) | ((t3 & 0xffff) << 16), 0x9e3779b1));
    for (let k = 0; k < 4; k++) {
      const h = mix32(base ^ MINHASH_SEEDS[k]);
      if (h < sketch[k]) sketch[k] = h;
    }
  }
  return sketch;
}

export function computeConstHash64(constants) {
  if (!constants || constants.length === 0) return 0n;
  const nonTrivial = [];
  for (const c of constants) {
    const v = BigInt(c) & MASK64;
    if (v <= 16n || v === MASK64) continue;
    nonTrivial.push(v);
  }
  if (nonTrivial.length === 0) return 0n;
  nonTrivial.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const unique = [];
  for (const v of nonTrivial) {
    if (unique.length === 0 || unique[unique.length - 1] !== v) {
      unique.push(v);
      if (unique.length >= 16) break;
    }
  }
  const buf = new Uint8Array(unique.length * 8);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < unique.length; i++) {
    dv.setBigUint64(i * 8, unique[i], true);
  }
  return fnv1a64(buf);
}

export function computeStringHash64(strings) {
  if (!strings || strings.length === 0) return 0n;
  const cleaned = [...new Set(strings.filter((s) => typeof s === 'string' && s.length > 0))].sort();
  if (cleaned.length === 0) return 0n;
  const encoder = new TextEncoder();
  let h = FNV64_OFFSET;
  for (const s of cleaned) {
    const bytes = encoder.encode(s);
    h = fnv1a64(bytes, h);
    h ^= 0n;
    h = (h * FNV64_PRIME) & MASK64;
  }
  return h;
}

export function popcount64(v) {
  let x = BigInt(v) & MASK64;
  let count = 0;
  while (x !== 0n) {
    x &= x - 1n;
    count++;
  }
  return count;
}

export function scoreHexSigPair(queryFp, entryFp) {
  const q = queryFp || {};
  const e = entryFp || {};
  let sL1 = 0;
  const qSim = BigInt(q.l1Simhash64 ?? 0n) & MASK64;
  const eSim = BigInt(e.l1Simhash64 ?? 0n) & MASK64;
  const hasMinhash = Boolean(q.l1Minhash && e.l1Minhash && q.l1Minhash.length >= 4 && e.l1Minhash.length >= 4);
  const simBits = ((qSim !== 0n && eSim !== 0n) || hasMinhash) ? (64 - popcount64((qSim ^ eSim) & MASK64)) : 0;
  if (simBits >= 44) {
    const simPart = Math.floor((Math.max(0, simBits - 40) * 220) / 24);
    let mhHits = 0;
    const qMh = q.l1Minhash;
    const eMh = e.l1Minhash;
    if (qMh && eMh && qMh.length >= 4 && eMh.length >= 4) {
      for (let k = 0; k < 4; k++) {
        if ((qMh[k] >>> 0) === (eMh[k] >>> 0) && (qMh[k] >>> 0) !== 0xffffffff) mhHits++;
      }
    }
    const qProf = q.l1OpProfile32 >>> 0;
    const eProf = e.l1OpProfile32 >>> 0;
    let profDist = 0;
    for (let shift = 0; shift < 32; shift += 8) {
      profDist += Math.abs(((qProf >>> shift) & 0xff) - ((eProf >>> shift) & 0xff));
    }
    const profPart = Math.floor((Math.max(0, 128 - profDist) * 30) / 128);
    sL1 = Math.min(350, simPart + 25 * mhHits + profPart);
  }

  const hasL2 = (fp) => (
    fp.l2BbCount != null
    || fp.l2EdgeCount != null
    || fp.l2LoopCount != null
    || (fp.l2WlHash64 != null && (BigInt(fp.l2WlHash64) & MASK64) !== 0n)
  );
  let sL2 = 0;
  if (hasL2(q) && hasL2(e)) {
    const qBb = q.l2BbCount ?? 1;
    const eBb = e.l2BbCount ?? 1;
    const wlEq = (BigInt(q.l2WlHash64 ?? 0n) !== 0n)
      && (BigInt(q.l2WlHash64 ?? 0n) === BigInt(e.l2WlHash64 ?? 0n));
    const bbDiff = Math.abs(qBb - eBb);
    const edgeDiff = Math.abs((q.l2EdgeCount ?? 0) - (e.l2EdgeCount ?? 0));
    const loopDiff = Math.abs((q.l2LoopCount ?? 0) - (e.l2LoopCount ?? 0));
    const structScore = Math.max(0, 120 - bbDiff * 12 - edgeDiff * 6 - loopDiff * 20);
    const sL2Cap = qBb === 1 ? 90 : 300;
    sL2 = Math.min(sL2Cap, (wlEq && qBb >= 3 ? 180 : 0) + structScore);
  }

  const qCrypto = (q.l3CryptoMask ?? 0) & 0xffff;
  const eCrypto = (e.l3CryptoMask ?? 0) & 0xffff;
  const cryptoHit = (qCrypto & eCrypto) !== 0 ? 1 : 0;
  const reqCryptoMiss = eCrypto !== 0 && (qCrypto & eCrypto) === 0 ? 1 : 0;
  const strEq = (BigInt(q.l3StrHash64 ?? 0n) !== 0n)
    && (BigInt(q.l3StrHash64 ?? 0n) === BigInt(e.l3StrHash64 ?? 0n)) ? 1 : 0;
  const constEq = (BigInt(q.l3ConstHash64 ?? 0n) !== 0n)
    && (BigInt(q.l3ConstHash64 ?? 0n) === BigInt(e.l3ConstHash64 ?? 0n)) ? 1 : 0;
  const hintHit = (((q.l3LibHintMask ?? 0) & (e.l3LibHintMask ?? 0)) !== 0) ? 1 : 0;
  const rawL3 = 200 * cryptoHit - 150 * reqCryptoMiss + 180 * strEq + 150 * constEq + 60 * hintHit;
  const sL3 = Math.max(0, Math.min(350, rawL3));

  const layerMask = (sL1 >= 180 ? 1 : 0) | (sL2 >= 90 ? 2 : 0) | (sL3 >= 120 ? 4 : 0);
  const total = Math.max(0, Math.min(1000, sL1 + sL2 + sL3));

  return { total, sL1, sL2, sL3, simBits, layerMask };
}

export function encodeFingerprint64(fp) {
  const buf = new Uint8Array(HEXSIG_FP_BYTE_LEN);
  const dv = new DataView(buf.buffer);
  dv.setBigUint64(0x00, BigInt(fp.l1Simhash64 ?? 0n) & MASK64, true);
  dv.setBigUint64(0x08, BigInt(fp.l2WlHash64 ?? 0n) & MASK64, true);
  dv.setBigUint64(0x10, BigInt(fp.l3ConstHash64 ?? 0n) & MASK64, true);
  dv.setBigUint64(0x18, BigInt(fp.l3StrHash64 ?? 0n) & MASK64, true);
  const mh = fp.l1Minhash || [0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff];
  dv.setUint32(0x20, (mh[0] ?? 0xffffffff) >>> 0, true);
  dv.setUint32(0x24, (mh[1] ?? 0xffffffff) >>> 0, true);
  dv.setUint32(0x28, (mh[2] ?? 0xffffffff) >>> 0, true);
  dv.setUint32(0x2c, (mh[3] ?? 0xffffffff) >>> 0, true);
  dv.setUint32(0x30, (fp.l1OpProfile32 ?? 0) >>> 0, true);
  dv.setUint16(0x34, Math.min(0xffff, fp.l2BbCount ?? 1), true);
  dv.setUint16(0x36, Math.min(0xffff, fp.l2EdgeCount ?? 0), true);
  dv.setUint8(0x38, Math.min(0xff, fp.l2MaxLoopDepth ?? 0));
  dv.setUint8(0x39, Math.min(0xff, fp.l2LoopCount ?? 0));
  dv.setUint16(0x3a, (fp.l2CallOutDeg ?? 0) & 0xffff, true);
  dv.setUint16(0x3c, (fp.l3CryptoMask ?? 0) & 0xffff, true);
  dv.setUint16(0x3e, (fp.l3LibHintMask ?? 0) & 0xffff, true);
  return buf;
}

export function decodeFingerprint64(buf, offset = 0) {
  if (!buf || buf.length - offset < HEXSIG_FP_BYTE_LEN) {
    throw new RangeError('HexSigFingerprint buffer must be at least 64 bytes');
  }
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, HEXSIG_FP_BYTE_LEN);
  return {
    l1Simhash64: dv.getBigUint64(0x00, true),
    l2WlHash64: dv.getBigUint64(0x08, true),
    l3ConstHash64: dv.getBigUint64(0x10, true),
    l3StrHash64: dv.getBigUint64(0x18, true),
    l1Minhash: new Uint32Array([
      dv.getUint32(0x20, true),
      dv.getUint32(0x24, true),
      dv.getUint32(0x28, true),
      dv.getUint32(0x2c, true),
    ]),
    l1OpProfile32: dv.getUint32(0x30, true),
    l2BbCount: dv.getUint16(0x34, true),
    l2EdgeCount: dv.getUint16(0x36, true),
    l2MaxLoopDepth: dv.getUint8(0x38),
    l2LoopCount: dv.getUint8(0x39),
    l2CallOutDeg: dv.getUint16(0x3a, true),
    l3CryptoMask: dv.getUint16(0x3c, true),
    l3LibHintMask: dv.getUint16(0x3e, true),
  };
}

/**
 * Compute normalized tail CRC16 matching C++ `compute_normalized_tail_crc16`.
 */
export function computeNormalizedTailCrc16(codeBytes, normalizer, tailOffset, tailLen, normalizerVersion = normalizer.normalizerVersion ?? 1) {
  if (!codeBytes || !Number.isSafeInteger(tailOffset) || !Number.isSafeInteger(tailLen) || tailLen <= 0 || tailOffset < 0 || tailOffset > codeBytes.length || tailLen > codeBytes.length - tailOffset) {
    return 0;
  }
  let crc = 0xffff;
  let consumed = 0;
  let adrpRegMask = 0;
  while (consumed < tailLen) {
    const chunk = Math.min(32, tailLen - consumed);
    const slice = codeBytes.subarray(tailOffset + consumed, tailOffset + consumed + chunk);
    const norm = normalizer.normalizePrologue(slice, { maxBytes: chunk, normalizerVersion, tailOnly: true, adrpRegMask: normalizerVersion === 2 ? adrpRegMask : 0 });
    adrpRegMask = norm.adrpRegMask ?? 0;
    let nlen = norm.length ?? 0;
    const buf = new Uint8Array(chunk);
    buf.set(norm.pattern.subarray(0, nlen), 0);
    if (nlen < chunk) {
      for (let i = nlen; i < chunk; i++) buf[i] = slice[i];
      nlen = chunk;
    }
    crc = crc16Ccitt(buf, 0, nlen, crc);
    consumed += chunk;
  }
  return crc;
}

/**
 * Arch-agnostic signature extractor taking an injected normalizer DI adapter.
 */
export function extractHexSig(codeBytes, normalizer, opts = {}) {
  if (!normalizer || typeof normalizer.normalizePrologue !== 'function') {
    throw new TypeError('extractHexSig requires an injected architecture normalizer DI adapter');
  }
  const bytes = codeBytes instanceof Uint8Array ? codeBytes : new Uint8Array(codeBytes || 0);
  const normalizerVersion = opts.normalizerVersion ?? normalizer.normalizerVersion ?? 1;
  const norm = normalizer.normalizePrologue(bytes, { ...opts, normalizerVersion });

  const pattern = new Uint8Array(HEXSIG_PATTERN_LEN);
  const mask = new Uint8Array(HEXSIG_PATTERN_LEN);
  const len = Math.min(HEXSIG_PATTERN_LEN, norm.length ?? (norm.pattern ? norm.pattern.length : 0));

  let hasWildcards = false;
  for (let i = 0; i < len; i++) {
    const m = (norm.mask ? norm.mask[i] : 0xff) & 0xff;
    const p = (norm.pattern ? norm.pattern[i] : 0) & m;
    pattern[i] = p;
    mask[i] = m;
    if (m !== 0xff) hasWildcards = true;
  }

  // Exact C++ parity: fnv1a_64(out_norm32, nlen)
  const patternHash64 = fnv1a64(pattern.subarray(0, len));

  // Optional tail CRC16 window (matching C++ compute_normalized_tail_crc16)
  const tailOffset = opts.tailOffset ?? (bytes.length > len ? len : 0);
  const tailLen = opts.tailLen ?? (bytes.length > len ? Math.min(32, bytes.length - len) : 0);
  const tailCrc16 = tailLen > 0
    ? computeNormalizedTailCrc16(bytes, normalizer, tailOffset, tailLen, normalizerVersion)
    : crc16Ccitt(pattern, len > 16 ? 16 : 0, len);

  const legacyNorm = normalizerVersion === 2 && normalizer.archId === HEXSIG_ARCH_ARM64
    ? normalizer.normalizePrologue(bytes, { ...opts, normalizerVersion: 1, tailOnly: true }) : null;
  const legacyV1 = legacyNorm ? {
    pattern: legacyNorm.pattern,
    length: legacyNorm.length,
    patternHash64: fnv1a64(legacyNorm.pattern.subarray(0, legacyNorm.length)),
    crc16: tailLen > 0 ? computeNormalizedTailCrc16(bytes, normalizer, tailOffset, tailLen, 1)
      : crc16Ccitt(legacyNorm.pattern, len > 16 ? 16 : 0, len),
    tailOffset, tailLen,
  } : undefined;
  const tokens = norm.tokens || Array.from(pattern.subarray(0, len), (b, i) => ((b << 8) | (mask[i] & 0xff)) & 0xffff);
  const l1Simhash64 = computeSimHash64(tokens);
  const l1Minhash = computeMinHash4(tokens);
  const l1OpProfile32 = (norm.opProfile32 ?? 0) >>> 0;

  const cfg = opts.cfgSummary || {};
  const l2BbCount = cfg.bbCount ?? 1;
  const l2EdgeCount = cfg.edgeCount ?? 0;
  const l2MaxLoopDepth = cfg.maxLoopDepth ?? 0;
  const l2LoopCount = cfg.loopCount ?? 0;
  const l2WlHash64 = BigInt(cfg.wlHash64 ?? 0n) & MASK64;
  const directCalls = Math.min(0xfff, cfg.directCalls ?? 0);
  const indirectCalls = Math.min(0xf, cfg.indirectCalls ?? 0);
  const l2CallOutDeg = (directCalls & 0xfff) | ((indirectCalls & 0xf) << 12);

  const l3ConstHash64 = opts.l3ConstHash64 !== undefined
    ? (BigInt(opts.l3ConstHash64) & MASK64)
    : computeConstHash64(opts.constants || norm.constants || []);
  const l3StrHash64 = opts.l3StrHash64 !== undefined
    ? (BigInt(opts.l3StrHash64) & MASK64)
    : computeStringHash64(opts.strings || []);
  const l3CryptoMask = (opts.l3CryptoMask ?? 0) & 0xffff;
  const l3LibHintMask = (opts.l3LibHintMask ?? 0) & 0xffff;

  const fingerprint = {
    l1Simhash64,
    l2WlHash64,
    l3ConstHash64,
    l3StrHash64,
    l1Minhash,
    l1OpProfile32,
    l2BbCount,
    l2EdgeCount,
    l2MaxLoopDepth,
    l2LoopCount,
    l2CallOutDeg,
    l3CryptoMask,
    l3LibHintMask,
  };

  return {
    normalizerVersion,
    legacyV1,
    archId: normalizer.archId ?? HEXSIG_ARCH_ARM64,
    pattern,
    mask,
    length: len,
    hasWildcards,
    patternHash64,
    patternHashHex: fnv1a64Hex(patternHash64),
    crc16: tailCrc16,
    tailOffset,
    tailLen,
    codeBytes: bytes,
    tokens,
    fingerprint,
    fingerprintBytes: encodeFingerprint64(fingerprint),
  };
}


// Shared byte normalization used by scanner and per-candidate signature matching.
export function normalizePrologueBytesForArch(bytes, archId, maxBytes = 32, normalizerVersion = 2) {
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

export function normalizePrologueBytesForHash(bytes, archId, normalizerVersion = 2, maxBytes = 32) {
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
    const normLen = Math.min(maxBytes, bytes.length);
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

export function computeSignatureWindowCRC(bytes, archId, version, offset, length) {
  if (!(bytes instanceof Uint8Array) || !Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0 || length > 0xffff || offset > bytes.length || length > bytes.length - offset || (version !== 1 && version !== 2)) return null;
  if (archId !== HEXSIG_ARCH_ARM64 && archId !== HEXSIG_ARCH_X86_64) return null;
  const chunkSize = version === 1 ? 32 : length;
  let crc = 0xffff;
  for (let consumed = 0; consumed < length; consumed += chunkSize) {
    const part = bytes.subarray(offset + consumed, offset + Math.min(length, consumed + chunkSize));
    const norm = archId === HEXSIG_ARCH_ARM64
      ? normalizePrologueBytesForArch(part, archId, part.length, version)
      : normalizePrologueBytesForHash(part, archId, version, part.length);
    crc = crc16Ccitt(norm, 0, norm.length, crc);
  }
  return crc;
}
