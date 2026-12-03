/*
 * プログラム全体の索引 — 「誰が誰を呼び、誰が何を見ているか」。
 * 中身は型付き配列と二分探索。query arrayにはcomplete/capped metadataも付け、
 * edge cap到達時に「結果が無い」を「参照が無い」と誤解させない。
 */
import './words.js';

const Words = globalThis.Words;
export const KIND = Words.KIND;

function lowerBound(values, order, addr) {
  let lo = 0, hi = order.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[order[mid]] < addr) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function upperBound(values, order, addr) {
  let lo = 0, hi = order.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[order[mid]] <= addr) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function lowerBoundDirect(values, addr) {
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

function toBigIntAddr(addr) {
  if (typeof addr === 'bigint') return addr >= 0n ? addr : null;
  if (typeof addr === 'number') return Number.isSafeInteger(addr) && addr >= 0 ? BigInt(addr) : null;
  if (typeof addr === 'string') {
    const text = addr.trim();
    if (/^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(text)) {
      try {
        const v = BigInt(text);
        return v >= 0n ? v : null;
      } catch { return null; }
    }
  }
  return null;
}
export const PROGRAM_MERGE_LIMITS = Object.freeze({
  calls: 2_000_000,
  refs: 2_000_000,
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
export function mergeProgramScans(scans = [], options = {}) {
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
  let callFrom, callTo, refFrom, refTo, refKind;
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
    refFrom=new BigUint64Array(refCap); refTo=new BigUint64Array(refCap); refKind=new Uint8Array(refCap);
    for (const scan of ordered) {
      const nc=boundedCount(scan,'callCount',scan.callFrom,scan.callTo), ct=Math.min(nc,callCap-ci);
      if (ct>0) { callFrom.set(sliceView(scan.callFrom,ct),ci); callTo.set(sliceView(scan.callTo,ct),ci); ci+=ct; }
      const nr=boundedCount(scan,'refCount',scan.refFrom,scan.refTo,scan.refKind), rt=Math.min(nr,refCap-ri);
      if (rt>0) { refFrom.set(sliceView(scan.refFrom,rt),ri); refTo.set(sliceView(scan.refTo,rt),ri); refKind.set(sliceView(scan.refKind,rt),ri); ri+=rt; }
    }
  }
  const isSortedBigUint = (arr, len) => {
    for (let i = 1; i < len; i++) if (arr[i] < arr[i - 1]) return false;
    return true;
  };
  if (ci > 1 && !isSortedBigUint(callFrom, ci)) {
    const order = sortBigUint64Order(callFrom.subarray(0, ci));
    const sf = new BigUint64Array(ci), st = new BigUint64Array(ci);
    for (let i = 0; i < ci; i++) { sf[i] = callFrom[order[i]]; st[i] = callTo[order[i]]; }
    callFrom = sf; callTo = st;
  }
  if (ri > 1 && !isSortedBigUint(refFrom, ri)) {
    const order = sortBigUint64Order(refFrom.subarray(0, ri));
    const sf = new BigUint64Array(ri), st = new BigUint64Array(ri), sk = new Uint8Array(ri);
    for (let i = 0; i < ri; i++) { sf[i] = refFrom[order[i]]; st[i] = refTo[order[i]]; sk[i] = refKind[order[i]]; }
    refFrom = sf; refTo = st; refKind = sk;
  }
  if (callAvailable > callCap) reasons.push('global-call-edge-budget');
  if (refAvailable > refCap) reasons.push('global-reference-budget');

  const safeNonNegInt = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  };
  let remainingKinds=Math.max(0, kindWordsLimit), words=0, kindsCovered=0;
  const kindRegions=[];
  for (const scan of ordered) {
    const regionWords=safeNonNegInt(scan.words), src=scan.kinds || new Uint8Array(0);
    const sourceCovered=Math.min(safeNonNegInt(scan.kindsCovered ?? src.length),src.length,regionWords);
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

  const uniqueReasons=[...new Set(reasons.filter(Boolean))];
  const unsupported=ordered.length>0 && ordered.every((x)=>x.unsupported===true);
  const callsCapped=callAvailable>callCap || ordered.some((x)=>x.callsCapped);
  const refsCapped=refAvailable>refCap || ordered.some((x)=>x.refsCapped);
  const complete=!unsupported && uniqueReasons.length===0
    && (!expectedRegionsSpecified || expectedRegions.length===ordered.length);
  return {
    vmAddr: ordered.length ? BigInt(ordered[0].vmAddr ?? 0) : (expectedRegions[0]?.vmAddr ?? 0n),
    regions: expectedRegions,
    kindRegions,
    callFrom, callTo, callCount:ci,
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

function completeness(array, capped, source, queryLimited = false, unavailableReason = null) {
  const sourceCapped = !!capped;
  const locallyLimited = !!queryLimited;
  const unavailable = unavailableReason || null;
  Object.defineProperties(array, {
    complete: { value: !unavailable && !sourceCapped && !locallyLimited, enumerable: false, configurable: true },
    capped: { value: sourceCapped, enumerable: false, configurable: true },
    queryLimited: { value: locallyLimited, enumerable: false, configurable: true },
    unsupported: { value: unavailable === 'unsupported-program-analysis', enumerable: false, configurable: true },
    completenessSource: { value: source, enumerable: false, configurable: true },
    incompleteReason: {
      value: unavailable || (sourceCapped ? `${source}-source-capped` : (locallyLimited ? 'query-limit' : null)),
      enumerable: false, configurable: true,
    },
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
  constructor(scan, symbols, region) {
    const s = scan || {};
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
    const safeCount = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    };
    const singleKinds=s.kinds || new Uint8Array(0);
    this.kindRegions = Array.isArray(s.kindRegions) && s.kindRegions.length
      ? s.kindRegions.map((k) => {
          const vmAddr = BigInt(k.vmAddr ?? 0);
          const words = safeCount(k.words);
          const kinds = k.kinds || new Uint8Array(0);
          const covered = Math.min(safeCount(k.kindsCovered), kinds.length);
          return { regionId: k.regionId ?? null, vmAddr, words, vmEnd: vmAddr + BigInt(words) * 4n, kinds, kindsCovered: covered };
        })
      : (singleKinds.length || safeCount(s.words) ? (() => {
          const vmAddr = BigInt(s.vmAddr ?? region?.vmAddr ?? 0);
          const words = safeCount(s.words);
          const covered = Math.min(safeCount(s.kindsCovered), singleKinds.length);
          return [{ regionId: s.regionId ?? region?.id ?? null, vmAddr, words, vmEnd: vmAddr + BigInt(words) * 4n, kinds: singleKinds, kindsCovered: covered }];
        })() : []);
    this.kinds = this.kindRegions.length===1 ? this.kindRegions[0].kinds : singleKinds;
    this.kindsCovered = this.kindRegions.length ? this.kindRegions.reduce((n,k)=>n+k.kindsCovered,0) : Math.min(safeCount(s.kindsCovered), this.kinds.length);
    this.callsCapped = !!s.callsCapped;
    this.refsCapped = !!s.refsCapped;
    this.words = this.kindRegions.length ? this.kindRegions.reduce((n,k)=>n+k.words,0) : safeCount(s.words);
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
    this.objcMethods = s.objcMethods || null;
    this.selRefs = s.selRefs || null;
    this.vtables = s.vtables || null;
    this.vtableCallSites = s.vtableCallSites || null;
    this._byCallTo = null;
    this._byRefTo = null;
  }
  get callCount() { return this.callFrom.length; }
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
      this._byCallTo = sortBigUint64Order(this.callTo);
    }
    return this._byCallTo;
  }
  _refToOrder() {
    if (!this._byRefTo) {
      this._byRefTo = sortBigUint64Order(this.refTo);
    }
    return this._byRefTo;
  }
  functionStartOf(addr) {
    if (!this.symbols || !this.symbols.functionCount) return null;
    if (this.symbols.functionStartAt) return this.symbols.functionStartAt(addr);
    const fn = this.symbols.functionAt(addr);
    return fn && !(fn.end != null && addr >= fn.end) ? fn.start : null;
  }
  _regionFor(addr) {
    const bounds = this._regionBounds;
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
  callersOf(target, limit = 200) {
    limit = queryLimit(limit, 200);
    const targetAddr = toBigIntAddr(target);
    if (targetAddr == null) {
      return completeness([], this.callsCapped, 'calls', false, this.queryIncompleteReason);
    }
    const order = this._callToOrder(), seen = new Map();
    let i = lowerBound(this.callTo, order, targetAddr), queryLimited = false;
    for (; i < order.length; i++) {
      const k = order[i];
      if (this.callTo[k] !== targetAddr) break;
      const site = this.callFrom[k], caller = this.functionStartOf(site);
      const key = caller != null ? caller.toString() : 's' + site.toString();
      if (!seen.has(key)) {
        if (seen.size >= limit) { queryLimited = true; if (seen.size === 0) break; continue; }
        seen.set(key, { addr: caller, site, count: 0, edgeKind: 'direct' });
      }
      seen.get(key).count++;
    }
    return completeness(Array.from(seen.values()), this.callsCapped, 'calls', queryLimited, this.queryIncompleteReason);
  }

  indirectCallersOf(target, limit = 200, options = {}) {
    limit = queryLimit(limit, 200);
    const targetAddr = toBigIntAddr(target);
    const sourceCapped = this.refsCapped || this.callsCapped;
    if (targetAddr == null || limit <= 0) {
      return completeness([], sourceCapped, 'indirect-calls', false, this.queryIncompleteReason);
    }
    const opts = /** @type {any} */ (options && typeof options === 'object' ? options : {});
    const seen = new Map();
    let queryLimited = false;
    const record = (caller, site, edgeKind, extra = null) => {
      if (caller == null || caller === targetAddr) return;
      const key = caller.toString();
      const existing = seen.get(key);
      if (existing) {
        existing.count++;
        if (edgeKind && !existing.edgeKinds.includes(edgeKind)) existing.edgeKinds.push(edgeKind);
        return;
      }
      if (seen.size >= limit) {
        queryLimited = true;
        return;
      }
      const entry = {
        addr: caller,
        site,
        count: 1,
        edgeKind,
        edgeKinds: [edgeKind],
        candidate: edgeKind === 'objc-selector' || edgeKind === 'vtable',
      };
      if (extra) Object.assign(entry, extra);
      seen.set(key, entry);
    };

    const refOrder = this._refToOrder();
    const dataSlotRefs = [];

    // 1. Address-taken references (refKind === 0) & data-slot references
    if (refOrder.length > 0) {
      let i = lowerBound(this.refTo, refOrder, targetAddr);
      for (; i < refOrder.length; i++) {
        const k = refOrder[i];
        if (this.refTo[k] !== targetAddr) break;
        const site = this.refFrom[k];
        const rk = this.refKind[k];
        const caller = this.functionStartOf(site);
        if (caller != null) {
          if (rk === 0) record(caller, site, 'address-taken');
        } else if (rk === 0 || rk === 1 || rk === 2) {
          dataSlotRefs.push(site);
        }
      }
    }

    // 2. ObjC selector dispatch (objc_msgSend$sel stubs or selref + objc_msgSend*)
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
      const list = Array.isArray(objcMethods) ? objcMethods : (objcMethods instanceof Map ? Array.from(objcMethods.values()) : []);
      for (const item of list) {
        if (!item) continue;
        const imp = toBigIntAddr(item.imp ?? item.addr ?? item.address);
        if (imp === targetAddr && typeof (item.sel ?? item.selector) === 'string') {
          selectors.add(item.sel ?? item.selector);
        }
      }
    }

    if (selectors.size > 0) {
      const msgSendStubRe = /^_?objc_msgSend(?:Super2?)?\$(.+)$/;
      const msgSendRe = /^_?objc_msgSend(?:Super2?)?(?:_stret|_fpret|_fp2ret|_noarg|_debug|_fixup)*$/;
      const msgSendAddrs = new Set();
      if (typeof this.symbols?.nameAt === 'function') {
        for (let ci = 0; ci < this.callTo.length; ci++) {
          const calleeAddr = this.callTo[ci];
          const calleeName = this.symbols.nameAt(calleeAddr);
          if (!calleeName) continue;
          const stubMatch = msgSendStubRe.exec(calleeName);
          if (stubMatch && selectors.has(stubMatch[1])) {
            const site = this.callFrom[ci];
            record(this.functionStartOf(site), site, 'objc-selector', { selector: stubMatch[1] });
          } else if (msgSendRe.test(calleeName)) {
            msgSendAddrs.add(calleeAddr);
          }
        }
      }

      const selRefAddrs = [];
      const selRefs = opts.selRefs || this.selRefs;
      if (selRefs instanceof Map) {
        for (const sel of selectors) {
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

      if (selRefAddrs.length > 0 && refOrder.length > 0) {
        const callersCallingMsgSend = new Set();
        if (msgSendAddrs.size > 0) {
          for (let ci = 0; ci < this.callTo.length; ci++) {
            if (msgSendAddrs.has(this.callTo[ci])) {
              const fn = this.functionStartOf(this.callFrom[ci]);
              if (fn != null) callersCallingMsgSend.add(fn);
            }
          }
        }
        for (const { sel, addr: srAddr } of selRefAddrs) {
          let ri = lowerBound(this.refTo, refOrder, srAddr);
          for (; ri < refOrder.length; ri++) {
            const k = refOrder[ri];
            if (this.refTo[k] !== srAddr) break;
            const site = this.refFrom[k];
            const fn = this.functionStartOf(site);
            if (fn == null) continue;
            if (msgSendAddrs.size === 0 || callersCallingMsgSend.has(fn)) {
              record(fn, site, 'objc-selector', { selector: sel });
            }
          }
        }
      }
    }

    // 3. vtable dispatch (vtable owners / constructors + known blr slot callers)
    const vtableRefs = [];
    const vtables = opts.vtables || this.vtables;
    if (Array.isArray(vtables)) {
      for (const vt of vtables) {
        if (!vt) continue;
        const vtAddr = toBigIntAddr(vt.addr ?? vt.address);
        if (vtAddr == null) continue;
        const slots = Array.isArray(vt.slots) ? vt.slots : (Array.isArray(vt.methods) ? vt.methods : []);
        for (let idx = 0; idx < slots.length; idx++) {
          const slotTarget = toBigIntAddr(slots[idx]?.addr ?? slots[idx]?.address ?? slots[idx]);
          if (slotTarget === targetAddr) {
            vtableRefs.push({ vtableAddr: vtAddr, slotIndex: idx, slotOffset: idx * 8 });
          }
        }
      }
    }
    for (const slotAddr of dataSlotRefs) {
      vtableRefs.push({ vtableAddr: slotAddr, slotIndex: null, slotOffset: null });
    }
    if (vtableRefs.length > 0 && refOrder.length > 0) {
      for (const vr of vtableRefs) {
        let ri = lowerBound(this.refTo, refOrder, vr.vtableAddr);
        for (; ri < refOrder.length; ri++) {
          const k = refOrder[ri];
          if (this.refTo[k] !== vr.vtableAddr) break;
          const site = this.refFrom[k];
          const fn = this.functionStartOf(site);
          if (fn != null) {
            record(fn, site, 'vtable', { vtableAddr: vr.vtableAddr, slotIndex: vr.slotIndex });
          }
        }
      }
    }
    const vtableCallSites = opts.vtableCallSites || this.vtableCallSites;
    if (Array.isArray(vtableCallSites) && vtableRefs.length > 0) {
      const matchedSlots = new Set(vtableRefs.filter((v) => v.slotIndex != null).map((v) => `${v.vtableAddr}:${v.slotIndex}`));
      const matchedTargetAddrs = new Set([targetAddr]);
      for (const cs of vtableCallSites) {
        if (!cs) continue;
        const csTarget = toBigIntAddr(cs.target ?? cs.callee);
        const csVt = toBigIntAddr(cs.vtableAddr ?? cs.vtable);
        const slotHit = csVt != null && cs.slotIndex != null && matchedSlots.has(`${csVt}:${cs.slotIndex}`);
        if ((csTarget != null && matchedTargetAddrs.has(csTarget)) || slotHit) {
          const site = toBigIntAddr(cs.site ?? cs.addr);
          const fn = toBigIntAddr(cs.caller) ?? (site != null ? this.functionStartOf(site) : null);
          if (fn != null) record(fn, site ?? fn, 'vtable', { vtableAddr: csVt, slotIndex: cs.slotIndex ?? null });
        }
      }
    }

    return completeness(Array.from(seen.values()), sourceCapped, 'indirect-calls', queryLimited, this.queryIncompleteReason);
  }
  allCallersOf(target, limit = 200, options = {}) {
    limit = queryLimit(limit, 200);
    if (limit <= 0) {
      return completeness([], this.callsCapped || this.refsCapped, 'all-calls', false, this.queryIncompleteReason);
    }
    const direct = this.callersOf(target, limit);
    const indirect = this.indirectCallersOf(target, direct.length >= limit ? 1 : limit, options);
    const seen = new Map();
    let queryLimited = Boolean(direct.queryLimited || indirect.queryLimited);
    for (let i = 0; i < direct.length; i++) {
      const row = direct[i];
      const key = row.addr != null ? row.addr.toString() : 's' + String(row.site);
      seen.set(key, {
        ...row,
        edgeKind: row.edgeKind || 'direct',
        edgeKinds: [row.edgeKind || 'direct'],
        candidate: false,
      });
    }
    for (let i = 0; i < indirect.length; i++) {
      const row = indirect[i];
      const key = row.addr != null ? row.addr.toString() : 's' + String(row.site);
      const existing = seen.get(key);
      if (existing) {
        if (!row.candidate) existing.count += row.count || 1;
        const kinds = Array.isArray(row.edgeKinds) ? row.edgeKinds : (row.edgeKind ? [row.edgeKind] : []);
        for (const ek of kinds) {
          if (ek && !existing.edgeKinds.includes(ek)) existing.edgeKinds.push(ek);
        }
        continue;
      }
      if (seen.size >= limit) {
        queryLimited = true;
        continue;
      }
      seen.set(key, {
        ...row,
        edgeKinds: Array.isArray(row.edgeKinds) ? row.edgeKinds.slice() : (row.edgeKind ? [row.edgeKind] : []),
      });
    }
    const sourceCapped = Boolean(direct.capped || indirect.capped);
    return completeness(Array.from(seen.values()), sourceCapped, 'all-calls', queryLimited, this.queryIncompleteReason);
  }
  calleesOf(start, end, limit = 200) {
    limit = queryLimit(limit, 200);
    const out = new Map(); let i = lowerBoundDirect(this.callFrom, start), queryLimited = false;
    for (; i < this.callFrom.length; i++) {
      const from = this.callFrom[i]; if (end != null && from >= end) break;
      const to = this.callTo[i], key = to.toString();
      if (!out.has(key)) {
        if (out.size >= limit) { queryLimited = true; if (out.size === 0) break; continue; }
        out.set(key, { addr: to, site: from, count: 0 });
      }
      out.get(key).count++;
    }
    return completeness(Array.from(out.values()), this.callsCapped, 'calls', queryLimited, this.queryIncompleteReason);
  }
  callCountOf(target) {
    const targetAddr = toBigIntAddr(target);
    if (targetAddr == null) return 0;
    const order = this._callToOrder();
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
  functionsReferencing(addr, span = 1n, limit = 200) {
    limit = queryLimit(limit, 200);
    const targetAddr = toBigIntAddr(addr);
    if (targetAddr == null) {
      return completeness([], this.refsCapped, 'refs', false, this.queryIncompleteReason);
    }
    const order = this._refToOrder(), seen = new Map();
    let i = lowerBound(this.refTo, order, targetAddr), queryLimited = false;
    const spanBig = typeof span === 'bigint' ? span : (Number.isSafeInteger(span) ? BigInt(span) : 1n);
    const hi = targetAddr + (spanBig > 0n ? spanBig : 1n);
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
      seen.get(key).count++;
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
    const out = []; let i = lowerBoundDirect(this.refFrom, start), queryLimited = false;
    for (; i < this.refFrom.length; i++) {
      const from = this.refFrom[i]; if (end != null && from >= end) break;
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
    let last=Number((boundedEnd-span.vmAddr+3n)/4n);
    if(!(first>=0)){stats.covered=false;return stats;}
    const maxCovered = Math.min(span.kindsCovered, span.kinds.length);
    if(last>maxCovered){last=maxCovered;stats.covered=false;}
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
