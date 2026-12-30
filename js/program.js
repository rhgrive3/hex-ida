/*
 * プログラム全体の索引 — 「誰が誰を呼び、誰が何を見ているか」。
 * 中身は型付き配列と二分探索。query arrayにはcomplete/capped metadataも付け、
 * edge cap到達時に「結果が無い」を「参照が無い」と誤解させない。
 */
import { toBigIntAddress as toBigIntAddr } from './core/address.js';
import './words.js';

// REG-SOURCE-LEAF / REG-SEALED-SOURCE (tests/ux-review-51-staged-auto-analysis.test.mjs):
// a sealed app with preloaded indexes must detect patch 0 → 1 before
// either producer runs. Stage checks and producers share these weak keys.
const ARTIFACT_SOURCES = new WeakMap();
const SOURCE_OBJECT_IDS = new WeakMap();
let nextSourceObjectId = 0;
export function sourceObjectId(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  let id = SOURCE_OBJECT_IDS.get(value);
  if (id === undefined) { id = `source:${++nextSourceObjectId}`; SOURCE_OBJECT_IDS.set(value, id); }
  return id;
}
// REG-PATCH-RESTORE (tests/ux-review-51-staged-auto-analysis.test.mjs):
// clearing an empty PatchSet increments its revision but changes no bytes.
// Compare the sorted active patches only when their revision changes.
export function artifactPatchKey(app) {
  return (app.patches?.list?.() ?? []).map(patch =>
    String(patch.offset) + ':' + Array.from(patch.after ?? []).join(',')).join('|');
}

// Epoch and persistent binary ID can temporarily be identical while the
// backing File/worker is replaced. Keep in-flight AND completed artifact
// entries scoped to the actual source, even during that transition.
export function artifactSourceGeneration(app) {
  // Store weak identity tokens, not references that pin an old 170 MiB File.
  const backend = sourceObjectId(app.backend);
  const file = sourceObjectId(app.store?.get?.('file') ?? null);
  const backendFile = sourceObjectId(app.backend?.file);
  const patches = sourceObjectId(app.patches);
  const patchVersion = app.patches?.version;
  const prev = ARTIFACT_SOURCES.get(app);
  const sameSource = prev && prev.backend === backend && prev.file === file
    && prev.backendFile === backendFile && prev.patches === patches;
  if (sameSource && prev.patchVersion === patchVersion) return prev.generation;
  const patchKey = typeof app.patches?.listAll === 'function' ? artifactPatchKey(app) : null;
  if (sameSource && patchKey !== null && patchKey === prev.patchKey) {
    prev.patchVersion = patchVersion;
    return prev.generation;
  }
  // REG-PATCH-PRELOAD (tests/ux-review-51-staged-auto-analysis.test.mjs):
  // generation 1 is reserved for legacy unpatched rows. A first lookup
  // after add(4,[0],[1]) cannot certify an unstamped graph or strings.
  const patched = patchKey !== null ? patchKey !== '' : !!(app.patches?.size || patchVersion);
  const generation = prev ? prev.generation + 1 : patched ? 2 : 1;
  ARTIFACT_SOURCES.set(app, { backend, file, backendFile, patches, patchVersion, patchKey, generation });
  return generation;
}

const nativeIndex = Symbol.for('hex.autoIndex');
const Words = globalThis.Words;
export const KIND = Words.KIND;

export const EDGE_KINDS = Object.freeze({
  DIRECT: 'direct',
  INDIRECT_RESOLVED: 'indirect-resolved',
  TAIL: 'tail',
  OBJC_SELECTOR_NAME: 'objc-selector-name',
  VTABLE_SLOT: 'vtable-slot',
  ADDRESS_TAKEN: 'address-taken',
  PROVEN: Object.freeze(['direct', 'indirect-resolved', 'tail']),
  CANDIDATE: Object.freeze(['objc-selector-name', 'vtable-slot', 'address-taken']),
  ALL: Object.freeze(['direct', 'indirect-resolved', 'tail', 'objc-selector-name', 'vtable-slot', 'address-taken']),
});

export const PROVEN_EDGE_KINDS = EDGE_KINDS.PROVEN;
export const CANDIDATE_EDGE_KINDS = EDGE_KINDS.CANDIDATE;
export const ALL_EDGE_KINDS = EDGE_KINDS.ALL;

const PROVEN_EDGE_SET = new Set(PROVEN_EDGE_KINDS);
const ALL_EDGE_SET = new Set(ALL_EDGE_KINDS);

export function normalizeEdgeKind(kind) {
  if (kind === 'objc-selector') return EDGE_KINDS.OBJC_SELECTOR_NAME;
  if (kind === 'vtable') return EDGE_KINDS.VTABLE_SLOT;
  return ALL_EDGE_SET.has(kind) ? kind : null;
}

export function isProvenEdgeKind(kind) {
  const k = normalizeEdgeKind(kind);
  return k != null && PROVEN_EDGE_SET.has(k);
}

function resolveIncludeSet(include) {
  const srcList = include == null ? PROVEN_EDGE_KINDS : (Array.isArray(include) || include instanceof Set ? Array.from(include) : [include]);
  const out = new Set();
  for (const raw of srcList) {
    if (raw === 'proven') { for (const k of PROVEN_EDGE_KINDS) out.add(k); continue; }
    if (raw === 'candidate') { for (const k of CANDIDATE_EDGE_KINDS) out.add(k); continue; }
    if (raw === 'all') { for (const k of ALL_EDGE_KINDS) out.add(k); continue; }
    const norm = normalizeEdgeKind(raw);
    if (norm) out.add(norm);
  }
  return out;
}

function scanCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function cmpBigIntNullLast(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpEdgeDeterministically(a, b) {
  const f = cmpBigIntNullLast(a.from ?? a.addr, b.from ?? b.addr);
  if (f !== 0) return f;
  const t = cmpBigIntNullLast(a.to, b.to);
  if (t !== 0) return t;
  const s = cmpBigIntNullLast(a.site, b.site);
  if (s !== 0) return s;
  const ka = String(a.kind || '');
  const kb = String(b.kind || '');
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function spendBudget(budget, n = 1) {
  if (!budget) return true;
  if (budget.exhausted) return false;
  if (typeof budget.spend === 'function') return budget.spend(n) !== false;
  return true;
}

function freezeRecordArray(value) {
  if (!Array.isArray(value)) return value || null;
  const copy = new Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    copy[i] = item && typeof item === 'object' && !Object.isFrozen(item)
      ? Object.freeze({ ...item })
      : item;
  }
  return Object.freeze(copy);
}


function lowerBound(values, order, addr) {
  const lookup = order[nativeIndex];
  if (lookup) return lookup.state.bound(lookup.keys,addr,false);
  let lo = 0, hi = order.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[order[mid]] < addr) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function upperBound(values, order, addr) {
  const lookup = order[nativeIndex];
  if (lookup) return lookup.state.bound(lookup.keys,addr,true);
  let lo = 0, hi = order.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[order[mid]] <= addr) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function lowerBoundDirect(values, addr, state) {
  if (state) return state.bound(values,addr);
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid] < addr) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function sortBigUint64Order(to) {
  const n = to.length;
  const order = new Int32Array(n);
  if (n < 256 || !IS_LITTLE_ENDIAN || !(to instanceof BigUint64Array)) {
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => (to[a] < to[b] ? -1 : to[a] > to[b] ? 1 : a - b));
    return order;
  }

  const u32 = new Uint32Array(to.buffer, to.byteOffset, n * 2);
  const lo0 = u32[0];
  const hi0 = u32[1];
  let diffLo = 0;
  let diffHi = 0;
  for (let i = 1; i < n; i++) {
    const j = i * 2;
    diffLo |= u32[j] ^ lo0;
    diffHi |= u32[j + 1] ^ hi0;
  }

  if ((diffLo | diffHi) === 0) {
    for (let i = 0; i < n; i++) order[i] = i;
    return order;
  }

  const counts = new Uint32Array(65536);
  let src = order;
  let dst = new Int32Array(n);
  let firstPass = true;

  // Pass 0: bits 0..15 (lo & 0xffff)
  if ((diffLo & 0xffff) !== 0) {
    for (let i = 0; i < n; i++) counts[u32[i * 2] & 0xffff]++;
    let sum = 0;
    for (let b = 0; b < 65536; b++) { const c = counts[b]; counts[b] = sum; sum += c; }
    for (let i = 0; i < n; i++) dst[counts[u32[i * 2] & 0xffff]++] = i;
    const t = src; src = dst; dst = t;
    firstPass = false;
  }

  // Pass 1: bits 16..31 (lo >>> 16)
  if ((diffLo >>> 16) !== 0) {
    if (!firstPass) counts.fill(0);
    for (let i = 0; i < n; i++) counts[u32[i * 2] >>> 16]++;
    let sum = 0;
    for (let b = 0; b < 65536; b++) { const c = counts[b]; counts[b] = sum; sum += c; }
    if (firstPass) {
      for (let i = 0; i < n; i++) dst[counts[u32[i * 2] >>> 16]++] = i;
      firstPass = false;
    } else {
      for (let i = 0; i < n; i++) { const idx = src[i]; dst[counts[u32[idx * 2] >>> 16]++] = idx; }
    }
    const t = src; src = dst; dst = t;
  }

  // Pass 2: bits 32..47 (hi & 0xffff)
  if ((diffHi & 0xffff) !== 0) {
    if (!firstPass) counts.fill(0);
    for (let i = 0; i < n; i++) counts[u32[i * 2 + 1] & 0xffff]++;
    let sum = 0;
    for (let b = 0; b < 65536; b++) { const c = counts[b]; counts[b] = sum; sum += c; }
    if (firstPass) {
      for (let i = 0; i < n; i++) dst[counts[u32[i * 2 + 1] & 0xffff]++] = i;
      firstPass = false;
    } else {
      for (let i = 0; i < n; i++) { const idx = src[i]; dst[counts[u32[idx * 2 + 1] & 0xffff]++] = idx; }
    }
    const t = src; src = dst; dst = t;
  }

  // Pass 3: bits 48..63 (hi >>> 16)
  if ((diffHi >>> 16) !== 0) {
    if (!firstPass) counts.fill(0);
    for (let i = 0; i < n; i++) counts[u32[i * 2 + 1] >>> 16]++;
    let sum = 0;
    for (let b = 0; b < 65536; b++) { const c = counts[b]; counts[b] = sum; sum += c; }
    if (firstPass) {
      for (let i = 0; i < n; i++) dst[counts[u32[i * 2 + 1] >>> 16]++] = i;
      firstPass = false;
    } else {
      for (let i = 0; i < n; i++) { const idx = src[i]; dst[counts[u32[idx * 2 + 1] >>> 16]++] = idx; }
    }
    const t = src; src = dst; dst = t;
  }

  return src;
}

export const PROGRAM_MERGE_LIMITS = Object.freeze({
  calls: 8_000_000,
  refs: 8_000_000,
  kindWords: 16 * 1024 * 1024,
});

function boundedCount(scan, countKey, ...arrays) {
  const requested = Number.isSafeInteger(scan?.[countKey]) ? scan[countKey] : (arrays[0]?.length || 0);
  return Math.max(0, Math.min(requested, ...arrays.map((x) => x?.length || 0)));
}

function strictLimit(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return fallback;
}

/** Merge independently scanned executable regions without losing provenance. */
export function mergeProgramScans(scans = [], options = {}, scanOrderOps = null) {
  const callsLimit = strictLimit(options?.limits?.calls, PROGRAM_MERGE_LIMITS.calls);
  const refsLimit = strictLimit(options?.limits?.refs, PROGRAM_MERGE_LIMITS.refs);
  const kindWordsLimit = strictLimit(options?.limits?.kindWords, PROGRAM_MERGE_LIMITS.kindWords);
  const inputScans = (scans || []).filter(Boolean);
  const ordered = inputScans.filter((x) => !x.cancelled).slice().sort((a,b) => {
    const av=BigInt(a.vmAddr ?? 0), bv=BigInt(b.vmAddr ?? 0);
    // Same-vmAddr tie-break decides which region's edges survive the global
    // caps, so it must be locale-invariant: UTF-16 code-unit order, never
    // localeCompare() (#5758).
    const aid=String(a.regionId||''), bid=String(b.regionId||'');
    return av < bv ? -1 : av > bv ? 1 : (aid < bid ? -1 : aid > bid ? 1 : 0);
  });
  const expectedRegionsSpecified = Array.isArray(options.regions);
  const expectedRegions = (expectedRegionsSpecified ? options.regions : []).map((r) => ({ id:r.id ?? null, vmAddr:BigInt(r.vmAddr ?? 0), size:BigInt(r.size ?? 0) }));
  const reasons = [...(options.reasons || [])];
  for (const scan of inputScans) if (scan.cancelled) reasons.push(`${scan.regionId || 'region'}:cancelled`);
  const scannedIds = new Set(ordered.map((x) => x.regionId).filter((x) => x != null));
  for (const region of expectedRegions) {
    let matched = false;
    if (region.id != null) {
      matched = scannedIds.has(region.id);
    } else {
      matched = ordered.some((s) => BigInt(s.vmAddr ?? 0) === region.vmAddr);
    }
    if (!matched) {
      reasons.push(region.id != null ? `program-region-unscanned:${region.id}` : `program-region-unscanned:0x${region.vmAddr.toString(16)}`);
    }
  }
  if (expectedRegionsSpecified) {
    for (const scan of ordered) {
      const sId = scan.regionId ?? null;
      const sAddr = BigInt(scan.vmAddr ?? 0);
      const matched = expectedRegions.some((r) => {
        if (sId != null && r.id != null) return sId === r.id;
        return r.vmAddr === sAddr;
      });
      if (!matched) {
        reasons.push(sId != null ? `program-unexpected-region:${sId}` : `program-unexpected-region:0x${sAddr.toString(16)}`);
      }
    }
  }
  for (const scan of ordered) {
    if (scan.unsupported) reasons.push('unsupported-program-analysis');
    if (scan.completeness?.complete === false || scan.complete === false) {
      const rs = scan.completeness?.reasons || (scan.truncationReason ? [scan.truncationReason] : ['program-region-incomplete']);
      for (const reason of rs) reasons.push(`${scan.regionId || 'region'}:${reason}`);
    }
  }

  const callAvailable = ordered.reduce((n,s) => n + boundedCount(s,'callCount',s.callFrom,s.callTo),0);
  const refAvailable = ordered.reduce((n,s) => n + boundedCount(s,'refCount',s.refFrom,s.refTo,s.refKind),0);
  const callCap = Math.max(0, Math.min(callsLimit, callAvailable));
  const refCap = Math.max(0, Math.min(refsLimit, refAvailable));
  const sliceView = (arr, n) => (typeof arr.subarray === 'function' ? arr.subarray(0, n) : arr.slice(0, n));
  const singleScan = ordered.length === 1 && callAvailable <= callsLimit && refAvailable <= refsLimit ? ordered[0] : null;
  let callFrom, callTo, callKind = null, refFrom, refTo, refKind;
  let callKindIncomplete = false;
  const anyHasCallKind = ordered.some((s) => s.callKind != null);
  const encodeCallKind = (ck) => (ck === 1 || ck === 'tail' ? 1 : (ck === 2 || ck === 'indirect-resolved' ? 2 : (ck === 0 || ck === 'direct' ? 0 : 255)));
  let ci=0, ri=0;
  if (singleScan) {
    const nc=boundedCount(singleScan,'callCount',singleScan.callFrom,singleScan.callTo);
    if (nc>0 && singleScan.callFrom instanceof BigUint64Array && singleScan.callTo instanceof BigUint64Array) {
      callFrom = singleScan.callFrom.length === nc ? singleScan.callFrom : singleScan.callFrom.subarray(0, nc);
      callTo = singleScan.callTo.length === nc ? singleScan.callTo : singleScan.callTo.subarray(0, nc);
      ci = nc;
    } else {
      callFrom = new BigUint64Array(callCap);
      callTo = new BigUint64Array(callCap);
      const ct = Math.min(nc, callCap);
      if (ct>0) { callFrom.set(sliceView(singleScan.callFrom, ct), 0); callTo.set(sliceView(singleScan.callTo, ct), 0); ci = ct; }
    }
    if (singleScan.callKind != null) {
      if (singleScan.callKind.length < ci) callKindIncomplete = true;
      callKind = new Uint8Array(ci);
      for (let k = 0; k < ci; k++) {
        const enc = k < singleScan.callKind.length ? encodeCallKind(singleScan.callKind[k]) : 255;
        if (enc === 255) callKindIncomplete = true;
        callKind[k] = enc;
      }
    }
    const nr=boundedCount(singleScan,'refCount',singleScan.refFrom,singleScan.refTo,singleScan.refKind);
    if (nr>0 && singleScan.refFrom instanceof BigUint64Array && singleScan.refTo instanceof BigUint64Array && singleScan.refKind instanceof Uint8Array) {
      refFrom = singleScan.refFrom.length === nr ? singleScan.refFrom : singleScan.refFrom.subarray(0, nr);
      refTo = singleScan.refTo.length === nr ? singleScan.refTo : singleScan.refTo.subarray(0, nr);
      refKind = singleScan.refKind.length === nr ? singleScan.refKind : singleScan.refKind.subarray(0, nr);
      ri = nr;
    } else {
      refFrom = new BigUint64Array(refCap);
      refTo = new BigUint64Array(refCap);
      refKind = new Uint8Array(refCap);
      const rt = Math.min(nr, refCap);
      if (rt>0) { refFrom.set(sliceView(singleScan.refFrom, rt), 0); refTo.set(sliceView(singleScan.refTo, rt), 0); refKind.set(sliceView(singleScan.refKind, rt), 0); ri = rt; }
    }
  } else {
    callFrom=new BigUint64Array(callCap); callTo=new BigUint64Array(callCap);
    if (anyHasCallKind) callKind = new Uint8Array(callCap);
    refFrom=new BigUint64Array(refCap); refTo=new BigUint64Array(refCap); refKind=new Uint8Array(refCap);
    for (const scan of ordered) {
      const nc=boundedCount(scan,'callCount',scan.callFrom,scan.callTo), ct=Math.min(nc,callCap-ci);
      if (ct>0) {
        callFrom.set(sliceView(scan.callFrom,ct),ci); callTo.set(sliceView(scan.callTo,ct),ci);
        if (callKind) {
          if (!scan.callKind || scan.callKind.length < ct) callKindIncomplete = true;
          for (let k = 0; k < ct; k++) {
            const enc = (scan.callKind && k < scan.callKind.length) ? encodeCallKind(scan.callKind[k]) : 255;
            if (enc === 255) callKindIncomplete = true;
            callKind[ci + k] = enc;
          }
        }
        ci+=ct;
      }
      const nr=boundedCount(scan,'refCount',scan.refFrom,scan.refTo,scan.refKind), rt=Math.min(nr,refCap-ri);
      if (rt>0) { refFrom.set(sliceView(scan.refFrom,rt),ri); refTo.set(sliceView(scan.refTo,rt),ri); refKind.set(sliceView(scan.refKind,rt),ri); ri+=rt; }
    }
  }
  // REG-SCAN-ORDER: check the retained prefix including page seams.
  // A descending pair across pages still needs the stable tuple sort.
  const isSortedBigUint = (arr, len) => {
    if (scanOrderOps) return scanOrderOps.ordered(arr.subarray(0, len));
    for (let i = 1; i < len; i++) if (arr[i] < arr[i - 1]) return false;
    return true;
  };
  if (ci > 1 && !isSortedBigUint(callFrom, ci)) {
    const keys = callFrom.subarray(0, ci);
    const order = scanOrderOps ? scanOrderOps.order(keys) : sortBigUint64Order(keys);
    const sf = scanOrderOps ? order[nativeIndex].keys : new BigUint64Array(ci);
    const st = new BigUint64Array(ci);
    const sk = callKind ? new Uint8Array(ci) : null;
    for (let i = 0; i < ci; i++) {
      if (!scanOrderOps) sf[i] = callFrom[order[i]];
      st[i] = callTo[order[i]];
      if (sk) sk[i] = callKind[order[i]];
    }
    callFrom = sf; callTo = st;
    if (sk) callKind = sk;
  }
  if (ri > 1 && !isSortedBigUint(refFrom, ri)) {
    const keys = refFrom.subarray(0, ri);
    const order = scanOrderOps ? scanOrderOps.order(keys) : sortBigUint64Order(keys);
    const sf = scanOrderOps ? order[nativeIndex].keys : new BigUint64Array(ri);
    const st = new BigUint64Array(ri), sk = new Uint8Array(ri);
    for (let i = 0; i < ri; i++) {
      if (!scanOrderOps) sf[i] = refFrom[order[i]];
      st[i] = refTo[order[i]]; sk[i] = refKind[order[i]];
    }
    refFrom = sf; refTo = st; refKind = sk;
  }
  if (callAvailable > callCap) reasons.push('global-call-edge-budget');
  if (refAvailable > refCap) reasons.push('global-reference-budget');

  let remainingKinds=Math.max(0, kindWordsLimit), words=0, kindsCovered=0;
  const kindRegions=[];
  for (const scan of ordered) {
    const regionWords=scanCount(scan.words), src=scan.kinds || new Uint8Array(0);
    const sourceCovered=Math.min(scanCount(scan.kindsCovered ?? src.length),src.length,regionWords);
    const take=Math.min(sourceCovered,remainingKinds);
    let kinds;
    if (singleScan) {
      kinds = take>0 && src instanceof Uint8Array
        ? (src.length === take ? src : src.subarray(0, take))
        : (take>0 ? Uint8Array.from(src.slice(0, take)) : new Uint8Array(0));
    } else {
      kinds = take>0
        ? (src instanceof Uint8Array ? src.slice(0, take) : Uint8Array.from(src.slice(0, take)))
        : new Uint8Array(0);
    }
    kindRegions.push({ regionId:scan.regionId ?? null, vmAddr:BigInt(scan.vmAddr ?? 0), words:regionWords, kinds, kindsCovered:take });
    words += regionWords; kindsCovered += take; remainingKinds -= take;
    if (take < sourceCovered || take < regionWords) reasons.push(`${scan.regionId || 'region'}:kind-stat-budget`);
  }

  if (callKindIncomplete) reasons.push('call-kind-incomplete');
  const mergeArr = (field) => {
    const out = [];
    for (const sc of ordered) if (Array.isArray(sc[field])) for (const item of sc[field]) out.push(item);
    return out.length ? out : null;
  };
  const mergedIndirectResolvedCalls = mergeArr('indirectResolvedCalls');
  const mergedObjcResolvedCalls = mergeArr('objcResolvedCalls') || mergeArr('objcCalls');
  const mergedVtables = mergeArr('vtables');
  const mergedVtableCallSites = mergeArr('vtableCallSites');
  const mergedObjcMethods = ordered.find((x) => x.objcMethods)?.objcMethods || null;
  const mergedSelRefs = ordered.find((x) => x.selRefs)?.selRefs || null;
  const uniqueReasons=[...new Set(reasons.filter(Boolean))];
  const unsupported=ordered.length>0 && ordered.every((x)=>x.unsupported===true);
  const callsCapped=callAvailable>callCap || ordered.some((x)=>x.callsCapped);
  const refsCapped=refAvailable>refCap || ordered.some((x)=>x.refsCapped);
  const complete=!unsupported && uniqueReasons.length===0
    && (!expectedRegionsSpecified || expectedRegions.length===ordered.length);
  return {
    // REG-10218: serialize the producer mode on the scan, before any index
    // is constructed. Generic callers that did not provide a mode stay unmarked.
    ...(Object.hasOwn(options, 'autoWasm') && typeof options.autoWasm === 'boolean'
      ? { __hexAutoWasm:options.autoWasm && !!scanOrderOps } : {}),
    vmAddr: ordered.length ? BigInt(ordered[0].vmAddr ?? 0) : (expectedRegions[0]?.vmAddr ?? 0n),
    regions: expectedRegions,
    kindRegions,
    callFrom, callTo, callCount:ci,
    ...(callKind ? { callKind: callKind.length === ci ? callKind : callKind.subarray(0, ci) } : {}),
    ...(callKindIncomplete ? { callKindIncomplete: true } : {}),
    ...(mergedIndirectResolvedCalls ? { indirectResolvedCalls: mergedIndirectResolvedCalls } : {}),
    ...(mergedObjcResolvedCalls ? { objcResolvedCalls: mergedObjcResolvedCalls } : {}),
    ...(mergedVtables ? { vtables: mergedVtables } : {}),
    ...(mergedVtableCallSites ? { vtableCallSites: mergedVtableCallSites } : {}),
    ...(mergedObjcMethods ? { objcMethods: mergedObjcMethods } : {}),
    ...(mergedSelRefs ? { selRefs: mergedSelRefs } : {}),
    refFrom, refTo, refKind, refCount:ri,
    kinds:new Uint8Array(0), kindsCovered, words,
    callsCapped, refsCapped, unsupported,
    architecture: ordered.find((x)=>x.architecture || x.arch)?.architecture || ordered.find((x)=>x.arch)?.arch || null,
    complete, truncated:!complete,
    completeness:{ complete, reasons:uniqueReasons, regionCount:ordered.length,
      expectedRegionCount:expectedRegionsSpecified ? expectedRegions.length : null,
      limits:{calls:callCap,refs:refCap,kindWords:kindWordsLimit} },
  };
}

function completeness(array, capped, source, queryLimited = false, unavailableReason = null, budgetExhausted = false) {
  const sourceCapped = !!capped;
  const locallyLimited = !!queryLimited;
  const budgetHit = !!budgetExhausted;
  const unavailable = unavailableReason || null;
  const isComplete = !unavailable && !sourceCapped && !locallyLimited && !budgetHit;
  const reason = budgetHit
    ? 'budget'
    : (unavailable || (sourceCapped ? `${source}-source-capped` : (locallyLimited ? 'query-limit' : null)));
  Object.defineProperties(array, {
    complete: { value: isComplete, enumerable: false, configurable: true },
    partial: { value: !isComplete, enumerable: false, configurable: true },
    reason: { value: reason, enumerable: false, configurable: true },
    capped: { value: sourceCapped, enumerable: false, configurable: true },
    queryLimited: { value: locallyLimited, enumerable: false, configurable: true },
    budgetExhausted: { value: budgetHit, enumerable: false, configurable: true },
    unsupported: { value: unavailable === 'unsupported-program-analysis', enumerable: false, configurable: true },
    completenessSource: { value: source, enumerable: false, configurable: true },
    incompleteReason: { value: reason, enumerable: false, configurable: true },
  });
  return array;
}

function queryLimit(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function transportCount(value, fallback, field) {
  if (value == null) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${field}-invalid`);
  return value;
}

export class ProgramIndex {
  /** @readonly @type {boolean} */
  __hexAutoWasm;
  get [Symbol.for('hex.standardRefQueries')]() {
    return this.functionsReferencing === ProgramIndex.prototype.functionsReferencing &&
      this._refToOrder === ProgramIndex.prototype._refToOrder;
  }
  get [Symbol.for('hex.standardStats')]() {
    return this.statsOf === ProgramIndex.prototype.statsOf &&
      this.callCountOf === ProgramIndex.prototype.callCountOf &&
      this._callToOrder === ProgramIndex.prototype._callToOrder;
  }
  get [Symbol.for('hex.standardRanges')]() {
    return this.functionStartOf === ProgramIndex.prototype.functionStartOf &&
      this.functionRange === ProgramIndex.prototype.functionRange &&
      this._regionFor === ProgramIndex.prototype._regionFor;
  }
  get [Symbol.for('hex.indexType')]() { return this.constructor === ProgramIndex; }
  constructor(scan, symbols, region) {
    const s = scan || {};
    // REG-10218 (ux-review-51): only the scan survives checkpoints and symbol
    // rebinds. Older sessions have no proof that the WASM producer ran.
    Object.defineProperty(this, '__hexAutoWasm', {
      value: Object.hasOwn(s, '__hexAutoWasm') && s.__hexAutoWasm === true,
      writable:false, configurable:false, enumerable:false,
    });
    this.region = region || null;
    this.regions = Array.isArray(s.regions) && s.regions.length ? s.regions.map((r)=>({ ...r, vmAddr:BigInt(r.vmAddr ?? 0), size:BigInt(r.size ?? 0) })) : (region ? [region] : []);
    this._regionBounds = this.regions.map((r) => {
      const vmAddr = BigInt(r.vmAddr ?? 0);
      const size = BigInt(r.size ?? 0);
      return { region: r, vmAddr, vmEnd: vmAddr + size };
    });
    this.symbols = symbols || null;
    this.vmAddr = s.vmAddr != null ? s.vmAddr : (region ? region.vmAddr : 0n);
    const rawCallFrom = s.callFrom || new BigUint64Array(0);
    const rawCallTo = s.callTo || new BigUint64Array(0);
    const rawRefFrom = s.refFrom || new BigUint64Array(0);
    const rawRefTo = s.refTo || new BigUint64Array(0);
    const rawRefKind = s.refKind || new Uint8Array(0);
    const callCount = Math.min(transportCount(s.callCount, rawCallFrom.length, 'program-call-count'), rawCallFrom.length, rawCallTo.length);
    const refCount = Math.min(transportCount(s.refCount, rawRefFrom.length, 'program-ref-count'), rawRefFrom.length, rawRefTo.length, rawRefKind.length);
    this.callFrom = rawCallFrom.subarray(0, callCount);
    this.callTo = rawCallTo.subarray(0, callCount);
    this.refFrom = rawRefFrom.subarray(0, refCount);
    this.refTo = rawRefTo.subarray(0, refCount);
    this.refKind = rawRefKind.subarray(0, refCount);
    const singleKinds=s.kinds || new Uint8Array(0);
    this.kindRegions = Array.isArray(s.kindRegions) && s.kindRegions.length
      ? s.kindRegions.map((k) => {
          const vmAddr = BigInt(k.vmAddr ?? 0);
          const words = scanCount(k.words);
          const kinds = k.kinds || new Uint8Array(0);
          const covered = Math.min(scanCount(k.kindsCovered), kinds.length);
          return { regionId: k.regionId ?? null, vmAddr, words, vmEnd: vmAddr + BigInt(words) * 4n, kinds, kindsCovered: covered };
        })
      : (singleKinds.length || scanCount(s.words) ? (() => {
          const vmAddr = BigInt(s.vmAddr ?? region?.vmAddr ?? 0);
          const words = scanCount(s.words);
          const covered = Math.min(scanCount(s.kindsCovered), singleKinds.length);
          return [{ regionId: s.regionId ?? region?.id ?? null, vmAddr, words, vmEnd: vmAddr + BigInt(words) * 4n, kinds: singleKinds, kindsCovered: covered }];
        })() : []);
    this.kinds = this.kindRegions.length===1 ? this.kindRegions[0].kinds : singleKinds;
    this.kindsCovered = this.kindRegions.length ? this.kindRegions.reduce((n,k)=>n+k.kindsCovered,0) : Math.min(scanCount(s.kindsCovered), this.kinds.length);
    this.callsCapped = !!s.callsCapped;
    this.refsCapped = !!s.refsCapped;
    this.words = this.kindRegions.length ? this.kindRegions.reduce((n,k)=>n+k.words,0) : scanCount(s.words);
    this.unsupported = !!s.unsupported;
    this.architecture = s.architecture || s.arch || null;
    const suppliedCompleteness = s.completeness && typeof s.completeness === 'object' ? s.completeness : null;
    const reasons = [...new Set([
      ...(Array.isArray(suppliedCompleteness?.reasons) ? suppliedCompleteness.reasons : []),
      ...(this.unsupported ? ['unsupported-program-analysis'] : []),
    ])];
    this.completeness = {
      ...(suppliedCompleteness || {}),
      complete: !this.unsupported && (suppliedCompleteness ? suppliedCompleteness.complete === true : (!this.callsCapped && !this.refsCapped)),
      reasons,
    };
    this.queryIncompleteReason = this.unsupported ? 'unsupported-program-analysis'
      : (this.completeness.complete === false ? (reasons[0] || 'program-analysis-incomplete') : null);
    this.gen = symbols && symbols.gen != null ? symbols.gen : 0;
    this.callKind = s.callKind || null;
    this.callKindIncomplete = Boolean(s.callKindIncomplete);
    if (this.callKind != null && this.callFrom.length > 0) {
      if (this.callKind.length < this.callFrom.length) {
        this.callKindIncomplete = true;
      } else {
        for (let k = 0; k < this.callFrom.length; k++) {
          const ck = this.callKind[k];
          if (ck !== 0 && ck !== 1 && ck !== 2 && ck !== 'direct' && ck !== 'tail' && ck !== 'indirect-resolved') {
            this.callKindIncomplete = true;
            break;
          }
        }
      }
    }
    if (this.callKindIncomplete) {
      if (!this.completeness.reasons.includes('call-kind-incomplete')) {
        this.completeness.reasons.push('call-kind-incomplete');
      }
      this.completeness.complete = false;
      if (!this.queryIncompleteReason) this.queryIncompleteReason = 'call-kind-incomplete';
    }
    this._indirectResolvedCalls = null;
    this.objcResolvedCalls = s.objcResolvedCalls || s.objcCalls || null;
    this.objcMethods = s.objcMethods || null;
    this.selRefs = s.selRefs || null;
    this.vtables = s.vtables || null;
    this._vtableCallSites = null;
    this.edgeKinds = EDGE_KINDS;
    this.deprecatedApiUsage = { allCallersOf: 0, indirectCallersOf: 0 };
    this._byCallTo = null;
    this._byRefTo = null;
    this._objcMsgSendIdx = null;
    this._objcMsgSendIdxSymbols = null;
    this._objcMsgSendIdxGen = null;
    this._indirectResolvedByTo = null;
    this._indirectResolvedByFrom = null;
    this._indirectResolvedUnowned = null;
    this._indirectResolvedIdxSrc = null;
    this._indirectResolvedIdxLen = -1;
    this._indirectResolvedIdxRev = -1;
    this._indirectResolvedRev = 0;
    this._vtableCallsByTarget = null;
    this._vtableCallsBySlot = null;
    this._vtableCallsByCaller = null;
    this._vtableCallsUnowned = null;
    this._vtableCallsIdxSrc = null;
    this._vtableCallsIdxLen = -1;
    this._vtableCallsIdxRev = -1;
    this._vtableCallsRev = 0;
    this.indirectResolvedCalls = s.indirectResolvedCalls || null;
    this.vtableCallSites = s.vtableCallSites || null;
  }
  get indirectResolvedCalls() {
    return this._indirectResolvedCalls;
  }
  set indirectResolvedCalls(value) {
    this._indirectResolvedCalls = freezeRecordArray(value);
    this._indirectResolvedRev = (this._indirectResolvedRev || 0) + 1;
    this._invalidateIndirectResolvedIndex();
  }
  get vtableCallSites() {
    return this._vtableCallSites;
  }
  set vtableCallSites(value) {
    this._vtableCallSites = freezeRecordArray(value);
    this._vtableCallsRev = (this._vtableCallsRev || 0) + 1;
    this._invalidateVtableCallSiteIndex();
  }
  static deprecatedApiUsage = { allCallersOf: 0, indirectCallersOf: 0 };
  static resetDeprecatedApiUsage() {
    ProgramIndex.deprecatedApiUsage.allCallersOf = 0;
    ProgramIndex.deprecatedApiUsage.indirectCallersOf = 0;
  }
  get callCount() { return this.callFrom.length; }
  // #10273: restrict each section of an instruction search to its own
  // sorted sites, using the same index and bounds as callees().
  callSiteLowerBound(address) {
    return lowerBoundDirect(this.callFrom, address, this[nativeIndex]);
  }
  get refCount() { return this.refFrom.length; }
  get statsComplete() {
    if (this.unsupported || this.completeness.complete === false) return false;
    return this.kindRegions.length ? this.kindRegions.every((k)=>k.kindsCovered>=k.words) : this.kindsCovered>=this.words;
  }
  get graphCompleteness() {
    const sourceComplete = !this.unsupported && this.completeness.complete !== false;
    return Object.freeze({
      supported: !this.unsupported,
      unsupported: this.unsupported,
      architecture: this.architecture,
      reasons: [...(this.completeness.reasons || [])],
      callsComplete: sourceComplete && !this.callsCapped,
      refsComplete: sourceComplete && !this.refsCapped,
      statsComplete: this.statsComplete,
    });
  }

  _callToOrder() {
    if (!this._byCallTo) {
      this._byCallTo = this[nativeIndex] ? this[nativeIndex].order(this.callTo) : sortBigUint64Order(this.callTo);
    }
    return this._byCallTo;
  }
  _refToOrder() {
    if (!this._byRefTo) {
      this._byRefTo = this[nativeIndex] ? this[nativeIndex].order(this.refTo) : sortBigUint64Order(this.refTo);
    }
    return this._byRefTo;
  }
  _invalidateIndirectResolvedIndex() {
    this._indirectResolvedByTo = null;
    this._indirectResolvedByFrom = null;
    this._indirectResolvedUnowned = null;
    this._indirectResolvedIdxSrc = null;
    this._indirectResolvedIdxLen = -1;
    this._indirectResolvedIdxRev = -1;
  }
  _invalidateVtableCallSiteIndex() {
    this._vtableCallsByTarget = null;
    this._vtableCallsBySlot = null;
    this._vtableCallsByCaller = null;
    this._vtableCallsUnowned = null;
    this._vtableCallsIdxSrc = null;
    this._vtableCallsIdxLen = -1;
    this._vtableCallsIdxRev = -1;
  }
  _invalidateIndirectIndices() {
    this._indirectResolvedRev = (this._indirectResolvedRev || 0) + 1;
    this._vtableCallsRev = (this._vtableCallsRev || 0) + 1;
    this._invalidateIndirectResolvedIndex();
    this._invalidateVtableCallSiteIndex();
  }
  invalidateIndirectIndices() {
    this._invalidateIndirectIndices();
    return this;
  }
  _indirectResolvedIndices(budget = null) {
    const arr = this.indirectResolvedCalls;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    if (this._indirectResolvedIdxSrc === arr && this._indirectResolvedIdxLen === arr.length
      && this._indirectResolvedIdxRev === this._indirectResolvedRev
      && this._indirectResolvedByTo && this._indirectResolvedByFrom && this._indirectResolvedUnowned) {
      return {
        byTo: this._indirectResolvedByTo,
        byFrom: this._indirectResolvedByFrom,
        unowned: this._indirectResolvedUnowned,
      };
    }
    if (budget?.exhausted) return { budgetExhausted: true };
    const byTo = new Map();
    const byFrom = new Map();
    const unowned = [];
    for (const item of arr) {
      if (!item) continue;
      if (!spendBudget(budget, 1)) return { budgetExhausted: true };
      const to = toBigIntAddr(item.to ?? item.target ?? item.callee);
      if (to != null) {
        let bucket = byTo.get(to);
        if (!bucket) { bucket = []; byTo.set(to, bucket); }
        bucket.push(item);
      }
      const from = toBigIntAddr(item.from ?? item.caller);
      if (from != null) {
        let bucket = byFrom.get(from);
        if (!bucket) { bucket = []; byFrom.set(from, bucket); }
        bucket.push(item);
      } else if (toBigIntAddr(item.site ?? item.insnAddr ?? item.addr) != null) {
        unowned.push(item);
      }
    }
    this._indirectResolvedByTo = byTo;
    this._indirectResolvedByFrom = byFrom;
    this._indirectResolvedUnowned = unowned;
    this._indirectResolvedIdxSrc = arr;
    this._indirectResolvedIdxLen = arr.length;
    this._indirectResolvedIdxRev = this._indirectResolvedRev;
    return { byTo, byFrom, unowned };
  }
  _vtableCallSiteIndices(budget = null) {
    const arr = this.vtableCallSites;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    if (this._vtableCallsIdxSrc === arr && this._vtableCallsIdxLen === arr.length
      && this._vtableCallsIdxRev === this._vtableCallsRev
      && this._vtableCallsByTarget && this._vtableCallsBySlot && this._vtableCallsByCaller && this._vtableCallsUnowned) {
      return {
        byTarget: this._vtableCallsByTarget,
        bySlot: this._vtableCallsBySlot,
        byCaller: this._vtableCallsByCaller,
        unowned: this._vtableCallsUnowned,
      };
    }
    if (budget?.exhausted) return { budgetExhausted: true };
    const byTarget = new Map();
    const bySlot = new Map();
    const byCaller = new Map();
    const unowned = [];
    for (let i = 0; i < arr.length; i++) {
      const cs = arr[i];
      if (!cs) continue;
      if (!spendBudget(budget, 1)) return { budgetExhausted: true };
      const csTarget = toBigIntAddr(cs.target ?? cs.callee);
      if (csTarget != null) {
        let bucket = byTarget.get(csTarget);
        if (!bucket) { bucket = []; byTarget.set(csTarget, bucket); }
        bucket.push({ cs, order: i });
      } else {
        const csVt = toBigIntAddr(cs.vtableAddr ?? cs.vtable);
        if (csVt != null && cs.slotIndex != null) {
          const slotKey = `${csVt}:${cs.slotIndex}`;
          let bucket = bySlot.get(slotKey);
          if (!bucket) { bucket = []; bySlot.set(slotKey, bucket); }
          bucket.push({ cs, order: i });
        }
      }
      const from = toBigIntAddr(cs.caller ?? cs.from);
      if (from != null) {
        let bucket = byCaller.get(from);
        if (!bucket) { bucket = []; byCaller.set(from, bucket); }
        bucket.push(cs);
      } else if (toBigIntAddr(cs.site ?? cs.addr) != null) {
        unowned.push(cs);
      }
    }
    this._vtableCallsByTarget = byTarget;
    this._vtableCallsBySlot = bySlot;
    this._vtableCallsByCaller = byCaller;
    this._vtableCallsUnowned = unowned;
    this._vtableCallsIdxSrc = arr;
    this._vtableCallsIdxLen = arr.length;
    this._vtableCallsIdxRev = this._vtableCallsRev;
    return { byTarget, bySlot, byCaller, unowned };
  }
  _objcMsgSendIndex() {
    const curGen = this.symbols && this.symbols.gen != null ? this.symbols.gen : 0;
    if (this._objcMsgSendIdx && this._objcMsgSendIdxSymbols === this.symbols && this._objcMsgSendIdxGen === curGen) {
      return this._objcMsgSendIdx;
    }
    const stubsBySelector = new Map();
    const msgSendAddrs = new Set();
    const msgSendStubRe = /^_?objc_msgSend(?:Super2?)?\$(.+)$/;
    const msgSendRe = /^_?objc_msgSend(?:Super2?)?(?:_stret|_fpret|_fp2ret|_noarg|_debug|_fixup)*$/;
    const callOrder = this._callToOrder();
    if (this[nativeIndex] && typeof this.symbols?.nameAt === 'function') {
      this[nativeIndex].messages(this,callOrder,stubsBySelector,msgSendAddrs);
    } else if (typeof this.symbols?.nameAt === 'function' && callOrder.length > 0) {
      let prevAddr = null;
      for (let i = 0; i < callOrder.length; i++) {
        const calleeAddr = this.callTo[callOrder[i]];
        if (calleeAddr === prevAddr) continue;
        prevAddr = calleeAddr;
        const calleeName = this.symbols.nameAt(calleeAddr);
        if (!calleeName) continue;
        const stubMatch = msgSendStubRe.exec(calleeName);
        if (stubMatch && stubMatch[1]) {
          let list = stubsBySelector.get(stubMatch[1]);
          if (!list) { list = []; stubsBySelector.set(stubMatch[1], list); }
          list.push(calleeAddr);
        } else if (msgSendRe.test(calleeName)) {
          msgSendAddrs.add(calleeAddr);
        }
      }
    }
    let cachedCallerFns = null;
    const self = this;
    const idx = {
      stubsBySelector,
      msgSendAddrs,
      get msgSendCallerFns() {
        if (cachedCallerFns) return cachedCallerFns;
        cachedCallerFns = new Set();
        if (msgSendAddrs.size > 0 && callOrder.length > 0) {
          for (const addr of msgSendAddrs) {
            let ci = lowerBound(self.callTo, callOrder, addr);
            for (; ci < callOrder.length; ci++) {
              const k = callOrder[ci];
              if (self.callTo[k] !== addr) break;
              const fn = self.functionStartOf(self.callFrom[k]);
              if (fn != null) cachedCallerFns.add(fn);
            }
          }
        }
        return cachedCallerFns;
      },
    };
    this._objcMsgSendIdx = idx;
    this._objcMsgSendIdxSymbols = this.symbols;
    this._objcMsgSendIdxGen = curGen;
    return idx;
  }
  functionStartOf(addr) {
    if (!this.symbols || !this.symbols.functionCount) return null;
    if (this.symbols.functionStartAt) return this.symbols.functionStartAt(addr);
    const fn = this.symbols.functionAt(addr);
    return fn && !(fn.end != null && addr >= fn.end) ? fn.start : null;
  }
  _regionFor(addr) {
    const bounds = this._regionBounds;
    if (this[nativeIndex]) return this[nativeIndex].region(bounds,BigInt(addr),false)?.region ?? null;
    const len = bounds.length;
    if (len === 0) return null;
    const a = typeof addr === 'bigint' ? addr : BigInt(addr);
    if (len === 1) {
      const b = bounds[0];
      return a >= b.vmAddr && a < b.vmEnd ? b.region : null;
    }
    for (let i = 0; i < len; i++) {
      const b = bounds[i];
      if (a >= b.vmAddr && a < b.vmEnd) return b.region;
    }
    return null;
  }
  functionRange(addr) {
    if (!this.symbols || !this.symbols.functionCount) return null;
    const fn = this.symbols.functionAt(addr);
    if (!fn) return null;
    const owner=this._regionFor(fn.start) || this.region;
    return { start: fn.start, end: fn.end != null ? fn.end : null, region:owner };
  }
  callSitesTo(target, limit = 500) {
    limit = queryLimit(limit, 500);
    const targetAddr = toBigIntAddr(target);
    if (targetAddr == null) {
      return completeness([], this.callsCapped, 'calls', false, this.queryIncompleteReason);
    }
    const order = this._callToOrder(), out = [];
    let i = lowerBound(this.callTo, order, targetAddr), queryLimited = false;
    for (; i < order.length; i++) {
      const k = order[i];
      if (this.callTo[k] !== targetAddr) break;
      if (out.length >= limit) { queryLimited = true; break; }
      out.push({ site: this.callFrom[k], caller: this.functionStartOf(this.callFrom[k]) });
    }
    return completeness(out, this.callsCapped, 'calls', queryLimited, this.queryIncompleteReason);
  }
  _directEdgeKindAt(index) {
    if (this.callKind != null) {
      if (index >= this.callKind.length) return null;
      const ck = this.callKind[index];
      if (ck === 0 || ck === 'direct') return EDGE_KINDS.DIRECT;
      if (ck === 1 || ck === 'tail') return EDGE_KINDS.TAIL;
      if (ck === 2 || ck === 'indirect-resolved') return EDGE_KINDS.INDIRECT_RESOLVED;
      return null;
    }
    return EDGE_KINDS.DIRECT;
  }

  /**
   * Evidence-honest incoming call-graph edges.
   * Defaults to proven edges only (`direct`, `indirect-resolved`, `tail`).
   * Candidate edges (`objc-selector-name`, `vtable-slot`, `address-taken`) are
   * returned only when explicitly requested in `options.include`.
   */
  callersOf(target, limitOrOptions = 200) {
    const isOptsObj = limitOrOptions != null && typeof limitOrOptions === 'object';
    const opts = isOptsObj ? /** @type {any} */ (limitOrOptions) : {};
    const limit = queryLimit(isOptsObj ? opts.limit : limitOrOptions, 200);
    const includeSet = resolveIncludeSet(isOptsObj ? opts.include : undefined);
    const budget = opts.budget || null;
    const targetAddr = toBigIntAddr(target);

    const wantsDirect = includeSet.has(EDGE_KINDS.DIRECT);
    const wantsTail = includeSet.has(EDGE_KINDS.TAIL);
    const wantsIndirectResolved = includeSet.has(EDGE_KINDS.INDIRECT_RESOLVED);
    const wantsAddrTaken = includeSet.has(EDGE_KINDS.ADDRESS_TAKEN);
    const wantsObjcSel = includeSet.has(EDGE_KINDS.OBJC_SELECTOR_NAME);
    const wantsVtableSlot = includeSet.has(EDGE_KINDS.VTABLE_SLOT);
    const wantsAnyCandidate = wantsAddrTaken || wantsObjcSel || wantsVtableSlot;
    const sourceCapped = wantsAnyCandidate || wantsIndirectResolved ? (this.callsCapped || this.refsCapped) : this.callsCapped;
    const sourceLabel = wantsAnyCandidate ? 'call-graph' : 'calls';

    if (targetAddr == null || includeSet.size === 0) {
      const invalidInclude = isOptsObj && opts.include !== undefined && includeSet.size === 0;
      const reason = invalidInclude ? (this.queryIncompleteReason || 'invalid-edge-kind') : this.queryIncompleteReason;
      return completeness([], sourceCapped, sourceLabel, false, reason, false);
    }

    const seen = new Map(), events = this[nativeIndex] ? [] : null;
    let queryLimited = false;
    let budgetExhausted = false;

    const record = (caller, site, rawKind, evidenceExtra = null, rowExtra = null) => {
      const kind = normalizeEdgeKind(rawKind);
      if (!kind || !includeSet.has(kind)) return;
      if (caller != null && caller === targetAddr && !isProvenEdgeKind(kind)) return;
      const proven = isProvenEdgeKind(kind);
      const key = events ? null : `${caller != null ? caller.toString() : 's' + String(site)}:${kind}`;
      const existing = seen.get(key);
      if (existing) {
        existing.count++;
        if (site != null && (existing.site == null || site < existing.site)) {
          existing.site = site;
          existing.evidence.site = site;
          existing.evidence.insnAddr = site;
        }
        return;
      }
      const evidence = {
        site: site ?? null,
        insnAddr: site ?? null,
        how: (evidenceExtra && evidenceExtra.how) || kind,
        ...(evidenceExtra || {}),
      };
      const entry = {
        from: caller,
        addr: caller,
        to: targetAddr,
        site: site ?? null,
        count: 1,
        kind,
        edgeKind: kind,
        edgeKinds: [kind],
        confidence: proven ? 'proven' : 'candidate',
        candidate: !proven,
        evidence,
      };
      if (rowExtra) Object.assign(entry, rowExtra);
      if (events) events.push(entry);
      else seen.set(key, entry);
    };

    // 1. Direct / tail / pre-resolved call table edges
    if (wantsDirect || wantsTail || wantsIndirectResolved) {
      const order = this._callToOrder();
      let i = lowerBound(this.callTo, order, targetAddr);
      for (; i < order.length; i++) {
        const k = order[i];
        if (this.callTo[k] !== targetAddr) break;
        if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
        const site = this.callFrom[k];
        const caller = this.functionStartOf(site);
        const kind = this._directEdgeKindAt(k);
        if (!kind) continue;
        const how = kind === EDGE_KINDS.TAIL
          ? 'tail-branch'
          : (kind === EDGE_KINDS.INDIRECT_RESOLVED ? 'indirect-resolved-call' : 'direct-call');
        record(caller, site, kind, { how });
      }
    }

    // 2. Explicitly proven indirect-resolved calls (constant BLR target, unique ObjC receiver+sel, unique vtable override)
    if (!budgetExhausted && wantsIndirectResolved) {
      const useIdx = !opts.indirectResolvedCalls;
      const idx = useIdx ? this._indirectResolvedIndices(budget) : null;
      if (idx?.budgetExhausted) {
        budgetExhausted = true;
      }
      const resolvedCalls = useIdx ? (idx && !idx.budgetExhausted ? idx.byTo.get(targetAddr) : null) : opts.indirectResolvedCalls;
      if (!budgetExhausted && Array.isArray(resolvedCalls)) {
        for (const item of resolvedCalls) {
          if (!item) continue;
          if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
          const to = toBigIntAddr(item.to ?? item.target ?? item.callee);
          if (to !== targetAddr) continue;
          const site = toBigIntAddr(item.site ?? item.insnAddr ?? item.addr);
          const from = toBigIntAddr(item.from ?? item.caller) ?? (site != null ? this.functionStartOf(site) : null);
          if (from == null) continue;
          record(from, site ?? from, EDGE_KINDS.INDIRECT_RESOLVED, {
            how: item.how || 'indirect-resolved',
            ...(item.receiverClass ? { receiverClass: item.receiverClass } : {}),
            ...(item.selector ? { selector: item.selector } : {}),
            ...(item.vtableAddr != null ? { vtableAddr: toBigIntAddr(item.vtableAddr) } : {}),
            ...(item.slotIndex != null ? { slotIndex: item.slotIndex } : {}),
          });
        }
      }
    }

    // 3. ObjC resolved calls: proven ONLY when receiver class & selector are known with zero subclass overrides;
    //    otherwise fail-closed to candidate `objc-selector-name`.
    if (!budgetExhausted && (wantsIndirectResolved || wantsObjcSel)) {
      const objcResolved = opts.objcResolvedCalls || opts.objcCalls || this.objcResolvedCalls;
      if (Array.isArray(objcResolved)) {
        for (const item of objcResolved) {
          if (!item) continue;
          if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
          const to = toBigIntAddr(item.to ?? item.target ?? item.imp);
          if (to !== targetAddr) continue;
          const site = toBigIntAddr(item.site ?? item.insnAddr);
          const from = toBigIntAddr(item.from ?? item.caller) ?? (site != null ? this.functionStartOf(site) : null);
          if (from == null) continue;
          const hasExplicitNoOverride = item.subclassOverrides === false || (item.hierarchyComplete === true && item.overrideCount === 1);
          const hasUniqueReceiver = Boolean(item.receiverClass && item.selector && hasExplicitNoOverride && item.subclassOverrides !== true && (item.overrideCount == null || item.overrideCount <= 1));
          const kind = hasUniqueReceiver ? EDGE_KINDS.INDIRECT_RESOLVED : EDGE_KINDS.OBJC_SELECTOR_NAME;
          const how = hasUniqueReceiver ? 'objc-resolved-receiver' : 'objc-selector-ambiguous-override';
          record(from, site ?? from, kind, {
            how,
            receiverClass: item.receiverClass || null,
            selector: item.selector || null,
          }, item.selector ? { selector: item.selector } : null);
        }
      }
    }

    const refOrder = (wantsAddrTaken || wantsObjcSel || wantsVtableSlot) ? this._refToOrder() : null;
    const dataSlotRefs = [];

    // 4. Address-taken references (refKind === 0) & data-slot references (candidate)
    if (!budgetExhausted && refOrder && refOrder.length > 0 && (wantsAddrTaken || wantsVtableSlot)) {
      let i = lowerBound(this.refTo, refOrder, targetAddr);
      for (; i < refOrder.length; i++) {
        const k = refOrder[i];
        if (this.refTo[k] !== targetAddr) break;
        if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
        const site = this.refFrom[k];
        const rk = this.refKind[k];
        const caller = this.functionStartOf(site);
        if (caller != null) {
          if (rk === 0 && wantsAddrTaken) {
            record(caller, site, EDGE_KINDS.ADDRESS_TAKEN, { how: 'address-taken-ref' });
          }
        } else if (rk === 0 || rk === 1 || rk === 2) {
          dataSlotRefs.push(site);
        }
      }
    }

    // 5. ObjC selector-name dispatch (candidate: receiver class unknown)
    if (!budgetExhausted && wantsObjcSel) {
      const selectors = new Set();
      const targetName = typeof this.symbols?.nameAt === 'function' ? this.symbols.nameAt(targetAddr) : null;
      if (typeof targetName === 'string') {
        const m = /^[-+]\[[^\s]+\s+([^\]]+)\]$/.exec(targetName.trim());
        if (m && m[1]) selectors.add(m[1]);
      }
      const owner = opts.fields && typeof opts.fields.ownerOf === 'function' ? opts.fields.ownerOf(targetAddr) : null;
      if (owner && typeof owner.sel === 'string' && owner.sel) selectors.add(owner.sel);
      const objcMethods = opts.objcMethods || this.objcMethods;
      if (objcMethods) {
        const list = Array.isArray(objcMethods) ? objcMethods : (objcMethods instanceof Map ? Array.from(objcMethods.values()) : (objcMethods.methodsByIMP instanceof Map ? Array.from(objcMethods.methodsByIMP.values()) : []));
        for (const item of list) {
          if (!item) continue;
          const imp = toBigIntAddr(item.imp ?? item.addr ?? item.address);
          if (imp === targetAddr && typeof (item.sel ?? item.selector) === 'string') {
            selectors.add(item.sel ?? item.selector);
          }
        }
      }

      if (selectors.size > 0) {
        const callOrder = this._callToOrder();
        const objcIdx = this._objcMsgSendIndex();
        if (callOrder.length > 0 && objcIdx.stubsBySelector.size > 0) {
          for (const sel of Array.from(selectors).sort()) {
            if (budgetExhausted) break;
            const stubAddrs = objcIdx.stubsBySelector.get(sel);
            if (!stubAddrs || stubAddrs.length === 0) continue;
            for (const stubAddr of stubAddrs) {
              if (budgetExhausted) break;
              let ci = lowerBound(this.callTo, callOrder, stubAddr);
              for (; ci < callOrder.length; ci++) {
                const k = callOrder[ci];
                if (this.callTo[k] !== stubAddr) break;
                if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
                const site = this.callFrom[k];
                const fn = this.functionStartOf(site);
                if (fn != null) {
                  record(fn, site, EDGE_KINDS.OBJC_SELECTOR_NAME, {
                    how: 'objc-msgsend-stub',
                    selector: sel,
                  }, { selector: sel });
                }
              }
            }
          }
        }

        const selRefAddrs = [];
        const selRefs = opts.selRefs || this.selRefs;
        if (selRefs instanceof Map) {
          for (const sel of Array.from(selectors).sort()) {
            const v = selRefs.get(sel);
            if (Array.isArray(v)) {
              for (const a of v) { const ba = toBigIntAddr(a); if (ba != null) selRefAddrs.push({ sel, addr: ba }); }
            } else {
              const ba = toBigIntAddr(v);
              if (ba != null) selRefAddrs.push({ sel, addr: ba });
            }
          }
        } else if (Array.isArray(selRefs)) {
          for (const item of selRefs) {
            if (!item) continue;
            const sel = item.sel ?? item.selector;
            if (!selectors.has(sel)) continue;
            const ba = toBigIntAddr(item.addr ?? item.address);
            if (ba != null) selRefAddrs.push({ sel, addr: ba });
          }
        }

        if (!budgetExhausted && selRefAddrs.length > 0 && refOrder && refOrder.length > 0) {
          const hasMsgSendAddrs = objcIdx.msgSendAddrs.size > 0;
          const callersCallingMsgSend = hasMsgSendAddrs ? objcIdx.msgSendCallerFns : null;
          for (const { sel, addr: srAddr } of selRefAddrs) {
            if (budgetExhausted) break;
            let ri = lowerBound(this.refTo, refOrder, srAddr);
            for (; ri < refOrder.length; ri++) {
              const k = refOrder[ri];
              if (this.refTo[k] !== srAddr) break;
              if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
              const site = this.refFrom[k];
              const fn = this.functionStartOf(site);
              if (fn == null) continue;
              if (!hasMsgSendAddrs || callersCallingMsgSend.has(fn)) {
                record(fn, site, EDGE_KINDS.OBJC_SELECTOR_NAME, {
                  how: 'objc-selref-msgsend',
                  selector: sel,
                }, { selector: sel });
              }
            }
          }
        }
      }
    }

    // 6. vtable-slot dispatch (candidate by default; proven `indirect-resolved` ONLY if unique override in hierarchy)
    if (!budgetExhausted && (wantsVtableSlot || wantsIndirectResolved)) {
      const vtableRefs = [];
      const vtables = opts.vtables || this.vtables;
      if (Array.isArray(vtables)) {
        for (const vt of vtables) {
          if (!vt) continue;
          const vtAddr = toBigIntAddr(vt.addr ?? vt.address);
          if (vtAddr == null) continue;
          const className = vt.className ?? vt.owner ?? vt.name ?? null;
          const slots = Array.isArray(vt.slots) ? vt.slots : (Array.isArray(vt.methods) ? vt.methods : []);
          for (let idx = 0; idx < slots.length; idx++) {
            const slotTarget = toBigIntAddr(slots[idx]?.addr ?? slots[idx]?.address ?? slots[idx]);
            if (slotTarget === targetAddr) {
              vtableRefs.push({ vtableAddr: vtAddr, slotIndex: idx, slotOffset: idx * 8, className });
            }
          }
        }
      }
      for (const slotAddr of dataSlotRefs) {
        vtableRefs.push({ vtableAddr: slotAddr, slotIndex: null, slotOffset: null, className: null });
      }
      if (wantsVtableSlot && vtableRefs.length > 0 && refOrder && refOrder.length > 0) {
        for (const vr of vtableRefs) {
          if (budgetExhausted) break;
          let ri = lowerBound(this.refTo, refOrder, vr.vtableAddr);
          for (; ri < refOrder.length; ri++) {
            const k = refOrder[ri];
            if (this.refTo[k] !== vr.vtableAddr) break;
            if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
            const site = this.refFrom[k];
            const fn = this.functionStartOf(site);
            if (fn != null) {
              record(fn, site, EDGE_KINDS.VTABLE_SLOT, {
                how: 'vtable-slot-ref',
                vtableAddr: vr.vtableAddr,
                slotIndex: vr.slotIndex,
                className: vr.className,
              }, { vtableAddr: vr.vtableAddr, slotIndex: vr.slotIndex, className: vr.className });
            }
          }
        }
      }
      const useVtIdx = !opts.vtableCallSites;
      const vtIdx = useVtIdx && !budgetExhausted ? this._vtableCallSiteIndices(budget) : null;
      if (vtIdx?.budgetExhausted) {
        budgetExhausted = true;
      }
      const rawVtableCallSites = useVtIdx ? this.vtableCallSites : opts.vtableCallSites;
      if (!budgetExhausted && Array.isArray(rawVtableCallSites) && rawVtableCallSites.length > 0) {
        const matchedBySlot = new Map();
        for (const v of vtableRefs) {
          if (v.slotIndex != null) matchedBySlot.set(`${v.vtableAddr}:${v.slotIndex}`, v);
        }
        const matchedTargetAddrs = new Set([targetAddr]);
        let candidates = rawVtableCallSites;
        if (useVtIdx && vtIdx && !vtIdx.budgetExhausted) {
          const collected = [];
          const byTargetBucket = vtIdx.byTarget.get(targetAddr);
          if (byTargetBucket) for (const entry of byTargetBucket) collected.push(entry);
          if (matchedBySlot.size > 0) {
            for (const slotKey of matchedBySlot.keys()) {
              const slotBucket = vtIdx.bySlot.get(slotKey);
              if (slotBucket) for (const entry of slotBucket) collected.push(entry);
            }
          }
          if (collected.length > 1) collected.sort((a, b) => a.order - b.order);
          candidates = collected.map((entry) => entry.cs);
        }
        for (const cs of candidates) {
          if (!cs) continue;
          if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
          const csTarget = toBigIntAddr(cs.target ?? cs.callee);
          const csVt = toBigIntAddr(cs.vtableAddr ?? cs.vtable);
          const slotInfo = csVt != null && cs.slotIndex != null ? matchedBySlot.get(`${csVt}:${cs.slotIndex}`) : null;
          const targetMatches = csTarget != null ? matchedTargetAddrs.has(csTarget) : Boolean(slotInfo);
          if (targetMatches) {
            const site = toBigIntAddr(cs.site ?? cs.addr);
            const fn = toBigIntAddr(cs.caller) ?? (site != null ? this.functionStartOf(site) : null);
            if (fn == null) continue;
            const isUniqueOverride = Boolean(
              (cs.uniqueOverride === true || (cs.hierarchyComplete === true && cs.overrideCount === 1))
              && cs.uniqueOverride !== false
              && cs.hierarchyComplete !== false
              && !cs.subclassOverrides
              && (cs.overrideCount == null || cs.overrideCount === 1)
              && (csTarget === targetAddr || slotInfo != null)
            );
            const kind = isUniqueOverride ? EDGE_KINDS.INDIRECT_RESOLVED : EDGE_KINDS.VTABLE_SLOT;
            const how = isUniqueOverride ? 'vtable-unique-override' : 'vtable-blr-slot';
            record(fn, site ?? fn, kind, {
              how,
              vtableAddr: csVt,
              slotIndex: cs.slotIndex ?? null,
              className: cs.className ?? slotInfo?.className ?? null,
            }, { vtableAddr: csVt, slotIndex: cs.slotIndex ?? null, className: cs.className ?? slotInfo?.className ?? null });
          }
        }
      }
    }

    // Deterministic address-ordered output (never rely on Map insertion order)
    const sorted = events ? this[nativeIndex].edges(events,true) : Array.from(seen.values()).sort(cmpEdgeDeterministically);
    let out = sorted;
    if (sorted.length > limit) {
      queryLimited = true;
      out = sorted.slice(0, limit);
    }
    return completeness(out, sourceCapped, sourceLabel, queryLimited, this.queryIncompleteReason, budgetExhausted);
  }

  /**
   * @deprecated Use `program.callersOf(fnAddr, { include: [...] })` or `program.edgesOf(fnAddr, { direction: 'in', include: [...] })`.
   * Returns only proven `indirect-resolved` edges by default (unless `options.include` is explicitly passed).
   */
  /** @param {any} target @param {number} [limit] @param {any} [options] */
  indirectCallersOf(target, limit = 200, options = {}) {
    this.deprecatedApiUsage.indirectCallersOf++;
    ProgramIndex.deprecatedApiUsage.indirectCallersOf++;
    /** @type {any} */ const opts = options && typeof options === 'object' ? options : {};
    const include = opts.include != null ? opts.include : [EDGE_KINDS.INDIRECT_RESOLVED];
    return this.callersOf(target, { ...opts, limit, include });
  }

  /**
   * @deprecated Use `program.callersOf(fnAddr, { include })` instead.
   * Thin compatibility wrapper that returns only proven edges by default.
   */
  /** @param {any} target @param {number} [limit] @param {any} [options] */
  allCallersOf(target, limit = 200, options = {}) {
    this.deprecatedApiUsage.allCallersOf++;
    ProgramIndex.deprecatedApiUsage.allCallersOf++;
    /** @type {any} */ const opts = options && typeof options === 'object' ? options : {};
    const include = opts.include != null ? opts.include : PROVEN_EDGE_KINDS;
    return this.callersOf(target, { ...opts, limit, include });
  }

  /**
   * Evidence-honest outgoing call-graph edges.
   * Supports both legacy `(start, end, limit)` and `(fnAddr, { include, limit, budget })`.
   * @param {any} [data]
   */
  attachStructuralIndirectData(data = {}) {
    if (!data || typeof data !== 'object') return this;
    if (Array.isArray(data.indirectResolvedCalls) && data.indirectResolvedCalls.length) {
      this.indirectResolvedCalls = Array.isArray(this.indirectResolvedCalls)
        ? this.indirectResolvedCalls.concat(data.indirectResolvedCalls)
        : data.indirectResolvedCalls.slice();
    }
    const incomingObjc = data.objcResolvedCalls || data.objcCalls;
    if (Array.isArray(incomingObjc) && incomingObjc.length) {
      this.objcResolvedCalls = Array.isArray(this.objcResolvedCalls)
        ? this.objcResolvedCalls.concat(incomingObjc)
        : incomingObjc.slice();
    }
    if (data.objcMethods) this.objcMethods = data.objcMethods;
    if (data.selRefs) this.selRefs = data.selRefs;
    const incomingVtables = [];
    if (Array.isArray(data.vtables)) {
      for (const vt of data.vtables) if (vt) incomingVtables.push(vt);
    }
    if (data.cxxRtti?.classes) {
      const clsIter = data.cxxRtti.classes instanceof Map ? data.cxxRtti.classes.values() : Object.values(data.cxxRtti.classes);
      for (const cls of clsIter) {
        if (!cls || cls.vtableVa == null || !Array.isArray(cls.slots) || !cls.slots.length) continue;
        incomingVtables.push({ addr: cls.vtableVa, className: cls.name || null, slots: cls.slots });
      }
    }
    if (incomingVtables.length) {
      this.vtables = Array.isArray(this.vtables) ? this.vtables.concat(incomingVtables) : incomingVtables;
    }
    if (Array.isArray(data.vtableCallSites) && data.vtableCallSites.length) {
      this.vtableCallSites = Array.isArray(this.vtableCallSites)
        ? this.vtableCallSites.concat(data.vtableCallSites)
        : data.vtableCallSites.slice();
    }
    this._invalidateIndirectIndices();
    return this;
  }

  calleesOf(start, endOrOptions, limitOrOptions = 200) {
    const startAddr = toBigIntAddr(start);
    const isEndOpts = endOrOptions != null && typeof endOrOptions === 'object';
    const isLimitOpts = !isEndOpts && limitOrOptions != null && typeof limitOrOptions === 'object';
    const opts = isEndOpts ? /** @type {any} */ (endOrOptions) : (isLimitOpts ? /** @type {any} */ (limitOrOptions) : {});
    let endAddr = null;
    let rawLimit = 200;
    if (isEndOpts) {
      endAddr = toBigIntAddr(opts.end ?? opts.fnEnd);
      rawLimit = opts.limit ?? 200;
    } else if (endOrOptions == null || typeof endOrOptions === 'bigint') {
      endAddr = endOrOptions ?? null;
      rawLimit = isLimitOpts ? (opts.limit ?? 200) : limitOrOptions;
    } else if (typeof endOrOptions === 'number') {
      rawLimit = endOrOptions;
    }
    if (endAddr == null && startAddr != null) {
      const range = this.functionRange(startAddr);
      if (range && range.end != null) endAddr = range.end;
    }
    const limit = queryLimit(rawLimit, 200);
    const includeSet = resolveIncludeSet((isEndOpts || isLimitOpts) ? opts.include : undefined);
    const budget = opts.budget || null;

    const wantsDirect = includeSet.has(EDGE_KINDS.DIRECT);
    const wantsTail = includeSet.has(EDGE_KINDS.TAIL);
    const wantsIndirectResolved = includeSet.has(EDGE_KINDS.INDIRECT_RESOLVED);
    const wantsAddrTaken = includeSet.has(EDGE_KINDS.ADDRESS_TAKEN);
    const wantsObjcSel = includeSet.has(EDGE_KINDS.OBJC_SELECTOR_NAME);
    const wantsVtableSlot = includeSet.has(EDGE_KINDS.VTABLE_SLOT);
    const wantsAnyCandidate = wantsAddrTaken || wantsObjcSel || wantsVtableSlot;
    const sourceCapped = wantsAnyCandidate || wantsIndirectResolved ? (this.callsCapped || this.refsCapped) : this.callsCapped;
    const sourceLabel = wantsAnyCandidate ? 'call-graph' : 'calls';

    if (startAddr == null || includeSet.size === 0) {
      const invalidInclude = (isEndOpts || isLimitOpts) && opts.include !== undefined && includeSet.size === 0;
      const reason = invalidInclude ? (this.queryIncompleteReason || 'invalid-edge-kind') : this.queryIncompleteReason;
      return completeness([], sourceCapped, sourceLabel, false, reason, false);
    }

    const belongsToCaller = (site, explicitFrom) => {
      if (explicitFrom != null) return explicitFrom === startAddr;
      if (site == null) return false;
      if (endAddr != null) return site >= startAddr && site < endAddr;
      const owner = this.functionStartOf(site);
      return owner != null ? owner === startAddr : site === startAddr;
    };

    const outMap = new Map(), events = this[nativeIndex] ? [] : null;
    let budgetExhausted = false;
    const recordOut = (to, site, kind, evidence, extra = null) => {
      if (to == null || !includeSet.has(kind)) return;
      if (to === startAddr && !isProvenEdgeKind(kind)) return;
      const proven = isProvenEdgeKind(kind);
      const key = events ? null : `${to.toString()}:${kind}`;
      const existing = outMap.get(key);
      if (existing) {
        existing.count++;
        if (site < existing.site) {
          existing.site = site;
          existing.evidence.site = site;
          existing.evidence.insnAddr = site;
        }
        return;
      }
      const entry = {
        from: startAddr,
        to,
        addr: to,
        site,
        count: 1,
        kind,
        edgeKind: kind,
        edgeKinds: [kind],
        confidence: proven ? 'proven' : 'candidate',
        candidate: !proven,
        evidence: { site, insnAddr: site, ...evidence },
        ...(extra || {}),
      };
      if (events) events.push(entry);
      else outMap.set(key,entry);
    };

    // An open-ended query for a known owner ends at the first unowned gap.
    // Keep raw ranges available to callers without an ownership index.
    const knownStart = endAddr == null && this.symbols?.functionCount > 0
      && this.functionStartOf(startAddr) === startAddr;
    let unownedGap = false;
    const outsideRange = (site) => {
      if (endAddr != null) return site >= endAddr;
      const owner = this.functionStartOf(site);
      if (owner != null) return owner !== startAddr;
      if (knownStart) unownedGap = true;
      return knownStart;
    };

    // 1. Direct / tail / inline indirect-resolved calls
    if (wantsDirect || wantsTail || wantsIndirectResolved) {
      let i = lowerBoundDirect(this.callFrom, startAddr, this[nativeIndex]);
      for (; i < this.callFrom.length; i++) {
        const fromSite = this.callFrom[i];
        if (outsideRange(fromSite)) break;
        if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
        const to = this.callTo[i];
        const kind = this._directEdgeKindAt(i);
        if (!kind || !includeSet.has(kind)) continue;
        const how = kind === EDGE_KINDS.TAIL
          ? 'tail-branch'
          : (kind === EDGE_KINDS.INDIRECT_RESOLVED ? 'indirect-resolved-call' : 'direct-call');
        recordOut(to, fromSite, kind, { how });
      }
    }

    // 2. Explicit indirectResolvedCalls
    if (!budgetExhausted && wantsIndirectResolved) {
      const useIdx = !opts.indirectResolvedCalls;
      const idx = useIdx ? this._indirectResolvedIndices(budget) : null;
      if (idx?.budgetExhausted) {
        budgetExhausted = true;
      }
      let resolvedList = opts.indirectResolvedCalls;
      if (useIdx) {
        if (idx && !idx.budgetExhausted) {
          const fromBucket = idx.byFrom.get(startAddr);
          resolvedList = idx.unowned.length
            ? (fromBucket ? fromBucket.concat(idx.unowned) : idx.unowned)
            : fromBucket;
        } else {
          resolvedList = null;
        }
      }
      if (!budgetExhausted && Array.isArray(resolvedList)) {
        for (const item of resolvedList) {
          if (!item) continue;
          if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
          const site = toBigIntAddr(item.site ?? item.insnAddr ?? item.addr);
          const from = toBigIntAddr(item.from ?? item.caller);
          if (!belongsToCaller(site, from)) continue;
          const to = toBigIntAddr(item.to ?? item.target ?? item.callee);
          recordOut(to, site ?? startAddr, EDGE_KINDS.INDIRECT_RESOLVED, { how: item.how || 'indirect-resolved' });
        }
      }
    }

    // 3. ObjC resolved calls (proven unique receiver vs candidate ambiguous override)
    if (!budgetExhausted && (wantsIndirectResolved || wantsObjcSel)) {
      const objcResolved = opts.objcResolvedCalls || opts.objcCalls || this.objcResolvedCalls;
      if (Array.isArray(objcResolved)) {
        for (const item of objcResolved) {
          if (!item) continue;
          if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
          const site = toBigIntAddr(item.site ?? item.insnAddr);
          const from = toBigIntAddr(item.from ?? item.caller);
          if (!belongsToCaller(site, from)) continue;
          const to = toBigIntAddr(item.to ?? item.target ?? item.imp);
          const hasExplicitNoOverride = item.subclassOverrides === false || (item.hierarchyComplete === true && item.overrideCount === 1);
          const hasUniqueReceiver = Boolean(item.receiverClass && item.selector && hasExplicitNoOverride && item.subclassOverrides !== true && (item.overrideCount == null || item.overrideCount <= 1));
          const kind = hasUniqueReceiver ? EDGE_KINDS.INDIRECT_RESOLVED : EDGE_KINDS.OBJC_SELECTOR_NAME;
          const how = hasUniqueReceiver ? 'objc-resolved-receiver' : 'objc-selector-ambiguous-override';
          recordOut(to, site ?? startAddr, kind, {
            how,
            receiverClass: item.receiverClass || null,
            selector: item.selector || null,
          }, item.selector ? { selector: item.selector } : null);
        }
      }
    }

    // 4. Vtable call sites (unique override proven vs polymorphic candidate)
    if (!budgetExhausted && (wantsIndirectResolved || wantsVtableSlot)) {
      const useVtIdx = !opts.vtableCallSites;
      const vtIdx = useVtIdx ? this._vtableCallSiteIndices(budget) : null;
      if (vtIdx?.budgetExhausted) {
        budgetExhausted = true;
      }
      let vtableCallSites = opts.vtableCallSites;
      if (useVtIdx) {
        if (vtIdx && !vtIdx.budgetExhausted) {
          const callerBucket = vtIdx.byCaller.get(startAddr);
          vtableCallSites = vtIdx.unowned.length
            ? (callerBucket ? callerBucket.concat(vtIdx.unowned) : vtIdx.unowned)
            : callerBucket;
        } else {
          vtableCallSites = null;
        }
      }
      const vtables = opts.vtables || this.vtables;
      const vtSlotMap = new Map();
      if (Array.isArray(vtables) && Array.isArray(vtableCallSites) && vtableCallSites.length > 0) {
        for (const vt of vtables) {
          const vtAddr = toBigIntAddr(vt?.addr ?? vt?.vtableAddr);
          if (vtAddr == null || !Array.isArray(vt.slots)) continue;
          for (let s = 0; s < vt.slots.length; s++) {
            const slotFn = toBigIntAddr(vt.slots[s]);
            if (slotFn != null) vtSlotMap.set(`${vtAddr}:${s}`, { target: slotFn, className: vt.className || null });
          }
        }
      }
      if (Array.isArray(vtableCallSites)) {
        for (const cs of vtableCallSites) {
          if (!cs) continue;
          if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
          const site = toBigIntAddr(cs.site ?? cs.addr);
          const from = toBigIntAddr(cs.caller ?? cs.from);
          if (!belongsToCaller(site, from)) continue;
          const csVt = toBigIntAddr(cs.vtableAddr ?? cs.vtable);
          const slotInfo = (csVt != null && cs.slotIndex != null) ? vtSlotMap.get(`${csVt}:${cs.slotIndex}`) : null;
          const to = toBigIntAddr(cs.target ?? cs.callee) ?? slotInfo?.target ?? null;
          if (to == null) continue;
          const isUniqueOverride = Boolean(
            (cs.uniqueOverride === true || (cs.hierarchyComplete === true && cs.overrideCount === 1))
            && cs.uniqueOverride !== false
            && cs.hierarchyComplete !== false
            && !cs.subclassOverrides
            && (cs.overrideCount == null || cs.overrideCount === 1)
          );
          const kind = isUniqueOverride ? EDGE_KINDS.INDIRECT_RESOLVED : EDGE_KINDS.VTABLE_SLOT;
          const how = isUniqueOverride ? 'vtable-unique-override' : 'vtable-blr-slot';
          recordOut(to, site ?? startAddr, kind, {
            how,
            vtableAddr: csVt,
            slotIndex: cs.slotIndex ?? null,
            className: cs.className ?? slotInfo?.className ?? null,
          }, { vtableAddr: csVt, slotIndex: cs.slotIndex ?? null, className: cs.className ?? slotInfo?.className ?? null });
        }
      }
    }

    // 5. Address-taken references from caller to target function starts (candidate)
    if (!budgetExhausted && wantsAddrTaken && this.refFrom.length > 0) {
      let i = lowerBoundDirect(this.refFrom, startAddr, this[nativeIndex]);
      for (; i < this.refFrom.length; i++) {
        const site = this.refFrom[i];
        if (outsideRange(site)) break;
        if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
        if (this.refKind[i] !== 0) continue;
        const to = this.refTo[i];
        if (this.functionStartOf(to) === to) {
          recordOut(to, site, EDGE_KINDS.ADDRESS_TAKEN, { how: 'address-taken-ref' });
        }
      }
    }

    const sorted = events ? this[nativeIndex].edges(events,false) : Array.from(outMap.values()).sort(cmpEdgeDeterministically);
    let queryLimited = false;
    let out = sorted;
    if (limit <= 0) {
      queryLimited = sorted.length > 0;
      out = [];
    } else if (sorted.length > limit) {
      queryLimited = true;
      out = sorted.slice(0, limit);
    }
    const reason = this.queryIncompleteReason || (unownedGap ? 'function-end-unproven' : null);
    return completeness(out, sourceCapped, sourceLabel, queryLimited, reason, budgetExhausted);
  }

  /**
   * Unified call-graph edge query API (`direction: 'in' | 'out'`).
   */
  /** @param {any} fnAddr @param {any} [opts] */
  edgesOf(fnAddr, { direction = 'in', include = PROVEN_EDGE_KINDS, limit = 200, budget = undefined, ...rest } = {}) {
    if (direction === 'out') {
      return this.calleesOf(fnAddr, { include, limit, budget, ...rest });
    }
    return this.callersOf(fnAddr, { include, limit, budget, ...rest });
  }

  callCountOf(target) {
    const targetAddr = toBigIntAddr(target);
    if (targetAddr == null) return 0;
    const order = this._callToOrder();
    if (order[nativeIndex]) {
      const counts=order[nativeIndex].state.targetCounts(order,false);
      if (counts) return counts.get(targetAddr) ?? 0;
    }
    const lo = lowerBound(this.callTo, order, targetAddr);
    if (lo >= order.length || this.callTo[order[lo]] !== targetAddr) return 0;
    return upperBound(this.callTo, order, targetAddr) - lo;
  }
  refSitesTo(addr, span = 1n, limit = 500) {
    limit = queryLimit(limit, 500);
    const targetAddr = toBigIntAddr(addr);
    if (targetAddr == null) {
      return completeness([], this.refsCapped, 'refs', false, this.queryIncompleteReason);
    }
    const order = this._refToOrder(), out = []; let i = lowerBound(this.refTo, order, targetAddr), queryLimited = false;
    const spanBig = typeof span === 'bigint' ? span : (Number.isSafeInteger(span) ? BigInt(span) : 1n);
    const hi = targetAddr + (spanBig > 0n ? spanBig : 1n);
    for (; i < order.length; i++) {
      const k = order[i]; if (this.refTo[k] >= hi) break;
      if (out.length >= limit) { queryLimited = true; break; }
      out.push({ site: this.refFrom[k], target: this.refTo[k], kind: this.refKind[k] });
    }
    return completeness(out, this.refsCapped, 'refs', queryLimited, this.queryIncompleteReason);
  }
  functionsReferencing(addr, span = 1n, limit = 200, includeSites = false) {
    limit = queryLimit(limit, 200);
    const targetAddr = toBigIntAddr(addr);
    if (targetAddr == null) {
      return completeness([], this.refsCapped, 'refs', false, this.queryIncompleteReason);
    }
    const order = this._refToOrder(), seen = new Map();
    const spanBig = typeof span === 'bigint' ? span : (Number.isSafeInteger(span) ? BigInt(span) : 1n);
    const hi = targetAddr + (spanBig > 0n ? spanBig : 1n);
    if (this[nativeIndex]) {
      const { rows, limited } = this[nativeIndex].referenceGroups(this,order,targetAddr,hi,limit,includeSites === true);
      return completeness(rows, this.refsCapped, 'refs', limited, this.queryIncompleteReason);
    }
    let i = lowerBound(this.refTo, order, targetAddr), queryLimited = false;
    for (; i < order.length; i++) {
      const k = order[i];
      if (this.refTo[k] >= hi) break;
      const site = this.refFrom[k], fn = this.functionStartOf(site);
      const key = fn != null ? fn.toString() : 's' + site.toString();
      if (!seen.has(key)) {
        if (seen.size >= limit) {
          queryLimited = true;
          if (seen.size === 0) break;
          continue;
        }
        seen.set(key, { addr: fn, site, kind: this.refKind[k], count: 0 });
      }
      const row = seen.get(key);
      // REG-REF-SITES (tests/wave2-auto-goals-rank.test.mjs): one label
      // can be used at many sites within a function. Keep the exact count
      // and a bounded sample on request without expanding the function list.
      if (includeSites === true && row.count > 0 && row.count < 16) {
        (row.sites ??= [row.site]).push(site);
      }
      row.count++;
    }
    return completeness(Array.from(seen.values()), this.refsCapped, 'refs', queryLimited, this.queryIncompleteReason);
  }
  collectStringsByFunction(strings, maxStrings = 100000, maxRefsPerStr = 16, maxPerFunc = 16) {
    if (!Array.isArray(strings) || strings.length === 0 || this.refTo.length === 0) return null;
    const refLimit = queryLimit(maxRefsPerStr, 16);
    if (refLimit <= 0) return null;
    const order = this._refToOrder();
    const orderLen = order.length;
    if (orderLen === 0) return null;
    const refTo = this.refTo;
    const refFrom = this.refFrom;
    const minRefTo = refTo[order[0]];
    const maxRefTo = refTo[order[orderLen - 1]];
    const map = new Map();
    const seen = new Set();
    const maxStrScan = Math.min(strings.length, maxStrings);
    for (let si = 0; si < maxStrScan; si++) {
      const st = strings[si];
      if (!st || st.addr == null || typeof st.text !== 'string' || st.text.length < 3) continue;
      const strAddr = toBigIntAddr(st.addr);
      if (strAddr == null || strAddr < minRefTo || strAddr > maxRefTo) continue;
      let i = lowerBound(refTo, order, strAddr);
      if (i >= orderLen || refTo[order[i]] !== strAddr) continue;
      if (i + 1 >= orderLen || refTo[order[i + 1]] !== strAddr) {
        const fn = this.functionStartOf(refFrom[order[i]]);
        if (typeof fn === 'bigint') {
          let list = map.get(fn);
          if (!list) {
            list = [];
            map.set(fn, list);
          }
          if (list.length < maxPerFunc) list.push(st.text);
        }
        continue;
      }
      seen.clear();
      for (; i < orderLen; i++) {
        const k = order[i];
        if (refTo[k] !== strAddr) break;
        const site = refFrom[k];
        const fn = this.functionStartOf(site);
        const key = fn != null ? fn : ('s' + site.toString());
        if (seen.has(key)) continue;
        seen.add(key);
        if (typeof fn === 'bigint') {
          let list = map.get(fn);
          if (!list) {
            list = [];
            map.set(fn, list);
          }
          if (list.length < maxPerFunc) list.push(st.text);
        }
        if (seen.size >= refLimit) break;
      }
    }
    return map.size > 0 ? map : null;
  }
  refsFrom(start, end, limit = 400) {
    limit = queryLimit(limit, 400);
    const startAddr = toBigIntAddr(start);
    const endAddr = end == null ? null : toBigIntAddr(end);
    if (startAddr == null || (end != null && endAddr == null)) {
      return completeness([], this.refsCapped, 'refs', false, this.queryIncompleteReason || 'invalid-reference-range');
    }
    const out = []; let i = lowerBoundDirect(this.refFrom, startAddr, this[nativeIndex]), queryLimited = false;
    for (; i < this.refFrom.length; i++) {
      const from = this.refFrom[i]; if (endAddr != null && from >= endAddr) break;
      if (out.length >= limit) { queryLimited = true; break; }
      out.push({ site: from, target: this.refTo[i], kind: this.refKind[i] });
    }
    return completeness(out, this.refsCapped, 'refs', queryLimited, this.queryIncompleteReason);
  }
  statsOf(start, end) {
    const stats = { total: 0, covered: true, arith: 0, mul: 0, div: 0, logic: 0, shift: 0, farith: 0, fmul: 0, fconv: 0, simd: 0, load: 0, store: 0, cmp: 0, condbr: 0, branch: 0, call: 0, indcall: 0, ret: 0, csel: 0, atomic: 0, movimm: 0, adrp: 0, trap: 0, other: 0, numeric: 0, memory: 0 };
    if (this.unsupported) { stats.covered = false; stats.unsupported = true; stats.incompleteReason = 'unsupported-program-analysis'; return stats; }
    const s = typeof start === 'bigint' ? start : BigInt(start);
    const lastAddr = end != null ? (typeof end === 'bigint' ? end : BigInt(end)) : s + 4n;
    if (lastAddr <= s) { stats.covered = false; return stats; }
    let span = null;
    const kr = this.kindRegions;
    if (kr.length === 1) {
      const k0 = kr[0];
      if (s >= k0.vmAddr && s < k0.vmEnd) span = k0;
    } else if (kr.length > 1) {
      for (let i = 0; i < kr.length; i++) {
        const k = kr[i];
        if (s >= k.vmAddr && s < k.vmEnd) { span = k; break; }
      }
    } else if (this.kinds && this.kinds.length) {
      const vmAddr = typeof this.vmAddr === 'bigint' ? this.vmAddr : BigInt(this.vmAddr || 0);
      const vmEnd = vmAddr + BigInt(this.words) * 4n;
      if (s >= vmAddr && s < vmEnd) {
        span = { vmAddr, vmEnd, words: this.words, kinds: this.kinds, kindsCovered: this.kindsCovered };
      }
    }
    if (!span || !span.kinds.length) { stats.covered = false; return stats; }
    const spanEnd = span.vmEnd;
    const boundedEnd=lastAddr>spanEnd?spanEnd:lastAddr;
    if(lastAddr>spanEnd)stats.covered=false;
    const first=Number((s-span.vmAddr)/4n);
    let last=Number((BigInt(boundedEnd)-BigInt(span.vmAddr)+3n)/4n);
    if(!(first>=0)){stats.covered=false;return stats;}
    const maxCovered = Math.min(span.kindsCovered, span.kinds.length);
    if(last>maxCovered){last=maxCovered;stats.covered=false;}
    if (this[nativeIndex]) return this[nativeIndex].countKinds(span.kinds,first,last,stats);
    for (let i = first; i < last; i++) {
      const k = span.kinds[i]; stats.total++;
      switch (k) {
        case KIND.ARITH: stats.arith++; break; case KIND.MUL: stats.mul++; break; case KIND.DIV: stats.div++; break;
        case KIND.LOGIC: stats.logic++; break; case KIND.SHIFT: stats.shift++; break; case KIND.FARITH: stats.farith++; break;
        case KIND.FMUL: stats.fmul++; break; case KIND.FCONV: stats.fconv++; break; case KIND.SIMD: stats.simd++; break;
        case KIND.LOAD: stats.load++; break; case KIND.STORE: stats.store++; break; case KIND.CMP: stats.cmp++; break;
        case KIND.CONDBR: stats.condbr++; break; case KIND.BRANCH: stats.branch++; break; case KIND.CALL: stats.call++; break;
        case KIND.INDCALL: stats.indcall++; break; case KIND.RET: stats.ret++; break; case KIND.CSEL: stats.csel++; break;
        case KIND.ATOMIC: stats.atomic++; break; case KIND.MOVIMM: stats.movimm++; break; case KIND.ADRP: stats.adrp++; break;
        case KIND.TRAP: stats.trap++; break; case KIND.OTHER: stats.other++; break; default: break;
      }
    }
    stats.numeric = stats.mul + stats.div + stats.fmul + stats.farith;
    stats.memory = stats.load + stats.store;
    return stats;
  }
  mostCalled(limit = 20) {
    limit = queryLimit(limit, 20);
    const counts = new Map();
    for (let i = 0; i < this.callTo.length; i++) { const key = this.callTo[i]; counts.set(key, (counts.get(key) || 0) + 1); }
    const out = []; for (const [addr, n] of counts) out.push({ addr, count: n });
    out.sort((a, b) => b.count - a.count);
    return completeness(out.slice(0, limit), this.callsCapped, 'calls', out.length > limit, this.queryIncompleteReason);
  }
}

export const EMPTY_PROGRAM = new ProgramIndex(null, null, null);
