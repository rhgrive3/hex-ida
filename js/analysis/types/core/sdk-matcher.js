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

function parseMinorVersion(verStr) {
  const m = /^\d+\.(\d+)/.exec(String(verStr || '').trim());
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * Scores a single TIL-Hub pack entry against a BinarySdkFingerprint (0..1000).
 */
export function scorePackAgainstFingerprint(pack, fp) {
  const rules = pack.matchRules || {};
  const packCategory = String(pack.category || 'os').toLowerCase();
  const isOssOrEngine = packCategory === 'oss' || packCategory === 'engine';

  const normArch = (a) => {
    const v = String(a || '').trim().toLowerCase();
    if (v === 'aarch64' || v === 'arm64e' || v === 'arm64') return 'arm64';
    if (v === 'x86_64' || v === 'amd64' || v === 'x64') return 'x86_64';
    if (v === 'i386' || v === 'i686' || v === 'x86') return 'x86';
    return v;
  };

  // 1. Platform score [0..250] (HEX-758: enforce explicit platform mismatch for ALL categories)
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
  } else if (!isOssOrEngine || (fp.platform && fp.platform !== 'unknown')) {
    // Hard platform mismatch when pack explicitly specifies incompatible platforms
    return {
      score: 0,
      breakdown: { platform: 0, version: 0, dylib: 0, hint: 0 },
      qualified: false,
      incompatible: true,
    };
  }

  // Optional arch check (HEX-758)
  // #9993: matchRules.archs=[] must not hide a top-level x64 limit on
  // arm64. Match the loader's two-list union, retaining singular aliases.
  // Regression: sdk-fingerprint-crt-regression.test.mjs, 153 / 154.
  const rawArchs = [
    ...(Array.isArray(rules.archs) ? rules.archs : []),
    ...(Array.isArray(pack.archs) ? pack.archs : []),
  ];
  if (!rawArchs.length && (rules.arch || pack.arch)) rawArchs.push(rules.arch || pack.arch);
  if (rawArchs.length > 0 && fp.arch) {
    const normPackArchs = rawArchs.map(normArch).filter(Boolean);
    if (normPackArchs.length > 0 && !normPackArchs.includes('any') && !normPackArchs.includes(normArch(fp.arch))) {
      return {
        score: 0,
        breakdown: { platform: 0, version: 0, dylib: 0, hint: 0 },
        qualified: false,
        incompatible: true,
      };
    }
  }

  // Optional libc check for runtime packs
  if (
    typeof rules.libc === 'string' && rules.libc &&
    typeof fp.libc === 'string' && fp.libc &&
    rules.libc.toLowerCase() !== fp.libc.toLowerCase()
  ) {
    return {
      score: 0,
      breakdown: { platform: 0, version: 0, dylib: 0, hint: 0 },
      qualified: false,
      incompatible: true,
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
  if (requiredDylibs.length > 0 && Array.isArray(fp.dylibs) && fp.dylibs.length > 0) {
    const lowerDylibs = fp.dylibs.filter((d) => typeof d === 'string').map((d) => d.toLowerCase());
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
  if (requiredHints.length > 0 && Array.isArray(fp.hints) && fp.hints.length > 0) {
    const fpHintSet = new Set(fp.hints.filter((h) => typeof h === 'string').map((h) => h.toLowerCase()));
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

function compareCandidates(a, b, fpSdkVersion) {
  if (a.score !== b.score) return b.score - a.score;
  const srcKeyA = a.pack.source || 'official';
  const srcKeyB = b.pack.source || 'official';
  const srcA = Object.hasOwn(SOURCE_PRIORITY, srcKeyA) ? SOURCE_PRIORITY[srcKeyA] : 0;
  const srcB = Object.hasOwn(SOURCE_PRIORITY, srcKeyB) ? SOURCE_PRIORITY[srcKeyB] : 0;
  if (srcA !== srcB) return srcB - srcA;
  // Strictly transitive SDK version ordering:
  // Bucket 0: sdkVersion <= fpSdkVersion (prefer highest / closest below)
  // Bucket 1: sdkVersion >  fpSdkVersion (prefer lowest  / closest future)
  // Bucket 2: no sdkVersion
  if (fpSdkVersion) {
    const verA = a.pack.sdkVersion || a.pack.matchRules?.sdkVersion || '';
    const verB = b.pack.sdkVersion || b.pack.matchRules?.sdkVersion || '';
    const bA = !verA ? 2 : (compareVersionStr(verA, fpSdkVersion) <= 0 ? 0 : 1);
    const bB = !verB ? 2 : (compareVersionStr(verB, fpSdkVersion) <= 0 ? 0 : 1);
    if (bA !== bB) return bA - bB;
    if (bA === 0) {
      const vCmp = compareVersionStr(verB, verA);
      if (vCmp !== 0) return vCmp;
    } else if (bA === 1) {
      const vCmp = compareVersionStr(verA, verB);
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
  // #9993: validate before iterating, not after the first for-of (null
  // catalog). Use the loader's first definition for both scoring and DAG
  // references. Regression: sdk-fingerprint-crt-regression.test.mjs, 152.
  const packById = new Map();
  for (const p of Array.isArray(catalogPacks) ? catalogPacks : []) {
    if (p && typeof p.id === 'string' && p.id && !packById.has(p.id)) packById.set(p.id, p);
  }
  const scored = Array.from(packById.values(), (pack) => {
    const res = scorePackAgainstFingerprint(pack, fingerprint);
    return { pack, ...res };
  });

  const qualified = scored
    .filter((s) => s.qualified)
    .sort((a, b) => compareCandidates(a, b, fingerprint.sdkVersion));

  // Conflict resolution & requires DAG expansion
  const selected = [];
  const selectedIds = new Set();
  const excludedIds = new Set();

  const scoredById = new Map(scored.map((s) => [s.pack.id, s]));

  function hasConflictWith(entryA, entryB) {
    const idA = entryA.pack.id;
    const idB = entryB.pack.id;
    return (Array.isArray(entryA.pack.conflicts) && entryA.pack.conflicts.includes(idB)) ||
      (Array.isArray(entryB.pack.conflicts) && entryB.pack.conflicts.includes(idA));
  }

  function addWithDependencies(entry) {
    const rootId = entry.pack.id;
    if (selectedIds.has(rootId) || excludedIds.has(rootId)) return;
    if (selected.length >= maxPacks) return;

    const toAdd = [];
    const toAddIds = new Set();
    const visiting = new Set();

    function collect(cur) {
      const cid = cur.pack.id;
      if (selectedIds.has(cid) || toAddIds.has(cid)) return true;
      if (excludedIds.has(cid) || visiting.has(cid)) return false;
      if (cur.incompatible) {
        excludedIds.add(cid);
        return false;
      }
      for (const chosen of selected) {
        if (hasConflictWith(cur, chosen)) {
          excludedIds.add(cid);
          return false;
        }
      }
      // #9993: even an unresolved dependency chain occupies at least one
      // slot per distinct ancestor. A malformed list is not an empty list.
      if (selected.length + visiting.size + toAdd.length + 1 > maxPacks) return false;
      if (cur.pack.requires != null && !Array.isArray(cur.pack.requires)) return false;
      visiting.add(cid);
      for (const reqId of (cur.pack.requires || [])) {
        if (selectedIds.has(reqId) || toAddIds.has(reqId)) continue;
        if (excludedIds.has(reqId) || !packById.has(reqId)) {
          visiting.delete(cid);
          return false;
        }
        const reqScore = scoredById.get(reqId);
        if (!reqScore || reqScore.incompatible) {
          excludedIds.add(reqId);
          visiting.delete(cid);
          return false;
        }
        if (!collect({ ...reqScore, addedViaRequires: !reqScore.qualified })) {
          visiting.delete(cid);
          return false;
        }
      }
      visiting.delete(cid);

      // #9993: a root may conflict with a grandchild added by collect().
      // Compare on unwind, when every descendant and earlier sibling is
      // visible; reject the whole plan, not the reusable child.
      // Regression: sdk-fingerprint-crt-regression.test.mjs, 154.
      if (toAdd.some((other) => hasConflictWith(cur, other))) return false;
      if (!selectedIds.has(cid) && !toAddIds.has(cid)) {
        toAddIds.add(cid);
        toAdd.push(cur);
      }
      return true;
    }

    if (!collect(entry)) {
      excludedIds.add(rootId);
      return;
    }
    if (selected.length + toAdd.length > maxPacks) return;
    for (const item of toAdd) {
      selectedIds.add(item.pack.id);
      selected.push(item);
    }
  }

  for (const cand of qualified) {
    addWithDependencies(cand);
    if (selected.length >= maxPacks) break;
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
