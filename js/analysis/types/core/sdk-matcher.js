/**
 * Deterministic SDK/Pack Auto-Matcher & Integer Scorer (0..1000).
 * Spec: hex_ida_beyond_ida_design.md §18.2
 * S = clamp(0, 1000, S_platform[0..250] + S_version[0..350] + S_dylib[0..300] + S_hint[0..100])
 * Thresholds: OS/runtime >= 550, OSS/engine >= 420.
 * Conflict resolution + requires DAG expansion -> Pack A / Pack B / JS LRU slot plan.
 * INV-005: ZERO imports from js/targets/architecture/.
 */

import { compareVersionStr } from './sdk-fingerprint.js';

export const MATCH_THRESHOLD = Object.freeze({
  OS_RUNTIME: 550,
  OSS_ENGINE: 420,
});

const SOURCE_PRIORITY = Object.freeze({
  'local-compiled': 3,
  official: 2,
  community: 1,
});

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function parseMajorVersion(verStr) {
  const m = /^(\d+)/.exec(String(verStr || '').trim());
  return m ? parseInt(m[1], 10) : null;
}

function parseMinorVersion(verStr) {
  const m = /^\d+\.(\d+)/.exec(String(verStr || '').trim());
  return m ? parseInt(m[1], 10) : 0;
}

function normalizeArch(arch) {
  const s = String(arch || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'aarch64' || s === 'arm64e' || s === 'arm64') return 'arm64';
  if (s === 'x86_64' || s === 'amd64' || s === 'x64') return 'x64';
  if (s === 'i386' || s === 'i686' || s === 'x86') return 'x86';
  return s;
}

function dylibMatchesPattern(dylibLower, patLower) {
  if (!patLower) return false;
  if (dylibLower === patLower) return true;
  const segs = dylibLower.split(/[\\/]/);
  const base = segs[segs.length - 1] || dylibLower;
  if (base === patLower) return true;
  if (dylibLower.includes(`/${patLower}.framework`) || dylibLower.includes(`\\${patLower}.framework`)) {
    return true;
  }
  if (base.startsWith(patLower)) {
    const next = base[patLower.length];
    if (next === '.' || next === '-' || next === '_') return true;
  }
  if (patLower.includes('/') && dylibLower.includes(patLower)) return true;
  return false;
}

/**
 * Scores a single TIL-Hub pack entry against a BinarySdkFingerprint (0..1000).
 */
export function scorePackAgainstFingerprint(pack, fp) {
  const rules = pack.matchRules || {};
  const packCategory = String(pack.category || 'os').toLowerCase();
  const isOssOrEngine = packCategory === 'oss' || packCategory === 'engine';

  // 1. Platform score [0..250]
  let sPlatform = 0;
  const platforms = Array.isArray(rules.platforms)
    ? rules.platforms
    : (Array.isArray(pack.platforms) ? pack.platforms : []);
  if (platforms.length === 0 || platforms.includes('any')) {
    sPlatform = isOssOrEngine ? 200 : 120;
  } else if (platforms.includes(fp.platform)) {
    sPlatform = 250;
  } else if (
    (fp.platform === 'ios-simulator' && platforms.includes('ios')) ||
    (fp.platform === 'tvos-simulator' && platforms.includes('tvos')) ||
    (fp.platform === 'watchos-simulator' && platforms.includes('watchos')) ||
    (fp.platform === 'visionos-simulator' && platforms.includes('visionos')) ||
    (fp.platform === 'mac-catalyst' && platforms.includes('macos'))
  ) {
    sPlatform = 220;
  } else {
    // Hard platform mismatch when pack explicitly constrains platforms
    return {
      score: 0,
      breakdown: { platform: 0, version: 0, dylib: 0, hint: 0 },
      qualified: false,
    };
  }

  // Optional arch check when pack explicitly constrains archs
  const packArchs = [
    ...(Array.isArray(rules.archs) ? rules.archs : []),
    ...(Array.isArray(pack.archs) ? pack.archs : []),
  ].map(normalizeArch).filter(Boolean);
  const fpArch = normalizeArch(fp.arch);
  if (packArchs.length > 0 && !packArchs.includes('any') && fpArch && !packArchs.includes(fpArch)) {
    return {
      score: 0,
      breakdown: { platform: 0, version: 0, dylib: 0, hint: 0 },
      qualified: false,
    };
  }

  // Optional libc check for runtime packs
  if (rules.libc && fp.libc && rules.libc.toLowerCase() !== fp.libc.toLowerCase()) {
    return {
      score: 0,
      breakdown: { platform: 0, version: 0, dylib: 0, hint: 0 },
      qualified: false,
    };
  }

  // 2. Version score [0..350]
  let sVersion = 0;
  const packVer = pack.sdkVersion || rules.sdkVersion || '';
  if (!packVer || isOssOrEngine) {
    sVersion = isOssOrEngine ? 150 : 175;
  } else if (fp.sdkVersion) {
    const cmp = compareVersionStr(packVer, fp.sdkVersion);
    if (cmp === 0) {
      sVersion = 350;
    } else {
      const pMaj = parseMajorVersion(packVer);
      const fMaj = parseMajorVersion(fp.sdkVersion);
      if (pMaj !== null && fMaj !== null) {
        const diff = Math.abs(pMaj - fMaj);
        if (diff === 0) {
          const mDiff = Math.abs(parseMinorVersion(packVer) - parseMinorVersion(fp.sdkVersion));
          sVersion = Math.max(260, 340 - mDiff * 15);
        } else if (packVer && cmp < 0) {
          // Slightly older SDK pack is better than a future SDK
          sVersion = Math.max(80, 300 - diff * 50);
        } else {
          sVersion = Math.max(40, 260 - diff * 65);
        }
      }
    }
  } else {
    sVersion = 150;
  }

  // 3. Dylib / DT_NEEDED match score [0..300]
  let sDylib = 0;
  const requiredDylibs = Array.isArray(rules.dylibs) ? rules.dylibs : [];
  if (requiredDylibs.length > 0 && fp.dylibs && fp.dylibs.length > 0) {
    const lowerDylibs = fp.dylibs.map((d) => d.toLowerCase());
    let hits = 0;
    for (const pat of requiredDylibs) {
      const lp = String(pat).toLowerCase().trim();
      if (lowerDylibs.some((d) => dylibMatchesPattern(d, lp))) hits++;
    }
    sDylib = Math.round((hits / requiredDylibs.length) * 300);
  } else if (requiredDylibs.length === 0) {
    sDylib = isOssOrEngine ? 0 : 120;
  }

  // 4. Hint match score [0..100]
  let sHint = 0;
  const requiredHints = Array.isArray(rules.hints) ? rules.hints : [];
  if (requiredHints.length > 0 && fp.hints && fp.hints.length > 0) {
    const fpHintSet = new Set(fp.hints.map((h) => h.toLowerCase()));
    let hits = 0;
    for (const h of requiredHints) {
      if (fpHintSet.has(String(h).toLowerCase())) hits++;
    }
    sHint = Math.round((hits / requiredHints.length) * 100);
    // Strong hint boost for OSS/engine packs that have no dylibs (e.g. statically linked IL2CPP/Unreal/OpenSSL)
    if (isOssOrEngine && hits > 0 && requiredDylibs.length === 0) {
      sDylib = Math.round((hits / requiredHints.length) * 150);
    }
  }

  const total = clamp(sPlatform + sVersion + sDylib + sHint, 0, 1000);
  const threshold = isOssOrEngine ? MATCH_THRESHOLD.OSS_ENGINE : MATCH_THRESHOLD.OS_RUNTIME;
  return {
    score: total,
    breakdown: { platform: sPlatform, version: sVersion, dylib: sDylib, hint: sHint },
    qualified: total >= threshold,
  };
}

function sdkVersionBucket(packSdkVersion, fpSdkVersion) {
  if (!packSdkVersion) return 2;
  return compareVersionStr(packSdkVersion, fpSdkVersion) <= 0 ? 0 : 1;
}

function compareCandidates(a, b, fpSdkVersion) {
  if (a.score !== b.score) return b.score - a.score;
  const srcA = SOURCE_PRIORITY[a.pack.source || 'official'] || 0;
  const srcB = SOURCE_PRIORITY[b.pack.source || 'official'] || 0;
  if (srcA !== srcB) return srcB - srcA;
  // Strictly transitive SDK version ordering:
  // Bucket 0: sdkVersion <= fpSdkVersion (prefer highest / closest below)
  // Bucket 1: sdkVersion >  fpSdkVersion (prefer lowest  / closest future)
  // Bucket 2: no sdkVersion
  if (fpSdkVersion) {
    const verA = a.pack.sdkVersion || a.pack.matchRules?.sdkVersion || '';
    const verB = b.pack.sdkVersion || b.pack.matchRules?.sdkVersion || '';
    const bA = sdkVersionBucket(verA, fpSdkVersion);
    const bB = sdkVersionBucket(verB, fpSdkVersion);
    if (bA !== bB) return bA - bB;
    if (bA === 0) {
      const vCmp = compareVersionStr(verB, verA); // descending
      if (vCmp !== 0) return vCmp;
    } else if (bA === 1) {
      const vCmp = compareVersionStr(verA, verB); // ascending (closer future SDK first)
      if (vCmp !== 0) return vCmp;
    }
  }
  const semCmp = compareVersionStr(b.pack.version || '0', a.pack.version || '0');
  if (semCmp !== 0) return semCmp;
  const sa = String(a.pack.id); const sb = String(b.pack.id); return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * Matches a BinarySdkFingerprint against a catalog of TIL-Hub packs.
 * Returns ranked matches, selected packs (conflict-free + requires expanded, max 8),
 * and a slot assignment plan (`packA`, `packB`, `jsLru`).
 */
export function matchSdkPacks(fingerprint, catalogPacks = [], { maxPacks = 8 } = {}) {
  const packById = new Map();
  for (const p of catalogPacks) {
    if (p && p.id) packById.set(p.id, p);
  }

  // Score all packs
  const scored = catalogPacks.map((pack) => {
    const res = scorePackAgainstFingerprint(pack, fingerprint);
    return { pack, ...res };
  });

  const qualified = scored
    .filter((s) => s.qualified)
    .sort((a, b) => compareCandidates(a, b, fingerprint.sdkVersion));

  // Conflict resolution & atomic requires DAG expansion
  const scoredById = new Map(scored.map((s) => [s.pack.id, s]));
  const selected = [];
  const selectedIds = new Set();

  function packsConflict(packA, packB) {
    const ca = Array.isArray(packA.conflicts) ? packA.conflicts : [];
    const cb = Array.isArray(packB.conflicts) ? packB.conflicts : [];
    return ca.includes(packB.id) || cb.includes(packA.id);
  }

  function resolveAtomicClosure(rootEntry) {
    const toAdd = [];
    const toAddIds = new Set();
    const visiting = new Set();

    function visit(entry) {
      const id = entry.pack.id;
      if (selectedIds.has(id) || toAddIds.has(id)) return true;
      if (visiting.has(id)) return false; // cycle

      // Check bidirectional conflict against already-selected packs
      for (const chosen of selected) {
        if (packsConflict(entry.pack, chosen.pack)) return false;
      }

      visiting.add(id);
      for (const reqId of (entry.pack.requires || [])) {
        if (typeof reqId !== 'string' || !reqId) {
          visiting.delete(id);
          return false;
        }
        if (selectedIds.has(reqId) || toAddIds.has(reqId)) continue;
        const reqPack = packById.get(reqId);
        if (!reqPack) {
          visiting.delete(id);
          return false;
        }
        const existingScored = scoredById.get(reqId);
        const reqEntry = existingScored
          ? { ...existingScored, addedViaRequires: !existingScored.qualified }
          : {
            pack: reqPack,
            score: entry.score,
            breakdown: { platform: 0, version: 0, dylib: 0, hint: 0 },
            qualified: true,
            addedViaRequires: true,
          };
        if (!visit(reqEntry)) {
          visiting.delete(id);
          return false;
        }
      }
      visiting.delete(id);

      if (!selectedIds.has(id) && !toAddIds.has(id)) {
        toAddIds.add(id);
        toAdd.push(entry);
      }
      return true;
    }

    if (!visit(rootEntry)) return null;
    // Check internal conflicts among all packs in the closure
    for (let i = 0; i < toAdd.length; i++) {
      for (let j = i + 1; j < toAdd.length; j++) {
        if (packsConflict(toAdd[i].pack, toAdd[j].pack)) return null;
      }
    }
    if (selected.length + toAdd.length > maxPacks) return null;
    return toAdd;
  }

  for (const cand of qualified) {
    if (selected.length >= maxPacks) break;
    if (selectedIds.has(cand.pack.id)) continue;
    const closure = resolveAtomicClosure(cand);
    if (!closure) continue;
    for (const item of closure) {
      if (!selectedIds.has(item.pack.id)) {
        selectedIds.add(item.pack.id);
        selected.push(item);
      }
    }
  }

  // Re-sort final selected list by score descending for hot slot assignment
  const ordered = [...selected].sort((a, b) => compareCandidates(a, b, fingerprint.sdkVersion));

  return {
    fingerprintHash: fingerprint.fingerprintHash,
    allScored: scored,
    selected: ordered,
    slots: {
      packA: ordered[0]?.pack || null,
      packB: ordered[1]?.pack || null,
      jsLru: ordered.slice(2).map((s) => s.pack),
    },
  };
}
