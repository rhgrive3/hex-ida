// Fast 2-stage hash + masked-byte + CRC16 lookup & multi-layer HEX-SIG index (§11.1).
// Includes optional WASM bridge (`hex_hexsig_mount` / `hex_hexsig_match_fn`) & telemetry hooks.
// INV-005: ZERO direct imports from js/targets/architecture/ or js/targets/abi/.

import {
  HEXSIG_PATTERN_LEN,
  HEXSIG_ARCH_ARM64,
  HEXSIG_ENTRY_FLAGS,
  assertNormalizationMode,
  fnv1a64,
  scoreHexSigPair,
  computeSignatureWindowCRC,
  normalizePrologueBytesForHash,
} from './hex-sig-extractor.js';
import {
  encodeHsig1Pack,
  decodeMatchResult32,
  HSIG1_MATCH_RESULT_SIZE,
} from './hex-sig-pack.js';
import { getHexEngineExports } from '../../core/hex-engine-wasm.js';
import { recordWasmCall, recordFallback } from '../../core/wasm-telemetry.js';

export const HEXSIG_VERDICT = Object.freeze({
  REJECT: 0,
  VENDOR_FOLD_ONLY: 1,
  AUTO_NAME: 2,
  NEED_CG_TIEBREAK: 3,
});

export const HEXSIG_THRESHOLDS = Object.freeze({
  AUTO_NAME_SCORE: 820,
  AUTO_NAME_MARGIN: 80,
  VENDOR_FOLD_SCORE: 640,
  SMALL_FUNC_L1_SCORE: 290,
  SMALL_FUNC_MIN_ANCHOR_NEIGHBORS: 2,
});

function countLayers(layerMask) {
  return ((layerMask & 1) ? 1 : 0) + ((layerMask & 2) ? 1 : 0) + ((layerMask & 4) ? 1 : 0);
}

function maskedPatternMatches(queryPattern, entryPattern, entryMask, length, queryLen) {
  if (!queryPattern || !entryPattern || !entryMask || length <= 0) return false;
  const reqLen = Math.min(HEXSIG_PATTERN_LEN, length);
  const availQueryLen = typeof queryLen === 'number' ? Math.min(queryLen, queryPattern.length) : queryPattern.length;
  if (reqLen <= 0 || availQueryLen < reqLen || entryPattern.length < reqLen || entryMask.length < reqLen) {
    return false;
  }
  let activeBytes = 0;
  for (let i = 0; i < reqLen; i++) {
    const m = entryMask[i] & 0xff;
    if (m === 0) continue;
    activeBytes++;
    if ((queryPattern[i] & m) !== (entryPattern[i] & m)) return false;
  }
  return activeBytes > 0;
}

export class HexSigIndex {
  constructor(entries = [], libs = []) {
    this.libs = libs.map((l) => ({ ...l }));
    this.entries = [];
    this.byPatternHash = new Map();
    this.byAnchorHash = new Map();
    this.byWlHash = new Map();
    this.byMinHash = new Map();
    this.byArch = new Map();
    this.prologueLensByArch = new Map();
    this.unindexedPatternByArch = new Map();
    this.hasCrossToolchainByArch = new Map();
    this.hasLegacyByArch = new Map();
    this.versionsByArch = new Map();
    this._wasmPackCache = null;

    for (const entry of entries) {
      this.addEntry(entry);
    }
  }

  addEntry(entry) {
    const idx = this.entries.length;
    this.entries.push(entry);
    this._wasmPackCache = null;

    const archId = entry.arch ?? entry.archId ?? HEXSIG_ARCH_ARM64;
    if (!this.byArch.has(archId)) this.byArch.set(archId, []);
    this.byArch.get(archId).push(idx);
    if (((entry.flags ?? 0) & HEXSIG_ENTRY_FLAGS.CROSS_TOOLCHAIN) !== 0 || entry.normalizationMode === 'cross-toolchain') {
      this.hasCrossToolchainByArch.set(archId, true);
    } else {
      this.hasLegacyByArch.set(archId, true);
    }
    const entryVersion = entry.normalizerVersion ?? 1;
    let archVersions = this.versionsByArch.get(archId);
    if (!archVersions) {
      archVersions = new Set();
      this.versionsByArch.set(archId, archVersions);
    }
    archVersions.add(entryVersion);

    let indexedByHash = false;
    if (typeof entry.patternHash64 === 'bigint' && entry.patternHash64 !== 0n) {
      const key = `${archId}:${entry.patternHash64}`;
      if (!this.byPatternHash.has(key)) this.byPatternHash.set(key, []);
      this.byPatternHash.get(key).push(idx);
      indexedByHash = true;
    }

    if (entry.pattern && entry.mask) {
      const plen = Math.min(
        HEXSIG_PATTERN_LEN,
        entry.prologueLen ?? entry.length ?? entry.pattern.length,
        entry.pattern.length,
        entry.mask.length,
      );
      if (plen > 0) {
        let hasWildcard = ((entry.flags ?? 0) & (HEXSIG_ENTRY_FLAGS.HAS_WILDCARDS | HEXSIG_ENTRY_FLAGS.VERSION_MASKED)) !== 0;
        if (!hasWildcard) {
          for (let b = 0; b < plen; b++) {
            if ((entry.mask[b] & 0xff) !== 0xff) {
              hasWildcard = true;
              break;
            }
          }
        }
        if (hasWildcard) {
          if (!this.unindexedPatternByArch.has(archId)) this.unindexedPatternByArch.set(archId, []);
          this.unindexedPatternByArch.get(archId).push(idx);
        } else {
          if (!this.prologueLensByArch.has(archId)) this.prologueLensByArch.set(archId, new Set());
          this.prologueLensByArch.get(archId).add(plen);
          const derivedHash = fnv1a64(entry.pattern.subarray(0, plen));
          if (!indexedByHash || derivedHash !== entry.patternHash64) {
            const key = `${archId}:${derivedHash}`;
            if (!this.byPatternHash.has(key)) this.byPatternHash.set(key, []);
            this.byPatternHash.get(key).push(idx);
          }
        }
      }
    }

    const fp = entry.fingerprint || {};
    const anchors = [fp.l3StrHash64, fp.l3ConstHash64].filter((h) => h && h !== 0n);
    for (const a of anchors) {
      const key = `${archId}:${a}`;
      if (!this.byAnchorHash.has(key)) this.byAnchorHash.set(key, []);
      this.byAnchorHash.get(key).push(idx);
    }

    if (fp.l2WlHash64 && fp.l2WlHash64 !== 0n) {
      const key = `${archId}:${fp.l2WlHash64}`;
      if (!this.byWlHash.has(key)) this.byWlHash.set(key, []);
      this.byWlHash.get(key).push(idx);
    }

    const mh = fp.l1Minhash;
    if (mh && mh.length >= 4) {
      for (let k = 0; k < 4; k++) {
        if ((mh[k] >>> 0) === 0xffffffff) continue;
        const key = `${archId}:${k}:${mh[k] >>> 0}`;
        if (!this.byMinHash.has(key)) this.byMinHash.set(key, []);
        this.byMinHash.get(key).push(idx);
      }
    }
    return idx;
  }

  getLib(libId) {
    if (libId === undefined || libId === null || libId === 0xffff) return null;
    return this.libs[libId] || null;
  }

  /**
   * Optional WASM fast-path matching using `hex_hexsig_mount` + `hex_hexsig_match_fn`.
   * Returns null and records telemetry fallback when `HEX_ENGINE=js` or WASM is unavailable.
   */
  matchWasm(codeBytes, archId, opts = {}) {
    assertNormalizationMode(opts.normalizationMode);
    const ex = opts.wasmExports ?? getHexEngineExports(opts);
    if (!ex || typeof ex.hex_hexsig_mount !== 'function' || typeof ex.hex_hexsig_match_fn !== 'function') {
      recordFallback('HEXSIG_JS_FALLBACK');
      return null;
    }
    if (!codeBytes || codeBytes.length < 4 || this.entries.length === 0) {
      return null;
    }
    try {
      if (!this._wasmPackCache) {
        const groups = new Map();
        for (let i = 0; i < this.entries.length; i++) {
          const e = this.entries[i];
          const ver = e.normalizerVersion ?? 1;
          const mode = (((e.flags ?? 0) & HEXSIG_ENTRY_FLAGS.CROSS_TOOLCHAIN) !== 0 || e.normalizationMode === 'cross-toolchain')
            ? 'cross-toolchain'
            : 'legacy';
          const gk = `${ver}:${mode}`;
          let g = groups.get(gk);
          if (!g) {
            g = { version: ver, mode, entries: [], origIndices: [] };
            groups.set(gk, g);
          }
          g.entries.push(e);
          g.origIndices.push(i);
        }
        const partitions = [];
        for (const g of groups.values()) {
          partitions.push({
            version: g.version,
            mode: g.mode,
            origIndices: g.origIndices,
            pack: encodeHsig1Pack({ entries: g.entries, version: g.version, normalizationMode: g.mode }),
          });
        }
        this._wasmPackCache = partitions;
      }

      let best = null;
      let crossRunnerUp = 0;
      let totalCandidates = 0;
      let lastRes = null;
      for (const part of this._wasmPackCache) {
        const { pack, origIndices, mode } = part;
        // The mounted pack determines its normalization; query preferences
        // cannot reinterpret a stored CRC or prologue signature.
        const cross = mode === 'cross-toolchain';
        if (cross && typeof ex.hex_hexsig_match_fn_ex !== 'function') {
          recordFallback('HEXSIG_JS_FALLBACK');
          return null;
        }
        if (typeof ex.hex_engine_scratch_reset === 'function') ex.hex_engine_scratch_reset();
        const packPtr = ex.hex_engine_scratch_alloc(pack.length, 8);
        if (!packPtr) {
          recordFallback('HEXSIG_SCRATCH_OOM');
          return null;
        }
        new Uint8Array(ex.memory.buffer).set(pack, packPtr);
        const codePtr = ex.hex_engine_scratch_alloc(codeBytes.length, 8);
        if (!codePtr) {
          recordFallback('HEXSIG_SCRATCH_OOM');
          return null;
        }
        new Uint8Array(ex.memory.buffer).set(codeBytes, codePtr);
        const outPtr = ex.hex_engine_scratch_alloc(HSIG1_MATCH_RESULT_SIZE, 8);
        if (!outPtr) {
          recordFallback('HEXSIG_SCRATCH_OOM');
          return null;
        }

        const mStatus = ex.hex_hexsig_mount(packPtr, pack.length);
        if (mStatus !== 0) {
          recordFallback('HEXSIG_MOUNT_FAIL');
          return null;
        }
        const rStatus = cross
          ? ex.hex_hexsig_match_fn_ex(codePtr, codeBytes.length, codeBytes.length, archId >>> 0, 1, 0, outPtr)
          : ex.hex_hexsig_match_fn(codePtr, codeBytes.length, archId >>> 0, outPtr);
        if (rStatus !== 0) {
          recordFallback('HEXSIG_MATCH_FAIL');
          return null;
        }
        recordWasmCall('hexsig');
        const res = decodeMatchResult32(new Uint8Array(ex.memory.buffer, outPtr, HSIG1_MATCH_RESULT_SIZE));
        lastRes = res;
        if (res.status === 0 || res.entryIndex >= origIndices.length) continue;

        const origIdx = origIndices[res.entryIndex];
        const candEntry = this.entries[origIdx];
        const plen = candEntry ? (candEntry.prologueLen ?? candEntry.length ?? 0) : 0;
        const mappedRes = { ...res, entryIndex: origIdx };
        const sameSym = best && best.candEntry?.symbolName != null
          && candEntry?.symbolName === best.candEntry.symbolName;
        if (!best || plen > best.plen || (plen === best.plen && res.confidence > best.res.confidence)) {
          if (!best || plen > best.plen) {
            crossRunnerUp = 0;
            totalCandidates = res.candidateCount || 0;
          } else {
            totalCandidates += (res.candidateCount || 0);
            crossRunnerUp = Math.max(
              crossRunnerUp,
              sameSym ? best.res.runnerUpConf : best.res.confidence,
            );
          }
          best = { plen, origIdx, candEntry, res: mappedRes };
        } else if (plen === best.plen) {
          totalCandidates += (res.candidateCount || 0);
          crossRunnerUp = Math.max(
            crossRunnerUp,
            sameSym ? res.runnerUpConf : res.confidence,
          );
        }
      }

      if (best) {
        best.res.runnerUpConf = Math.max(best.res.runnerUpConf, crossRunnerUp);
        best.res.candidateCount = Math.max(best.res.candidateCount, totalCandidates);
        const mergedMargin = Math.max(0, best.res.confidence - best.res.runnerUpConf);
        if (
          crossRunnerUp > 0
          && (best.res.status === 1 || best.res.status === 2)
          && mergedMargin < HEXSIG_THRESHOLDS.AUTO_NAME_MARGIN
        ) {
          best.res.status = 3;
        }
      }

      const res = best ? best.res : (lastRes || {
        queryHash64: 0n, entryIndex: 0xffffffff, nameOff: 0xffffffff, nameLen: 0,
        libId: 0xffff, confidence: 0, runnerUpConf: 0, matchedBits: 0,
        tailCrc16Actual: 0, status: 0, tailCrcMatched: 0, candidateCount: 0,
      });
      const hasCandidate = best !== null && res.status !== 0 && res.entryIndex < this.entries.length;
      const candEntry = hasCandidate ? this.entries[res.entryIndex] : null;
      const wasmMargin = Math.max(0, res.confidence - res.runnerUpConf);
      let verdict = HEXSIG_VERDICT.REJECT;
      if (hasCandidate) {
        switch (res.status) {
          case 1:
            verdict = (
              candEntry
              && !(candEntry.tailLen > 0)
              && res.confidence >= HEXSIG_THRESHOLDS.AUTO_NAME_SCORE
              && wasmMargin >= HEXSIG_THRESHOLDS.AUTO_NAME_MARGIN
            )
              ? HEXSIG_VERDICT.AUTO_NAME
              : HEXSIG_VERDICT.VENDOR_FOLD_ONLY;
            break;
          case 2:
            verdict = HEXSIG_VERDICT.AUTO_NAME;
            break;
          case 3:
            verdict = HEXSIG_VERDICT.NEED_CG_TIEBREAK;
            break;
          default:
            verdict = HEXSIG_VERDICT.REJECT;
            break;
        }
      }
      const validCandidate = hasCandidate && verdict !== HEXSIG_VERDICT.REJECT;
      const matched = verdict === HEXSIG_VERDICT.AUTO_NAME || verdict === HEXSIG_VERDICT.VENDOR_FOLD_ONLY;
      const entry = validCandidate ? this.entries[res.entryIndex] : null;
      return {
        engine: 'wasm',
        matched,
        entryIndex: validCandidate ? res.entryIndex : -1,
        symbolName: entry ? entry.symbolName : null,
        libId: validCandidate ? res.libId : 0xffff,
        lib: validCandidate ? this.getLib(res.libId) : null,
        score1: res.confidence,
        score2: res.runnerUpConf,
        margin: Math.max(0, res.confidence - res.runnerUpConf),
        verdict,
        layerMask: validCandidate ? 1 : 0,
        runnerUpEntry: 0xffffffff,
        exactPatternMatch: validCandidate,
        wasmResult: res,
      };
    } catch (err) {
      recordFallback('HEXSIG_WASM_EXCEPTION', err);
      return null;
    }
  }

  /**
   * 2-stage exact/masked lookup + multi-layer structural scoring.
   * Uses WASM path when `opts.preferWasm && query.codeBytes` and `HEX_ENGINE !== 'js'`,
   * otherwise runs deterministic JS path.
   */
  match(query, opts = {}) {
    if (!query || typeof query !== 'object') {
      return {
        engine: 'js',
        matched: false,
        entryIndex: -1,
        symbolName: null,
        libId: 0xffff,
        lib: null,
        score1: 0,
        score2: 0,
        margin: 0,
        verdict: HEXSIG_VERDICT.REJECT,
        layerMask: 0,
        runnerUpEntry: 0xffffffff,
        exactPatternMatch: false,
      };
    }

    const archId = query.arch ?? query.archId ?? HEXSIG_ARCH_ARM64;

    const queryMode = assertNormalizationMode(query.normalizationMode);
    if (opts.preferWasm && query.codeBytes) {
      const wasmHit = this.matchWasm(query.codeBytes, archId, { ...opts, normalizationMode: queryMode });
      if (wasmHit !== null) return wasmHit;
    }

    const candidateIndices = new Set();
    const windowCrcs = new Map();
    const normQueryCache = new Map();
    const getNormalizedQuery = (ver, mode) => {
      if ((query.normalizerVersion == null || query.normalizerVersion === ver) && queryMode === mode) {
        return query;
      }
      if (ver === 1 && queryMode === mode && query.legacyV1) {
        return query.legacyV1;
      }
      if (!(query.codeBytes instanceof Uint8Array)) return null;
      const key = `${ver}:${mode}`;
      let cached = normQueryCache.get(key);
      if (cached === undefined) {
        const pat = normalizePrologueBytesForHash(query.codeBytes, archId, ver, HEXSIG_PATTERN_LEN, mode);
        cached = {
          pattern: pat,
          length: pat.length,
          patternHash64: fnv1a64(pat),
        };
        normQueryCache.set(key, cached);
      }
      return cached;
    };

    const archVersions = this.versionsByArch.get(archId);
    const hasV1 = archVersions?.has(1) ?? false;
    const hasV2 = archVersions?.has(2) ?? false;
    const hasQueryMode = queryMode === 'cross-toolchain'
      ? Boolean(this.hasCrossToolchainByArch.get(archId))
      : Boolean(this.hasLegacyByArch.get(archId));
    const lookupVariants = [];
    const seenPatterns = new Set();
    const pushVariant = (variant) => {
      if (!variant) return;
      if (variant.pattern && seenPatterns.has(variant.pattern)) return;
      if (variant.pattern) seenPatterns.add(variant.pattern);
      lookupVariants.push(variant);
    };

    if (hasQueryMode && (query.normalizerVersion == null || archVersions?.has(query.normalizerVersion))) {
      pushVariant(query);
    }
    if (hasQueryMode && hasV1 && query.normalizerVersion !== 1) {
      pushVariant(query.legacyV1 ?? getNormalizedQuery(1, queryMode));
    }
    if (hasQueryMode && hasV2 && query.normalizerVersion === 1 && query.codeBytes instanceof Uint8Array) {
      pushVariant(getNormalizedQuery(2, queryMode));
    }
    if (this.hasCrossToolchainByArch.get(archId) && queryMode !== 'cross-toolchain' && query.codeBytes instanceof Uint8Array) {
      if (hasV2) pushVariant(getNormalizedQuery(2, 'cross-toolchain'));
      if (hasV1) pushVariant(getNormalizedQuery(1, 'cross-toolchain'));
    }

    if (this.hasLegacyByArch.get(archId) && queryMode !== 'legacy' && query.codeBytes instanceof Uint8Array) {
      if (hasV2) pushVariant(getNormalizedQuery(2, 'legacy'));
      if (hasV1) pushVariant(getNormalizedQuery(1, 'legacy'));
    }
    for (const variant of lookupVariants) {
      if (typeof variant.patternHash64 === 'bigint' && variant.patternHash64 !== 0n) {
        const exactBucket = this.byPatternHash.get(`${archId}:${variant.patternHash64}`);
        if (exactBucket) {
          for (const i of exactBucket) candidateIndices.add(i);
        }
      }
      if (variant.pattern && variant.pattern.length > 0) {
        const qPatLen = typeof variant.length === 'number'
          ? Math.min(variant.length, variant.pattern.length)
          : variant.pattern.length;
        const plens = this.prologueLensByArch.get(archId);
        if (plens) {
          for (const plen of plens) {
            if (plen <= qPatLen) {
              const h = fnv1a64(variant.pattern.subarray(0, plen));
              const bucket = this.byPatternHash.get(`${archId}:${h}`);
              if (bucket) {
                for (const i of bucket) candidateIndices.add(i);
              }
            }
          }
        }
        const unindexed = this.unindexedPatternByArch.get(archId);
        if (unindexed) {
          for (const i of unindexed) candidateIndices.add(i);
        }
      }
    }

    const qFp = query.fingerprint || {};
    for (const a of [qFp.l3StrHash64, qFp.l3ConstHash64]) {
      if (!a || a === 0n) continue;
      const bucket = this.byAnchorHash.get(`${archId}:${a}`);
      if (bucket) {
        for (const i of bucket) candidateIndices.add(i);
      }
    }
    if (qFp.l2WlHash64 && qFp.l2WlHash64 !== 0n) {
      const bucket = this.byWlHash.get(`${archId}:${qFp.l2WlHash64}`);
      if (bucket) {
        for (const i of bucket) candidateIndices.add(i);
      }
    }
    if (qFp.l1Minhash && qFp.l1Minhash.length >= 4) {
      for (let k = 0; k < 4; k++) {
        const v = qFp.l1Minhash[k] >>> 0;
        if (v === 0xffffffff) continue;
        const bucket = this.byMinHash.get(`${archId}:${k}:${v}`);
        if (bucket) {
          for (const i of bucket) candidateIndices.add(i);
        }
      }
    }

    if (candidateIndices.size === 0 || opts.fullArchScan) {
      const archList = this.byArch.get(archId) || [];
      for (const i of archList) candidateIndices.add(i);
    }

    let bestIdx = -1;
    let bestScore = 0;
    let bestLayerMask = 0;
    let bestSL1 = 0;
    let bestExactPattern = false;
    let secondIdx = -1;
    let secondScore = 0;

    const queryFuncLen = query.funcSize
      ?? (query.codeBytes ? query.codeBytes.length : undefined)
      ?? (typeof query.length === 'number' ? query.length : undefined)
      ?? (query.pattern ? query.pattern.length : undefined);

    let bestPatternLen = 0;
    for (const idx of candidateIndices) {
      const entry = this.entries[idx];
      if (!entry) continue;

      if (entry.minFuncLen > 0 && queryFuncLen !== undefined && queryFuncLen < entry.minFuncLen) {
        continue;
      }

      const entryPrologueLen = entry.prologueLen ?? entry.length ?? HEXSIG_PATTERN_LEN;
      const entryVersion = entry.normalizerVersion ?? 1;
      const entryFlagCross = ((entry.flags ?? 0) & HEXSIG_ENTRY_FLAGS.CROSS_TOOLCHAIN) !== 0;
      const entryMode = (entryFlagCross || entry.normalizationMode === 'cross-toolchain')
        ? 'cross-toolchain'
        : 'legacy';
      const patternQuery = getNormalizedQuery(entryVersion, entryMode);
      const patternMatched = Boolean(
        patternQuery?.pattern
        && entry.pattern
        && entry.mask
        && maskedPatternMatches(patternQuery.pattern, entry.pattern, entry.mask, entryPrologueLen, patternQuery.length)
      );
      const entryTailLen = entry.tailLen ?? 0;
      // Tail length is the authority: legacy packs may carry the flag
      // with an empty window. A nonempty window always requires verification.
      const requiresTailCrc = entryTailLen > 0;
      const entryCrc16 = entry.crc16 ?? entry.tailCrc16;
      let queryCrc = null;
      if (patternMatched && requiresTailCrc) {
        const offset = Number.isInteger(entry.tailOffset) && entry.tailOffset >= 0 ? entry.tailOffset : null;
        if (offset !== null) {
          if (
            Number.isInteger(patternQuery?.crc16)
            && patternQuery.tailOffset === offset
            && patternQuery.tailLen === entryTailLen
          ) {
            queryCrc = patternQuery.crc16;
          } else if (query.codeBytes instanceof Uint8Array) {
            const key = `${archId}:${entryVersion}:${entryMode}:${offset}:${entryTailLen}`;
            if (!windowCrcs.has(key)) windowCrcs.set(key, computeSignatureWindowCRC(query.codeBytes, archId, entryVersion, offset, entryTailLen, entryMode));
            queryCrc = windowCrcs.get(key);
          }
        }
      }
      const crcMatched = patternMatched && (
        !requiresTailCrc
        || (Number.isInteger(queryCrc) && Number.isInteger(entryCrc16)
            && (queryCrc & 0xffff) === (entryCrc16 & 0xffff))
      );
      const verifiedPatternMatched = patternMatched && crcMatched;

      const scored = scoreHexSigPair(qFp, entry.fingerprint || {});
      let score = scored.total;
      let layerMask = scored.layerMask;

      if (patternMatched && crcMatched) {
        score = Math.min(1000, Math.max(score, 650) + 250);
        layerMask |= 1;
      }

      const patLen = verifiedPatternMatched ? Math.min(HEXSIG_PATTERN_LEN, entryPrologueLen) : 0;
      const bestSym = bestIdx >= 0 ? this.entries[bestIdx]?.symbolName : null;
      const sameAsBest = bestSym != null && entry.symbolName === bestSym;

      if (patLen > bestPatternLen || (patLen === bestPatternLen && score > bestScore)) {
        if (patLen > bestPatternLen) {
          secondIdx = -1;
          secondScore = 0;
        } else if (!sameAsBest) {
          secondIdx = bestIdx;
          secondScore = bestScore;
        }
        bestPatternLen = patLen;
        bestIdx = idx;
        bestScore = score;
        bestLayerMask = layerMask;
        bestSL1 = Math.max(scored.sL1, verifiedPatternMatched ? 300 : 0);
        bestExactPattern = patternMatched && crcMatched;
      } else if (patLen === bestPatternLen && !sameAsBest && score > secondScore) {
        secondIdx = idx;
        secondScore = score;
      }
    }

    if (bestIdx < 0 || bestScore < HEXSIG_THRESHOLDS.VENDOR_FOLD_SCORE) {
      const qBb = qFp.l2BbCount ?? 1;
      const isSmallCandidate = bestIdx >= 0
        && qBb <= 2
        && bestSL1 >= HEXSIG_THRESHOLDS.SMALL_FUNC_L1_SCORE;
      if (isSmallCandidate) {
        const entry = this.entries[bestIdx];
        const neighborLibIds = opts.neighborAnchorLibIds || [];
        const sameLibNeighbors = (entry.libId != null && entry.libId !== 0xffff)
          ? neighborLibIds.filter((id) => id === entry.libId).length
          : 0;
        const verdict = sameLibNeighbors >= HEXSIG_THRESHOLDS.SMALL_FUNC_MIN_ANCHOR_NEIGHBORS
          ? HEXSIG_VERDICT.AUTO_NAME
          : HEXSIG_VERDICT.NEED_CG_TIEBREAK;
        return {
          engine: 'js',
          matched: verdict === HEXSIG_VERDICT.AUTO_NAME,
          entryIndex: bestIdx,
          symbolName: entry.symbolName,
          libId: entry.libId,
          lib: this.getLib(entry.libId),
          score1: bestScore,
          score2: secondScore,
          margin: Math.max(0, bestScore - secondScore),
          verdict,
          layerMask: bestLayerMask,
          runnerUpEntry: secondIdx >= 0 ? secondIdx : 0xffffffff,
          exactPatternMatch: bestExactPattern,
        };
      }

      return {
        engine: 'js',
        matched: false,
        entryIndex: -1,
        symbolName: null,
        libId: 0xffff,
        lib: null,
        score1: bestScore,
        score2: secondScore,
        margin: Math.max(0, bestScore - secondScore),
        verdict: HEXSIG_VERDICT.REJECT,
        layerMask: bestLayerMask,
        runnerUpEntry: secondIdx >= 0 ? secondIdx : 0xffffffff,
        exactPatternMatch: false,
      };
    }

    const bestEntry = this.entries[bestIdx];
    const margin = Math.max(0, bestScore - secondScore);
    const layers = countLayers(bestLayerMask);

    let verdict = HEXSIG_VERDICT.VENDOR_FOLD_ONLY;
    if (
      bestScore >= HEXSIG_THRESHOLDS.AUTO_NAME_SCORE
      && margin >= HEXSIG_THRESHOLDS.AUTO_NAME_MARGIN
      && (layers >= 2 || bestExactPattern)
    ) {
      verdict = HEXSIG_VERDICT.AUTO_NAME;
    } else if (bestScore >= HEXSIG_THRESHOLDS.AUTO_NAME_SCORE && margin < HEXSIG_THRESHOLDS.AUTO_NAME_MARGIN) {
      verdict = HEXSIG_VERDICT.NEED_CG_TIEBREAK;
    }

    if (verdict !== HEXSIG_VERDICT.AUTO_NAME && (qFp.l2BbCount ?? 1) <= 2 && bestSL1 >= HEXSIG_THRESHOLDS.SMALL_FUNC_L1_SCORE) {
      const neighborLibIds = opts.neighborAnchorLibIds || [];
      const sameLibNeighbors = (bestEntry.libId != null && bestEntry.libId !== 0xffff)
        ? neighborLibIds.filter((id) => id === bestEntry.libId).length
        : 0;
      if (sameLibNeighbors >= HEXSIG_THRESHOLDS.SMALL_FUNC_MIN_ANCHOR_NEIGHBORS) {
        verdict = HEXSIG_VERDICT.AUTO_NAME;
      }
    }

    return {
      engine: 'js',
      matched: verdict === HEXSIG_VERDICT.AUTO_NAME || verdict === HEXSIG_VERDICT.VENDOR_FOLD_ONLY,
      entryIndex: bestIdx,
      symbolName: bestEntry.symbolName,
      libId: bestEntry.libId,
      lib: this.getLib(bestEntry.libId),
      score1: bestScore,
      score2: secondScore,
      margin,
      verdict,
      layerMask: bestLayerMask,
      runnerUpEntry: secondIdx >= 0 ? secondIdx : 0xffffffff,
      exactPatternMatch: bestExactPattern,
    };
  }

  matchBatch(queries, opts = {}) {
    if (!Array.isArray(queries)) return [];
    const out = new Array(queries.length);
    for (let i = 0; i < queries.length; i++) {
      out[i] = this.match(queries[i], opts);
    }
    return out;
  }
}

export function createHexSigIndex(entries = [], libs = []) {
  return new HexSigIndex(entries, libs);
}
