import { ensureMachOMetadataBudget, markMachOMetadataPartial } from './macho-budget.js';
import { machoInstructionUnit } from './macho-instruction-unit.js';
import { BinaryImage, functionSeed } from './model.js';
import { chainedPointerReservedBitsReason } from './macho-chained-pointer.js';
import { authoritativeDyldSharedCacheBase } from '../apple/dyld-cache.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { Unzlib } from '../vendor/fflate.js';

const MAX_COMPRESSED_SYMBOL_POOL_BYTES = 16 * 1024 * 1024;
const COMPRESSED_SYMBOL_CHUNK_BYTES = 1024;

function isValidZlibHeader(bytes) {
  if (!bytes || bytes.length < 2) return false;
  const cmf = bytes[0];
  const flg = bytes[1];
  if ((cmf & 0x0f) !== 8 || (cmf >>> 4) > 7) return false;
  if ((flg & 0x20) !== 0) return false; // reject preset dictionary (FDICT)
  return (((cmf << 8) | flg) % 31) === 0;
}

function decompressChainedSymbolPool(compressed, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    return { bytes: null, reason: 'limit-exceeded' };
  }
  if (!isValidZlibHeader(compressed)) {
    return { bytes: null, reason: 'invalid-header' };
  }
  if (compressed.length < 8) {
    return { bytes: null, reason: 'malformed-stream' };
  }
  const chunks = [];
  let total = 0;
  let exceeded = false;
  let finished = false;
  try {
    const inflater = new Unzlib((chunk, final) => {
      if (exceeded) return;
      if (chunk && chunk.length > 0) {
        total += chunk.length;
        if (total > maxBytes) {
          exceeded = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      }
      if (final) finished = true;
    });
    for (let offset = 0; offset < compressed.length && !exceeded; offset += COMPRESSED_SYMBOL_CHUNK_BYTES) {
      const end = Math.min(offset + COMPRESSED_SYMBOL_CHUNK_BYTES, compressed.length);
      inflater.push(compressed.subarray(offset, end), end === compressed.length);
    }
  } catch {
    return { bytes: null, reason: 'malformed-stream' };
  }
  if (exceeded) {
    return { bytes: null, reason: 'limit-exceeded' };
  }
  if (!finished || total === 0) {
    return { bytes: null, reason: 'malformed-stream' };
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    chunks[i] = null;
    if (!chunk) continue;
    out.set(chunk, pos);
    pos += chunk.length;
  }
  chunks.length = 0;
  return { bytes: out, reason: null };
}

const CHAINED_POINTER_SITES = new WeakMap();
const CHAINED_POINTER_COVERAGE = new WeakMap();
const CHAINED_POINTER_REVISIONS = new WeakMap();
export const MACHO_POINTER_SITE_VIEW_VERSION = '1.1.0';
function advancePointerMetadata(image) {
  CHAINED_POINTER_REVISIONS.set(image, (CHAINED_POINTER_REVISIONS.get(image) ?? 0n) + 1n);
}
/** Version of the existing loader-owned fixup site/coverage projection. */
// REG-T3-SCOPED-SLICE (tests/macho-large-image-metadata.test.mjs):
// a damaged unwind table must not discard a known bind. Share the finalized
// site arrays and mappings without retaining the parser's symbols/functions.
export function scopedPointerProjection(image) {
  const { fileOffset, fileSize, format, bits, arch, endian, imageBase } = image;
  const owner = new BinaryImage(null, { fileOffset, fileSize, format, bits, arch, endian, imageBase });
  owner.sections = image.sections;
  owner.segments = image.segments;
  for (const table of [CHAINED_POINTER_SITES, CHAINED_POINTER_COVERAGE, CHAINED_POINTER_REVISIONS]) {
    if (table.has(image)) table.set(owner, table.get(image));
  }
  return { owner, complete:image.metadata?.chainedFixups?.bindingSitesComplete !== false,
    count:CHAINED_POINTER_SITES.get(image)?.count ?? 0 };
}

export function machOPointerMetadataRevision(image) {
  return (CHAINED_POINTER_REVISIONS.get(image) ?? 0n).toString();
}

const AUTH_KEY_NAMES = ['IA', 'IB', 'DA', 'DB'];
const META_FORMAT_MASK = 0x0f;
const META_BIND_BIT = 1 << 4;
const META_AUTH_BIT = 1 << 5;
const META_STRIDE8_BIT = 1 << 6;
const META_WIDTH8_BIT = 1 << 7;
const META_HAS_TARGET_BIT = 1 << 8;
const META_DUP_BIT = 1 << 9;
const META_SPECIAL_BIT = 1 << 10;
const META_NEXT_SHIFT = 11;
const META_NEXT_MASK = 0xfff;
const META_ORD_SHIFT = 23;
const META_ORD_SENTINEL = 0x1ff;

// REG-MACHO-SITE-HEAP (issue-4120-macho-chained-ptr32-rebase.test.mjs):
// a 160-byte limit cannot hold even the first 64-slot allocation. Charge
// each complete allocation before creating it, including replacement arrays
// while their predecessors are still alive. The five columns are 32 B/slot.
function allocateSiteStore(imgFileOffset, previous, budget) {
  const capacity = previous ? previous.capacity * 2 : 64;
  // Five column allocations and, on growth, five bulk copies. Restarts
  // repeat that work even though they release the previous pass's storage.
  if (!budget.take({ operations: previous ? 10 : 5, objects: 11, estimatedHeapBytes: capacity * 32 + 1536 }, 'chained-site-storage')) return null;
  const store = {
    imgFileOffset,
    count: previous?.count ?? 0,
    capacity,
    addresses: new BigUint64Array(capacity),
    sliceOffsets: new Uint32Array(capacity),
    raws: new BigUint64Array(capacity),
    targets: new BigUint64Array(capacity),
    packedMeta: new Uint32Array(capacity),
    duplicates: previous?.duplicates ?? null,
    specials: previous?.specials ?? null,
  };
  if (previous) {
    store.addresses.set(previous.addresses);
    store.sliceOffsets.set(previous.sliceOffsets);
    store.raws.set(previous.raws);
    store.targets.set(previous.targets);
    store.packedMeta.set(previous.packedMeta);
  }
  return store;
}

function binarySearchAddress(addresses, len, target) {
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = addresses[mid];
    if (v === target) return mid;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return -lo - 1; // encode insertion position for out-of-order starts
}

function lookupSiteIndex(store, address) {
  if (!store || store.count === 0) return -1;
  return binarySearchAddress(store.addresses, store.count, address);
}

function packSiteMeta(format, decoded, isSpecial) {
  const bind = decoded.bind === true;
  const auth = decoded.authenticated === true;
  const stride8 = decoded.stride === 8 ? META_STRIDE8_BIT : 0;
  const width8 = decoded.storageWidth === 8 ? META_WIDTH8_BIT : 0;
  const hasTarget = (!bind && decoded.target != null) ? META_HAS_TARGET_BIT : 0;
  const specialBit = isSpecial ? META_SPECIAL_BIT : 0;
  const nextPart = ((decoded.next & META_NEXT_MASK) << META_NEXT_SHIFT);
  const ord = (bind && decoded.ordinal >= 0 && decoded.ordinal < META_ORD_SENTINEL)
    ? decoded.ordinal : META_ORD_SENTINEL;
  return ((format & META_FORMAT_MASK)
    | (bind ? META_BIND_BIT : 0)
    | (auth ? META_AUTH_BIT : 0)
    | stride8
    | width8
    | hasTarget
    | specialBit
    | nextPart
    | (ord << META_ORD_SHIFT)) >>> 0;
}

function reconstructDecodedFromSoA(raw, targetVal, packed) {
  const format = packed & META_FORMAT_MASK;
  const bind = (packed & META_BIND_BIT) !== 0;
  const auth = (packed & META_AUTH_BIT) !== 0;
  const stride = (packed & META_STRIDE8_BIT) !== 0 ? 8 : 4;
  const storageWidth = (packed & META_WIDTH8_BIT) !== 0 ? 8 : 4;
  const hasTarget = (packed & META_HAS_TARGET_BIT) !== 0;
  const next = (packed >>> META_NEXT_SHIFT) & META_NEXT_MASK;
  const target = (!bind && hasTarget) ? targetVal : null;
  let ordinal = -1;
  let addend = 0n;
  let authentication = null;
  let authenticationKey;
  let discriminator;
  let addressDiversity;
  if (format === 3) {
    if (bind) {
      ordinal = Number(raw & 0xfffffn);
      addend = BigInt(Number((raw >> 20n) & 0x3fn));
    }
  } else if (format === 2 || format === 6) {
    if (bind) {
      ordinal = Number(raw & 0xffffffn);
      addend = BigInt(Number((raw >> 24n) & 0xffn));
    }
  } else if (format === 1 || format === 7 || format === 9 || format === 10 || format === 12) {
    if (bind) {
      const ordPacked = packed >>> META_ORD_SHIFT;
      ordinal = ordPacked < META_ORD_SENTINEL
        ? ordPacked
        : Number(raw & (format === 12 ? 0xffffffn : 0xffffn));
    }
    if (bind && !auth) {
      let a = Number((raw >> 32n) & 0x7ffffn);
      if (a & 0x40000) a -= 0x80000;
      addend = BigInt(a);
    }
    if (auth) {
      const keyIndex = Number((raw >> 49n) & 0x3n);
      const diversity = Number((raw >> 32n) & 0xffffn);
      const addrDiv = !!((raw >> 48n) & 1n);
      authentication = { diversity, addressDiversity: addrDiv, key: AUTH_KEY_NAMES[keyIndex] };
      authenticationKey = keyIndex;
      discriminator = diversity;
      addressDiversity = addrDiv;
    }
  }
  const out = { bind, ordinal, addend, next, stride, storageWidth, target, authenticated: auth, authentication };
  if (auth) {
    out.authenticationKey = authenticationKey;
    out.discriminator = discriminator;
    out.addressDiversity = addressDiversity;
  }
  return out;
}

function reconstructFullSiteFromSoA(store, idx) {
  const address = store.addresses[idx];
  const packed = store.packedMeta[idx];
  if ((packed & META_SPECIAL_BIT) !== 0 && store.specials) {
    const sp = store.specials.get(address);
    if (sp) return sp;
  }
  const sliceOff = BigInt(store.sliceOffsets[idx]);
  const raw = store.raws[idx];
  const decoded = reconstructDecodedFromSoA(raw, store.targets[idx], packed);
  return {
    address,
    fileOffset: store.imgFileOffset + sliceOff,
    sliceFileOffset: sliceOff,
    raw,
    pointerFormat: packed & META_FORMAT_MASK,
    decoded,
  };
}

function cloneSiteStore(src) {
  const n = src.count;
  const cap = Math.max(n, 1);
  const dup = src.duplicates
    ? new Map(Array.from(src.duplicates.entries(), ([k, arr]) => [k, [...arr]]))
    : null;
  const sp = src.specials ? new Map(src.specials) : null;
  return {
    imgFileOffset: src.imgFileOffset,
    count: n,
    capacity: cap,
    addresses: src.addresses.slice(0, cap),
    sliceOffsets: src.sliceOffsets.slice(0, cap),
    raws: src.raws.slice(0, cap),
    targets: src.targets.slice(0, cap),
    packedMeta: src.packedMeta.slice(0, cap),
    duplicates: dup,
    specials: sp,
  };
}

export function cloneChainedPointerMetadata(clone, producer) {
  if (!clone || !producer) return;
  const sites = CHAINED_POINTER_SITES.get(producer);
  if (sites) CHAINED_POINTER_SITES.set(clone, cloneSiteStore(sites));
  const coverage = CHAINED_POINTER_COVERAGE.get(producer);
  if (coverage) CHAINED_POINTER_COVERAGE.set(clone, Array.isArray(coverage) ? [...coverage] : coverage);
  const revision = CHAINED_POINTER_REVISIONS.get(producer);
  if (revision != null) CHAINED_POINTER_REVISIONS.set(clone, revision);
}
/** Read-only metadata description. A reconstructed encoded target is NOT proof
 * that AUT succeeds, that a memory load occurred, or that execution can call it.
 * Retained key/diversity fields are encoded metadata, not the runtime PAC key
 * or the final discriminator after storage-address blending.
 */
export function describeMachOPointerSite(image, rawValue, addressValue, reportFailure = true) {
  // REG-MACHO-POINTER-DIAGNOSTICS (tests/chained-imports-unwind-budget.test.mjs):
  // invalid words such as "garbage" have no site view. Record the failure
  // without retaining untrusted inputs or the source image.
  const raw = canonicalPointerScalar(rawValue), address = canonicalPointerScalar(addressValue);
  if (!image || raw == null || raw > 0xffffffffffffffffn || address == null || address > 0xffffffffffffffffn) {
    if (reportFailure) recordFallback('macho-pointer:invalid-input');
    return null;
  }
  const revision = machOPointerMetadataRevision(image);
  const store = CHAINED_POINTER_SITES.get(image);
  const idx = store ? lookupSiteIndex(store, address) : -1;
  const coverage = chainedPointerCoverageAt(image, address);
  const base = { schema: 'macho-pointer-site-view/v1', version: MACHO_POINTER_SITE_VIEW_VERSION, revision,
    storageAddress: address, rawValue: raw, coverage: coverage ? Object.freeze({ ...coverage }) : null,
    authority: 'loader-metadata-projection', authenticationVerified: false, executionTargetExact: false };
  if (idx >= 0) {
    const packed = store.packedMeta[idx];
    if ((packed & META_DUP_BIT) !== 0) {
      if (reportFailure) recordFallback('macho-pointer:ambiguous-recorded-site');
      return Object.freeze({ ...base, status: 'ambiguous-recorded-site', pointerFormat: null, decoded: null });
    }
    const storedRaw = store.raws[idx];
    if (storedRaw !== raw) {
      if (reportFailure) recordFallback('macho-pointer:stale-raw-word');
      return Object.freeze({ ...base, status: 'stale-raw-word', decoded: null });
    }
    const specialSite = (packed & META_SPECIAL_BIT) !== 0 ? store.specials?.get(address) ?? null : null;
    const pointerFormat = specialSite ? specialSite.pointerFormat : (packed & META_FORMAT_MASK);
    const decoded = specialSite ? specialSite.decoded : reconstructDecodedFromSoA(storedRaw, store.targets[idx], packed);
    return Object.freeze({ ...base, status: 'recorded-site', pointerFormat,
      decoded: decoded ? Object.freeze({ bind: decoded.bind === true, ordinal: decoded.ordinal ?? null,
        addend: decoded.addend ?? null, target: decoded.target ?? null, next: decoded.next ?? null,
        stride: decoded.stride ?? null,
        ...(decoded.coOpted === true ? { coOpted: true, coOptedValue: decoded.coOptedValue ?? null } : {}),
        authenticated: decoded.authenticated ?? null,
        authenticationKey: decoded.authenticationKey ?? null, discriminator: decoded.discriminator ?? null,
        addressDiversity: decoded.addressDiversity ?? null }) : null });
  }
  if (reportFailure && coverage && !coverage.complete) recordFallback('macho-pointer:incomplete-owned-page');
  return Object.freeze({ ...base, status: coverage && !coverage.complete ? 'incomplete-owned-page' : 'no-recorded-fixup',
    pointerFormat: null, decoded: null });
}


function rememberChainedPointerSite(image, address, fileOffset, raw, pointerFormat, decoded, budget) {
  let store = CHAINED_POINTER_SITES.get(image);
  const n = store?.count ?? 0;
  let index = n;
  if (n && address <= store.addresses[n - 1]) {
    const found = binarySearchAddress(store.addresses, n, address);
    if (found >= 0) {
      // Ambiguity is known even if the candidate snapshots do not fit.
      store.packedMeta[found] |= META_DUP_BIT;
      advancePointerMetadata(image);
      let candidates = store.duplicates?.get(address);
      if (!budget.take(candidates
        ? { objects: 3, estimatedHeapBytes: 640 }
        : { objects: 8, estimatedHeapBytes: 1664 }, 'chained-site-duplicate')) return null;
      if (!candidates) {
        candidates = [reconstructFullSiteFromSoA(store, found)];
        store.duplicates ||= new Map();
        store.duplicates.set(address, candidates);
      }
      candidates.push(snapshotSite(store, address, fileOffset, raw, pointerFormat, decoded));
      return true;
    }
    index = -found - 1;
    // Keep the normal ascending append O(1). Bound exceptional insertions
    // and move rows in place, avoiding all deferred sort/scratch allocations.
    if (!budget.take({ operations: n - index }, 'chained-site-insertion')) return null;
  }
  const special = decoded.coOpted === true || fileOffset > 0xffffffffn || fileOffset < 0n;
  if (special && !budget.take({ objects: 4, estimatedHeapBytes: 896 }, 'chained-site-special')) return null;
  if (!store || n === store.capacity) {
    store = allocateSiteStore(BigInt(image.fileOffset ?? 0), store, budget);
    if (!store) return null;
    CHAINED_POINTER_SITES.set(image, store);
  }
  if (index !== n) {
    store.addresses.copyWithin(index + 1, index, n);
    store.sliceOffsets.copyWithin(index + 1, index, n);
    store.raws.copyWithin(index + 1, index, n);
    store.targets.copyWithin(index + 1, index, n);
    store.packedMeta.copyWithin(index + 1, index, n);
  }
  store.addresses[index] = address;
  store.sliceOffsets[index] = special ? 0 : Number(fileOffset);
  store.raws[index] = raw;
  store.targets[index] = (!decoded.bind && decoded.target != null) ? decoded.target : 0n;
  store.packedMeta[index] = packSiteMeta(pointerFormat, decoded, special);
  if (special) {
    store.specials ||= new Map();
    store.specials.set(address, snapshotSite(store, address, fileOffset, raw, pointerFormat, decoded));
  }
  store.count = n + 1;
  advancePointerMetadata(image);
  return false;
}

function snapshotSite(store, address, sliceFileOffset, raw, pointerFormat, decoded) {
  return {
    address, fileOffset: store.imgFileOffset + sliceFileOffset, sliceFileOffset, raw, pointerFormat,
    decoded: { ...decoded, authentication: decoded.authentication ? { ...decoded.authentication } : null },
  };
}

/** Return immutable-value snapshots of parser-issued chained sites. */
export function chainedPointerSites(image) {
  const store = CHAINED_POINTER_SITES.get(image);
  if (!store || store.count === 0) return [];
  const out = [];
  const n = store.count;
  const imgOff = store.imgFileOffset;
  const addrs = store.addresses;
  const sliceOffs = store.sliceOffsets;
  const raws = store.raws;
  const targets = store.targets;
  const metas = store.packedMeta;
  for (let i = 0; i < n; i++) {
    const packed = metas[i];
    const addr = addrs[i];
    if ((packed & META_DUP_BIT) !== 0) {
      const candidates = store.duplicates?.get(addr);
      if (!candidates) continue;
      const candidateCount = candidates.length;
      for (let ci = 0; ci < candidateCount; ci++) {
        const site = candidates[ci];
        out.push({
          address: site.address,
          fileOffset: site.fileOffset,
          sliceFileOffset: site.sliceFileOffset,
          raw: site.raw,
          pointerFormat: site.pointerFormat,
          semantics: site.decoded.bind ? 'bind' : 'rebase',
          ordinal: site.decoded.bind ? site.decoded.ordinal : null,
          addend: site.decoded.addend,
          target: site.decoded.bind ? null : site.decoded.target,
          next: site.decoded.next,
          stride: site.decoded.stride,
          storageWidth: site.decoded.storageWidth,
          authenticated: site.decoded.authenticated === true,
          authentication: site.decoded.authentication ? { ...site.decoded.authentication } : null,
          ambiguous: candidateCount > 1,
          candidateIndex: ci,
          candidateCount,
        });
      }
      continue;
    }
    if ((packed & META_SPECIAL_BIT) !== 0 && store.specials) {
      const site = store.specials.get(addr);
      if (site) {
        out.push({
          address: site.address,
          fileOffset: site.fileOffset,
          sliceFileOffset: site.sliceFileOffset,
          raw: site.raw,
          pointerFormat: site.pointerFormat,
          semantics: site.decoded.bind ? 'bind' : 'rebase',
          ordinal: site.decoded.bind ? site.decoded.ordinal : null,
          addend: site.decoded.addend,
          target: site.decoded.bind ? null : site.decoded.target,
          next: site.decoded.next,
          stride: site.decoded.stride,
          storageWidth: site.decoded.storageWidth,
          authenticated: site.decoded.authenticated === true,
          authentication: site.decoded.authentication ? { ...site.decoded.authentication } : null,
          ambiguous: false,
          candidateIndex: 0,
          candidateCount: 1,
        });
        continue;
      }
    }
    const raw = raws[i];
    const sliceOff = BigInt(sliceOffs[i]);
    const decoded = reconstructDecodedFromSoA(raw, targets[i], packed);
    out.push({
      address: addr,
      fileOffset: imgOff + sliceOff,
      sliceFileOffset: sliceOff,
      raw,
      pointerFormat: packed & META_FORMAT_MASK,
      semantics: decoded.bind ? 'bind' : 'rebase',
      ordinal: decoded.bind ? decoded.ordinal : null,
      addend: decoded.addend,
      target: decoded.bind ? null : decoded.target,
      next: decoded.next,
      stride: decoded.stride,
      storageWidth: decoded.storageWidth,
      authenticated: decoded.authenticated === true,
      authentication: decoded.authentication ? { ...decoded.authentication } : null,
      ambiguous: false,
      candidateIndex: 0,
      candidateCount: 1,
    });
  }
  return out;
}

// Loader-owned chained-fixup coverage is retained as a normalized, sorted,
// non-overlapping interval set rather than one string-keyed object per declared
// page (#8867). Contiguous pages in the same completeness state coalesce into a
// single interval, so retained state and `chainedPointerCoverageAt` lookup scale
// with ownership *runs/segments*, not raw page count. Every interval stays
// conservative (`complete:false`) until its page is fully walked; a page may
// therefore be promoted independently without overstating a neighbour's state,
// and adjacent equal-state runs re-coalesce.
function coverageIntervals(image) {
  let list = CHAINED_POINTER_COVERAGE.get(image);
  if (!list) { list = []; CHAINED_POINTER_COVERAGE.set(image, list); }
  return list;
}

// Binary search: index of the last interval whose start < `address` (i.e. the
// candidate containing interval), or -1.
function coverageContainingIndex(list, address) {
  let low = 0;
  let high = list.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (list[mid].start <= address) { found = mid; low = mid + 1; }
    else high = mid - 1;
  }
  return found;
}

function coverageAssign(image, start, end, complete) {
  const from = BigInt(start);
  const to = BigInt(end);
  if (to <= from) return false;
  const list = coverageIntervals(image);
  // Rebuild the sorted list, replacing [from,to) with `complete` while preserving
  // the overhang of any partially-overlapping interval. Adjacent equal-state runs
  // are coalesced on write, so the retained list stays proportional to runs.
  const out = [];
  const push = (s, e, c) => {
    if (e <= s) return;
    const last = out[out.length - 1];
    if (last && last.complete === c && last.end === s) last.end = e;
    else out.push({ start: s, end: e, complete: c });
  };
  let wroteAssignment = false;
  for (const interval of list) {
    if (interval.end <= from) {
      push(interval.start, interval.end, interval.complete);
      continue;
    }
    if (interval.start >= to) {
      if (!wroteAssignment) { push(from, to, complete); wroteAssignment = true; }
      push(interval.start, interval.end, interval.complete);
      continue;
    }
    if (interval.start < from) push(interval.start, from, interval.complete);
    if (!wroteAssignment) { push(from, to, complete); wroteAssignment = true; }
    if (interval.end > to) push(to, interval.end, interval.complete);
  }
  if (!wroteAssignment) push(from, to, complete);
  const changed = out.length !== list.length
    || out.some((interval, index) => !list[index]
      || list[index].start !== interval.start
      || list[index].end !== interval.end
      || list[index].complete !== interval.complete);
  CHAINED_POINTER_COVERAGE.set(image, out);
  return changed;
}

function rememberChainedPointerCoverage(image, start, end) {
  // Re-observing a declared page starts conservatively. Only a full successful
  // walk may promote a page's ownership range to complete.
  if (coverageAssign(image, start, end, false)) advancePointerMetadata(image);
}

function markChainedPointerCoverageComplete(image, start, end) {
  if (coverageAssign(image, start, end, true)) advancePointerMetadata(image);
}

function chainedPointerCoverageAt(image, address) {
  if (address == null) return null;
  const target = BigInt(address);
  const list = CHAINED_POINTER_COVERAGE.get(image);
  if (!list || !list.length) return null;
  const index = coverageContainingIndex(list, target);
  if (index < 0) return null;
  const interval = list[index];
  if (target < interval.start || target >= interval.end) return null;
  return interval;
}

// Pointer-authority inputs must be parser-grade primitives (#5189): BigInt()
// launders arrays and toString()-coercible objects into canonical VAs, which
// then alias real sections, segments and chained-fixup sites.
function canonicalPointerScalar(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && value === value.trim() && /^(?:0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(value)) {
    try { return BigInt(value); } catch { return null; }
  }
  return null;
}

export function resolveMachOPointer(image, rawValue, options = {}) {
  const raw = canonicalPointerScalar(rawValue);
  const address = options.address == null ? null : canonicalPointerScalar(options.address);
  if (!image || raw == null || raw > 0xffffffffffffffffn
      || (options.address != null && (address == null || address > 0xffffffffffffffffn))) {
    recordFallback('macho-pointer:invalid-input');
    return null;
  }
  // REG-T3-ZERO-WORD (tests/chained-imports-unwind-budget.test.mjs):
  // zero at the NSString bind (BASE+0x4100) is stale. Check the site
  // and page before accepting an ordinary null, including in batches.
  if (address != null) {
    const store = CHAINED_POINTER_SITES.get(image);
    const idx = store ? lookupSiteIndex(store, address) : -1;
    if (idx >= 0) {
      const packed = store.packedMeta[idx];
      // REG-MACHO-POINTER-DIAGNOSTICS: ordinal 2 at a recorded ordinal 1
      // is stale. A matching bind legitimately has no in-image target.
      if ((packed & META_DUP_BIT) !== 0) { recordFallback('macho-pointer:ambiguous-recorded-site'); return null; }
      if (store.raws[idx] !== raw) { recordFallback('macho-pointer:stale-raw-word'); return null; }
      if (raw === 0n || (packed & META_BIND_BIT) !== 0 || (packed & META_HAS_TARGET_BIT) === 0) return null;
      const target = store.targets[idx];
      if (image.sectionAt?.(target) || image.segmentAt?.(target)) return target;
      recordFallback('macho-pointer:unmapped-target');
      return null;
    }
  }

  // A declared chained page remains loader-owned even when malformed input,
  // unsupported encoding or a metadata budget prevents the exact chain site
  // from being recovered. In that state the encoded word must never be
  // reinterpreted as an ordinary absolute VA merely because its numeric value
  // happens to map into this image.
  const coverage = chainedPointerCoverageAt(image, address);
  if (coverage && !coverage.complete) { recordFallback('macho-pointer:incomplete-owned-page'); return null; }
  if (raw === 0n) return null;

  // A metadata field that is defined by Swift as an absolute pointer may also
  // contain an ordinary materialized VA rather than a chained fixup. Accept it
  // only when the loader can prove that the value belongs to this image.
  return image.sectionAt?.(raw) || image.segmentAt?.(raw) ? raw : null;
}

const CHAINED_IMPORT_NAMES = new WeakMap(); // image -> Map(storage address -> name)
/** Name of the imported symbol that the loader writes at `address`, or null.
 * REG-SWIFT-EXTERNAL-PROTOCOL (tests/swift-metadata-coverage.test.mjs): such a
 * pointer has no target inside this image, so resolveMachOPointer returns null.
 * That null also stands for a damaged pointer. Only an exact, recorded bind to
 * a parsed import, without an addend, is named here.
 */
export function machOPointerImport(image, rawValue, options = {}) {
  if (!image || options.address == null) return null;
  // REG-T3-POINTER-ENTRY (tests/chained-imports-unwind-budget.test.mjs):
  // report a stale bind on import-only reads, once if numeric lookup ran first.
  const site = describeMachOPointerSite(image, rawValue, options.address, !options.afterNumeric);
  if (site?.status !== 'recorded-site' || site.decoded?.bind !== true || BigInt(site.decoded.addend ?? 0) !== 0n) return null;
  // Loading merges an import into its symbol-table row, so its ordinal in the
  // chained table can be gone. The recorded storage address stays.
  let names = CHAINED_IMPORT_NAMES.get(image);
  if (!names) {
    names = new Map();
    for (const imp of image.imports || []) for (const bound of imp.sites || []) {
      if (bound.kind !== 'chained-bind') continue;
      names.set(bound.address, names.has(bound.address) && names.get(bound.address) !== imp.name ? null : imp.name);
    }
    CHAINED_IMPORT_NAMES.set(image, names);
  }
  return names.get(site.storageAddress) || null;
}

export function parseChainedImports(r,dc,image,sharedBudget=null){
  const budget=ensureMachOMetadataBudget(image,sharedBudget);
  if (!dc?.size || dc.offset + dc.size > r.length || dc.size < 28) {
    image.metadata.chainedFixups = { complete:false, symbolsComplete:false, importsComplete:false, bindingSitesComplete:false, partialReason:'invalid-or-truncated-payload' };
    image.warnings.push('chained-fixups payload is missing or truncated; results are partial');
    return null;
  }
  const base = dc.offset;
  const version = r.u32(base);
  const startsOffset = r.u32(base + 4);
  const importsOffset = r.u32(base + 8);
  const symbolsOffset = r.u32(base + 12);
  const importsCount = r.u32(base + 16);
  const importsFormat = r.u32(base + 20);
  const symbolsFormat = r.u32(base + 24);
  /** @type {any} */
  const status = image.metadata.chainedFixups = { version, startsOffset, importsCount, importsFormat, symbolsFormat, complete:true, symbolsComplete:true, importsComplete:true };
  if (version !== 0) {
    status.complete=false; status.importsComplete=false; status.importsPartialReason='unsupported-version';
    image.warnings.push(`chained-fixups version ${version} is not supported; results are partial`);
    return null;
  }
  if (symbolsFormat !== 0 && symbolsFormat !== 1) {
    image.metadata.chainedFixups.complete = false;
    image.metadata.chainedFixups.symbolsComplete = false;
    image.metadata.chainedFixups.importsComplete = false;
    image.metadata.chainedFixups.bindingSitesComplete = false;
    image.metadata.chainedFixups.partialReason = 'unknown-symbol-pool-format';
    budget.warn(`chained-fixups symbol pool format ${symbolsFormat} is not supported; results are partial`);
    return null;
  }
  const importsBase = base + importsOffset;
  const stringsBase = base + symbolsOffset;
  const entrySize = importsFormat === 1 ? 4 : importsFormat === 2 ? 8 : importsFormat === 3 ? 16 : 0;
  if (!entrySize) { status.complete=false; status.importsComplete=false; status.importsPartialReason='unsupported-import-format'; image.warnings.push(`unknown chained import format ${importsFormat}`); return null; }
  if (importsOffset >= dc.size || symbolsOffset >= dc.size || importsBase + importsCount * entrySize > base + dc.size) { status.complete=false; status.importsComplete=false; status.importsPartialReason='truncated-import-table'; image.warnings.push('chained imports are truncated'); return null; }
  let poolBytes = null;
  if (symbolsFormat === 1) {
    const compressedEnd = base + dc.size;
    const compressedLen = compressedEnd - stringsBase;
    const readerLength = (typeof r.length === 'bigint' || (typeof r.length === 'number' && Number.isFinite(r.length)))
      ? BigInt(r.length)
      : null;
    if (!Number.isSafeInteger(compressedLen) || compressedLen <= 0 || (readerLength !== null && BigInt(compressedEnd) > readerLength)) {
      status.complete = false; status.symbolsComplete = false; status.importsComplete = false; status.bindingSitesComplete = false;
      status.partialReason = 'compressed-symbol-pool';
      budget.warn('chained-fixups compressed symbol pool range is invalid or truncated; results are partial');
      return null;
    }
    if (!budget.take({ inputBytes: compressedLen }, 'chained-import-compressed-pool')) {
      status.complete = false; status.symbolsComplete = false; status.importsComplete = false; status.bindingSitesComplete = false;
      status.partialReason = 'compressed-symbol-pool';
      budget.warn('chained-fixups compressed symbol pool exceeded metadata input budget; results are partial');
      return null;
    }
    const maxDecompressedBytes = Math.min(MAX_COMPRESSED_SYMBOL_POOL_BYTES, budget.remaining('estimatedHeapBytes'));
    if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes <= 0) {
      status.complete = false; status.symbolsComplete = false; status.importsComplete = false; status.bindingSitesComplete = false;
      status.partialReason = 'compressed-symbol-pool';
      budget.warn('chained-fixups compressed symbol pool exceeded metadata heap budget before decompression; results are partial');
      return null;
    }
    const compressed = typeof r.slice === 'function'
      ? r.slice(stringsBase, compressedLen)
      : (r.bytes instanceof Uint8Array
        ? r.bytes.subarray(stringsBase, compressedEnd)
        : (() => {
            const tmp = new Uint8Array(compressedLen);
            for (let j = 0; j < compressedLen; j++) tmp[j] = r.u8(stringsBase + j);
            return tmp;
          })());
    const decompressed = decompressChainedSymbolPool(compressed, maxDecompressedBytes);
    if (!decompressed.bytes) {
      status.complete = false; status.symbolsComplete = false; status.importsComplete = false; status.bindingSitesComplete = false;
      status.partialReason = 'compressed-symbol-pool';
      const detail = decompressed.reason === 'limit-exceeded'
        ? `exceeded decompressed size limit (${maxDecompressedBytes} bytes)`
        : `failed validation (${decompressed.reason})`;
      budget.warn(`chained-fixups compressed symbol pool ${detail}; results are partial`);
      return null;
    }
    if (!budget.take({ estimatedHeapBytes: decompressed.bytes.byteLength }, 'chained-import-compressed-pool')) {
      status.complete = false; status.symbolsComplete = false; status.importsComplete = false; status.bindingSitesComplete = false;
      status.partialReason = 'compressed-symbol-pool';
      budget.warn('chained-fixups compressed symbol pool exceeded metadata heap budget; results are partial');
      return null;
    }
    poolBytes = decompressed.bytes;
  }
  const poolDecoder = poolBytes ? new TextDecoder() : null;
  const parsed = [];
  for(let i=0;i<importsCount;i++){
    if(!budget.take({inputBytes:entrySize,records:1,objects:1,operations:2,estimatedHeapBytes:224},'chained-import-record')){status.complete=false;status.importsComplete=false;status.importsPartialReason='metadata-budget';break;}
    const p = importsBase + i * entrySize;
    let ordinal, weak, nameOffset, addend = 0n;
    if (importsFormat === 1 || importsFormat === 2) {
      const raw = r.u32(p);
      ordinal = decodeChainedImportOrdinal(raw & 0xff, 8);
      weak = !!((raw >>> 8) & 1);
      nameOffset = raw >>> 9;
      if (importsFormat === 2) addend = BigInt(r.i32(p + 4));
    } else {
      const raw = r.u32(p);
      ordinal = decodeChainedImportOrdinal(raw & 0xffff, 16);
      weak = !!((raw >>> 16) & 1);
      nameOffset = r.u32(p + 4);
      addend = r.u64(p + 8);
    }
    let name = '';
    if (poolBytes) {
      if (nameOffset < 0 || nameOffset >= poolBytes.length) {
        status.complete = false; status.importsComplete = false; status.importsPartialReason ||= 'invalid-name-offset'; continue;
      }
      const maxNameScan = Math.min(poolBytes.length - nameOffset, budget.remaining('inputBytes'), budget.remaining('stringBytes') * 2 + 1);
      const nul = maxNameScan > 0 ? poolBytes.indexOf(0, nameOffset) : -1;
      const inRange = nul >= 0 && nul < nameOffset + maxNameScan;
      if (!inRange) {
        if (maxNameScan > 0) budget.take({ inputBytes: maxNameScan }, 'chained-import-name-scan');
        if (nameOffset + maxNameScan < poolBytes.length || budget.stopped) {
          if (!budget.stopped) {
            if (budget.remaining('inputBytes') === 0) budget.take({ inputBytes: 1 }, 'chained-import-name-scan');
            else budget.take({ stringBytes: budget.remaining('stringBytes') + 1 }, 'chained-import-name');
          }
          status.complete = false; status.importsComplete = false; status.importsPartialReason = 'metadata-budget';
          break;
        }
        status.complete = false; status.importsComplete = false; status.importsPartialReason ||= 'non-terminated-import-name';
        continue;
      }
      const rawLen = nul - nameOffset;
      if (!budget.take({ inputBytes: rawLen + 1 }, 'chained-import-name-scan')) {
        status.complete = false; status.importsComplete = false; status.importsPartialReason = 'metadata-budget';
        break;
      }
      name = poolDecoder.decode(poolBytes.subarray(nameOffset, nul));
    } else {
      const strp = stringsBase + nameOffset;
      const poolEnd = base + dc.size;
      if (strp < base || strp >= poolEnd) { status.complete=false;status.importsComplete=false;status.importsPartialReason ||= 'invalid-name-offset';continue; }
      const maxNameScan = Math.min(poolEnd - strp, budget.remaining('inputBytes'), budget.remaining('stringBytes') * 2 + 1);
      let nul = -1; if (maxNameScan > 0) { if (typeof r.findZero === 'function') nul = r.findZero(strp, strp + maxNameScan); else if (typeof r.u8 === 'function') { for (let j = 0; j < maxNameScan; j++) { if (r.u8(strp + j) === 0) { nul = strp + j; break; } } } else if (r.bytes instanceof Uint8Array) { const idx = r.bytes.indexOf(0, strp); nul = (idx >= 0 && idx < strp + maxNameScan) ? idx : -1; } }
      if (nul < 0) {
        if (maxNameScan > 0) budget.take({ inputBytes: maxNameScan }, 'chained-import-name-scan');
        if (strp + maxNameScan < poolEnd || budget.stopped) {
          if (!budget.stopped) {
            if (budget.remaining('inputBytes') === 0) budget.take({ inputBytes: 1 }, 'chained-import-name-scan');
            else budget.take({ stringBytes: budget.remaining('stringBytes') + 1 }, 'chained-import-name');
          }
          status.complete = false; status.importsComplete = false; status.importsPartialReason = 'metadata-budget';
          break;
        }
        status.complete = false; status.importsComplete = false; status.importsPartialReason ||= 'non-terminated-import-name';
        continue;
      }
      const rawLen = nul - strp;
      if (!budget.take({ inputBytes: rawLen + 1 }, 'chained-import-name-scan')) {
        status.complete = false; status.importsComplete = false; status.importsPartialReason = 'metadata-budget';
        break;
      }
      name = typeof r.decodeString === 'function' ? r.decodeString(strp, nul) : (typeof r.cstring === 'function' ? r.cstring(strp, rawLen + 1) : (typeof r.u8 === 'function' ? (() => { const bytes = new Uint8Array(rawLen); for (let j = 0; j < rawLen; j++) bytes[j] = r.u8(strp + j); return new TextDecoder().decode(bytes); })() : ''));
    }
    if (!name) { status.complete=false;status.importsComplete=false;status.importsPartialReason ||= 'invalid-import-name';continue; }
    if(!budget.take({stringBytes:name.length*2,estimatedHeapBytes:name.length*2+32},'chained-import-name')){status.complete=false;status.importsComplete=false;status.importsPartialReason='metadata-budget';break;}
    // A positive library ordinal is a 1-based index into the dependent dylib
    // list; an ordinal beyond it references no library, so publishing it as
    // canonical import metadata would launder a malformed reference (#5532).
    const libraryCount = Array.isArray(image.libraries) ? image.libraries.length : 0;
    if (ordinal < -3) {
      status.complete = false; status.importsComplete = false;
      status.importsPartialReason ||= 'invalid-dylib-ordinal';
      budget.warn(`chained-fixups import ordinal ${ordinal} is an invalid negative library ordinal`);
      continue;
    }
    if (ordinal > 0 && ordinal > libraryCount) {
      status.complete = false; status.importsComplete = false;
      status.importsPartialReason ||= 'dylib-ordinal-out-of-range';
      budget.warn(`chained-fixups import ordinal ${ordinal} exceeds dependency count ${libraryCount}`);
      continue;
    }
    const imp = { name, library: dylibForOrdinal(image, ordinal), ordinal, weak, addend, source: 'chained-fixups', sites: [], chainedIndex: i };
    image.imports.push(imp);
    parsed[i] = imp;
  }
  return parsed;
}

// REG-MACHO-CACHE-CUT (tests/chained-imports-unwind-budget.test.mjs).
// With 36 KiB cached the walk can stop before declaring the final segment.
// Keep recorded sites, but never accept a mapped raw word as proof for a gap.
export function interruptChainedBindingSites(image, segments, progress = {}) {
  const status = image.metadata.chainedFixups ||= {};
  status.complete = status.bindingSitesComplete = false;
  status.bindingSitesPartialReason = 'source-cache-budget';
  status.bindingSiteFailures = (status.bindingSiteFailures || 0) + 1;
  // REG-T3-CHAIN-PREFIX (tests/chained-imports-unwind-budget.test.mjs):
  // a later page miss leaves finished pages and zero starts authoritative.
  progress.flush?.();
  markUnvisitedSegments(image, segments, progress);
}

function markUnvisitedSegments(image, segments, progress) {
  for (let i = progress.next ?? 0; i < segments.length; i++) {
    if (progress.starts?.[i] === 0) continue;
    const segment = segments[i];
    if (!segment) continue;
    const start = BigInt(segment.address ?? 0), size = BigInt(segment.size ?? 0);
    if (size > 0n) rememberChainedPointerCoverage(image, start, start + size);
  }
}

export function parseChainedBindingSites(r,dc,image,imports,segments=image.segments||[],sharedBudget=null){
  const progress = dc?.bindingProgress ?? {};
  const internalIdentity = sharedBudget?.__machoResidentIdentity ?? null;
  const budget=ensureMachOMetadataBudget(image,sharedBudget);
  const base = dc?.offset;
  const payloadEnd = Number.isSafeInteger(base) && Number.isSafeInteger(dc?.size) ? base + dc.size : -1;
  image.metadata.chainedFixups ||= {};
  const status = image.metadata.chainedFixups;
  status.bindingSitesComplete = status.bindingSitesComplete !== false;
  status.bindingSiteReasons ||= [];
  status.pointerFormat ??= null;
  status.pointerFormatsBySegment ||= {};
  const importList = Array.isArray(imports) ? imports : [];
  let decoded = 0;
  let failureEpoch = 0;
  const seenReasons = new Set(status.bindingSiteReasons);
  const seenWarnings = new Set(image.warnings || []);
  const maxReasons = Math.max(1, budget.limits?.warnings ?? 2048);
  const fail = (message) => {
    // REG-MACHO-CHAIN-FAILURE (tests/chained-imports-unwind-budget.test.mjs):
    // an invalid bind ordinal must survive warning deduplication and summary projection.
    if (failureEpoch === 0) markMachOMetadataPartial(image, 'chained-fixups:bindings-incomplete');
    failureEpoch++;
    status.bindingSiteFailures = (status.bindingSiteFailures || 0) + 1;
    status.complete = false;
    status.bindingSitesComplete = false;
    if (!seenReasons.has(message) && status.bindingSiteReasons.length < maxReasons) {
      seenReasons.add(message);
      status.bindingSiteReasons.push(message);
    }
    const warning = `chained-fixups: ${message}`;
    if (!seenWarnings.has(warning)) {
      seenWarnings.add(warning);
      if (!budget.warn(warning) && budget.stopped && image.warnings && image.warnings.length < (budget.limits?.warnings ?? 2048) && budget.used.warnings < (budget.limits?.warnings ?? 2048)) {
        image.warnings.push(warning);
        budget.used.warnings++;
      }
    }
  };
  const markUnvisited = () => markUnvisitedSegments(image, segments, progress);
  if (!Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(dc?.size) || dc.size < 28 || !Number.isSafeInteger(payloadEnd) || payloadEnd > r.length) {
    markUnvisited();
    fail('chained-fixups payload is missing or truncated');
    status.bindingSites = decoded;
    return status;
  }
  if (r.u32(base) !== 0) {
    markUnvisited();
    fail(`chained-fixups version ${r.u32(base)} is not supported`);
    status.bindingSites = decoded;
    return status;
  }
  if (status.importsComplete === false || !Array.isArray(imports)) {
    fail('chained import table is incomplete; binding-site coverage cannot be complete');
  }
  const startsOffset = r.u32(base + 4);
  if (!startsOffset || base + startsOffset + 4 > payloadEnd) {
    markUnvisited();
    fail('starts-in-image header is missing or truncated');
    status.bindingSites = decoded;
    return status;
  }
  const startsBase = base + startsOffset;
  const segCount = r.u32(startsBase);
  if (segCount > 4096 || startsBase + 4 + segCount * 4 > payloadEnd) {
    markUnvisited();
    fail('segment starts table is truncated or unreasonable');
    status.bindingSites = decoded;
    return status;
  }
  if (segCount !== segments.length) {
    fail(`segment count ${segCount} does not match Mach-O load-command segment count ${segments.length}`);
    // If the starts table omits load-command segments, no page-level ownership
    // proof exists for those omitted segments. Keep the uncertainty scoped to
    // those segments instead of globally disabling ordinary pointer recovery.
    for (let i = segCount; i < segments.length; i++) {
      const missing = segments[i];
      if (!missing) continue;
      const start = BigInt(missing.address ?? 0);
      const size = BigInt(missing.size ?? 0);
      if (size > 0n) rememberChainedPointerCoverage(image, start, start + size);
    }
  }
  const count = Math.min(segCount, segments.length);
  progress.starts = [];
  for (let i = 0; i < count; i++) progress.starts.push(r.u32(startsBase + 4 + i * 4));
  for (let segIndex = 0; segIndex < count; segIndex++) {
    progress.next = segIndex;
    const rel = progress.starts[segIndex];
    if (!rel) continue;
    const seg = segments[segIndex];
    const segAddress = BigInt(seg?.address ?? 0);
    const segSize = BigInt(seg?.size ?? 0);
    const markSegmentIncomplete = () => {
      if (seg && segSize > 0n) rememberChainedPointerCoverage(image, segAddress, segAddress + segSize);
    };
    const p = startsBase + rel;
    if (!seg || p + 22 > payloadEnd) { markSegmentIncomplete(); fail(`segment ${segIndex} starts record is truncated`); continue; }
    const structSize = r.u32(p);
    const pageSize = r.u16(p + 4);
    const pointerFormat = r.u16(p + 6);
    const width = chainedPointerWidth(pointerFormat);
    if (!width) markUnsupportedChainedFormat(image, pointerFormat);
    else {
      if (status.pointerFormat == null) status.pointerFormat = pointerFormat;
      const segKey = (typeof seg?.name === 'string' && seg.name && seg.name !== '__proto__' && seg.name !== 'constructor' && seg.name !== 'prototype')
        ? seg.name
        : String(segIndex);
      status.pointerFormatsBySegment[segKey] = pointerFormat;
    }
    const segmentOffset = r.u64(p + 8);
    const maxValidPointer = r.u32(p + 16);
    const pageCount = r.u16(p + 20);
    if (structSize < 22 || p + structSize > payloadEnd || 22 + pageCount * 2 > structSize) {
      markSegmentIncomplete(); fail(`segment ${segIndex} starts record size/page table is invalid`); continue;
    }
    if (pageSize !== 0x1000 && pageSize !== 0x4000) {
      markSegmentIncomplete(); fail(`segment ${segIndex} has invalid chained page size 0x${pageSize.toString(16)}`); continue;
    }
    const segFileOffset = BigInt(seg.fileOffset ?? 0);
    const segFileSize = BigInt(seg.fileSize ?? seg.size ?? 0);
    if (segAddress < image.imageBase || segmentOffset !== segAddress - image.imageBase) {
      markSegmentIncomplete(); fail(`segment ${segIndex} segment_offset does not identify its Mach-O segment`); continue;
    }
    const pageSizeBig = BigInt(pageSize);
    const maxPages = segSize === 0n ? 0n : (segSize + pageSizeBig - 1n) / pageSizeBig;
    if (BigInt(pageCount) > maxPages) {
      markSegmentIncomplete(); fail(`segment ${segIndex} page_count exceeds segment VM range`); continue;
    }
    // REG-CHAINED-ZERO-FILL (tests/macho-large-image-metadata.test.mjs): __DATA of
    // 0x6cc000 VM bytes with 0x1ec000 file bytes lists 123 pages, exactly its
    // file-backed part. A zero-filled page has no stored word, so it cannot
    // hold a fixup. An omitted page with file bytes still leaves a gap.
    if (BigInt(pageCount) < maxPages && BigInt(pageCount) * pageSizeBig < segFileSize) {
      const omittedStart = segAddress + BigInt(pageCount) * pageSizeBig;
      if (omittedStart < segAddress + segSize) rememberChainedPointerCoverage(image, omittedStart, segAddress + segSize);
      fail(`segment ${segIndex} page_count does not cover segment VM range`);
    }
    const structEnd = p + structSize;
    const overflowBase = p + 22 + pageCount * 2;
    if ((structEnd - overflowBase) % 2 !== 0) { markSegmentIncomplete(); fail(`segment ${segIndex} chain_starts array is misaligned`); continue; }
    const overflowCount = (structEnd - overflowBase) / 2;

    // Page ownership is established by the starts table itself, before decoding
    // any site, so budget exhaustion, malformed multi-start data, unsupported
    // formats, or a broken chain can never erase the fact that raw bytes in a
    // declared page are encoded candidates (#569). Contiguous declared pages are
    // coalesced into bounded ownership *runs* and every run/scan step is charged
    // against the shared MachOMetadataBudget, so neither unsupported formats nor
    // attacker-sized page tables can materialize unbounded retained state or run
    // past the caller's wall-clock/cancellation deadline (#8867). On exhaustion the
    // whole segment is retained as one conservative loader-owned interval (never a
    // raw-pointer fallback) and parsing stops in a controlled partial state.
    let runStart = null;
    let runEnd = null;
    let ownershipExhausted = false;
    const flushOwnershipRun = () => {
      if (runStart == null) return true;
      if (!budget.take({ records: 1, objects: 1, estimatedHeapBytes: 96 }, 'chained-ownership-run')) return false;
      rememberChainedPointerCoverage(image, runStart, runEnd);
      runStart = null;
      runEnd = null;
      return true;
    };
    for (let page = 0; page < pageCount; page++) {
      if (!budget.take({ inputBytes: 2, operations: 1 }, 'chained-ownership-scan')) { ownershipExhausted = true; break; }
      const start = r.u16(p + 22 + page * 2);
      if (start === 0xffff) { if (!flushOwnershipRun()) { ownershipExhausted = true; break; } continue; }
      const pageOffset = BigInt(page) * pageSizeBig;
      if (pageOffset >= segSize) continue;
      const pageVmEnd = pageOffset + pageSizeBig < segSize ? pageOffset + pageSizeBig : segSize;
      const pageStartAddress = segAddress + pageOffset;
      const pageEndAddress = segAddress + pageVmEnd;
      if (runStart == null) { runStart = pageStartAddress; runEnd = pageEndAddress; }
      else if (pageStartAddress === runEnd) { runEnd = pageEndAddress; }
      else if (!flushOwnershipRun()) { ownershipExhausted = true; break; }
      else { runStart = pageStartAddress; runEnd = pageEndAddress; }
    }
    if (!ownershipExhausted && !flushOwnershipRun()) ownershipExhausted = true;
    if (ownershipExhausted) {
      markUnvisited();
      fail(`segment ${segIndex} chained page coverage exceeded the shared metadata budget`);
      status.bindingSites = decoded;
      return status;
    }

    if (!width) { fail(`segment ${segIndex} uses unsupported pointer format ${pointerFormat}`); continue; }

    const widthBig = BigInt(width);
    const segFileEndOff = segFileOffset + segFileSize;
    const rLenBig = BigInt(r.length);
    const imgFileOffsetBig = typeof image.fileOffset === 'bigint' ? image.fileOffset : BigInt(image.fileOffset ?? 0);
    const chainedPageCost = { inputBytes: 2, records: 1, operations: 1, estimatedHeapBytes: 16 };
    const chainedPtrCost = { inputBytes: width, records: 1, operations: 1 };
    const chainedBindSiteCost = { objects: 1, operations: 1, estimatedHeapBytes: 112 };
    const dyldCache = image.metadata?.dyldCache ?? null;
    const binaryIdentity = internalIdentity?.dyldCacheBinding?.binaryIdentity ?? null;
    const sliceIdentity = internalIdentity?.dyldCacheBinding?.sliceIdentity ?? null;
    const architecture = internalIdentity?.architecture ?? internalIdentity?.dyldCacheBinding?.architecture ?? null;
    const hasInternalBinding = typeof binaryIdentity === 'string' && typeof sliceIdentity === 'string' && typeof architecture === 'string';
    const hoistedCacheBase = pointerFormat === 4
      ? authoritativeDyldSharedCacheBase(
          dyldCache,
          hasInternalBinding ? { binaryIdentity, sliceIdentity, architecture } : null,
        )
      : null;
    const maxValidPointerBig = maxValidPointer != null && maxValidPointer > 0 ? BigInt(maxValidPointer) : null;
    const imageBase = image.imageBase;
    const scratchDecoded = {
      invalidReason: null, bind: false, ordinal: -1, addend: 0n, next: 0,
      stride: 4, storageWidth: width, target: null, coOpted: false, coOptedValue: null,
      authenticated: false, authentication: null, authenticationKey: null,
      discriminator: null, addressDiversity: null,
    };

    // Track contiguous completed pages to batch coverageAssign updates.
    let completeRunStart = null;
    let completeRunEnd = null;
    const flushCompleteRun = () => {
      if (completeRunStart !== null) {
        markChainedPointerCoverageComplete(image, completeRunStart, completeRunEnd);
        completeRunStart = null;
        completeRunEnd = null;
      }
    };
    // Ownership is now known for this segment. Only completed pages
    // need promotion, even if the next read interrupts the pending run.
    progress.next = segIndex + 1;
    progress.flush = () => { flushCompleteRun(); status.bindingSites = decoded; };
    const isResidentView = r.view != null && r.bytes != null;
    const rView = r.view;
    const rLE = r.littleEndian;

    for (let page = 0; page < pageCount; page++) {
      if (!budget.take(chainedPageCost, 'chained-page')) {
        flushCompleteRun();
        markUnvisited();
        fail('shared metadata budget exhausted while decoding pages');
        status.bindingSites = decoded;
        return status;
      }
      const start = r.u16(p + 22 + page * 2);
      if (start === 0xffff) { flushCompleteRun(); continue; }
      const pageFailureEpoch = failureEpoch;
      const pageOffset = BigInt(page) * pageSizeBig;
      if (pageOffset >= segSize) { flushCompleteRun(); fail(`segment ${segIndex} page ${page} starts outside segment`); continue; }
      const pageVmEnd = pageOffset + pageSizeBig < segSize ? pageOffset + pageSizeBig : segSize;
      const pageFileEnd = pageVmEnd < segFileSize ? pageVmEnd : segFileSize;
      const starts = [];
      if (start & 0x8000) {
        let oi = start & 0x7fff;
        // dyld resolves DYLD_CHAINED_PTR_START_MULTI against page_start[0]
        // (p + 22); valid overflow indices begin at pageCount and stay within
        // the combined page_start + chain_starts uint16 pool.
        const poolCount = pageCount + overflowCount;
        if (oi < pageCount || oi >= poolCount) { flushCompleteRun(); fail(`segment ${segIndex} page ${page} chain_starts index is out of range`); continue; }
        let terminated = false;
        for (let guard = 0; guard < 4096 && oi < poolCount; guard++, oi++) {
          if (!budget.take({ inputBytes: 2, records: 1, operations: 1, estimatedHeapBytes: 16 }, 'chained-multi-start')) {
            flushCompleteRun();
            markUnvisited();
            fail('shared metadata budget exhausted while decoding multi-start overflow');
            status.bindingSites = decoded;
            return status;
          }
          const x = r.u16(p + 22 + oi * 2);
          starts.push(x & 0x7fff);
          if (x & 0x8000) { terminated = true; break; }
        }
        if (!terminated) {
          flushCompleteRun();
          fail(`segment ${segIndex} page ${page} multi-start list is unterminated`);
          if (budget.stopped) { markUnvisited(); status.bindingSites = decoded; return status; }
          continue;
        }
      } else {
        starts.push(start);
      }

      const pageAddress = segAddress + pageOffset;
      const pageAddressEnd = segAddress + pageVmEnd;
      const fileBackedAddressEnd = segAddress + pageFileEnd;

      // Verify once per page whether [pageAddress, fileBackedAddressEnd) maps linearly
      // to [segFileOffset + pageOffset, ...) under a single file-backed virtual mapping run.
      let pageLinearBacked = false;
      if (fileBackedAddressEnd > pageAddress && typeof image._virtualMappingAt === 'function') {
        const expectedPageOff = segFileOffset + pageOffset;
        const firstOff = image.addressToOffset(pageAddress);
        if (firstOff === expectedPageOff && expectedPageOff + (fileBackedAddressEnd - pageAddress) <= segFileEndOff && expectedPageOff + (fileBackedAddressEnd - pageAddress) <= rLenBig) {
          const vRuns = image._mappingLookups?.virtual?.runs;
          if (vRuns && vRuns.starts.length >= 2) {
            const vStarts = vRuns.starts;
            let lo = 0, hi = vStarts.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (vStarts[mid] <= pageAddress) lo = mid + 1;
              else hi = mid;
            }
            if (lo > 0 && lo < vStarts.length && vStarts[lo - 1] <= pageAddress && fileBackedAddressEnd <= vStarts[lo]) {
              const owner = vRuns.owners[lo - 1];
              if (owner && owner.fileOffset + (pageAddress - owner.address) === expectedPageOff
                && owner.address + (owner.fileSize ?? 0n) >= fileBackedAddressEnd) {
                pageLinearBacked = true;
              }
            }
          }
        }
      }

      // Dense source-backed pages can share one cached view across all
      // pointers. For gaps and chunk boundaries, keep the exact word reads.
      let pageView = rView;
      let viewBase = 0;
      if (!isResidentView && pageLinearBacked && typeof r.bytes.cachedSpan === 'function') {
        const startOff = segFileOffset + pageOffset;
        const span = r.bytes.cachedSpan(startOff, segFileOffset + pageFileEnd);
        if (span && span.byteLength === Number(pageFileEnd - pageOffset)) {
          pageView = new DataView(span.buffer, span.byteOffset, span.byteLength);
          viewBase = Number(startOff);
        }
      }

      for (const chainStart of starts) {
        if (!budget.take({ operations: 1 }, 'chained-start-entry')) {
          flushCompleteRun();
          markUnvisited();
          fail('shared metadata budget exhausted while processing chain starts');
          status.bindingSites = decoded;
          return status;
        }
        const chainStartBig = BigInt(chainStart);
        if (chainStart >= pageSize || chainStartBig + widthBig > pageVmEnd - pageOffset || chainStartBig + widthBig > pageFileEnd - pageOffset) {
          fail(`segment ${segIndex} page ${page} chain start 0x${chainStart.toString(16)} is outside file-backed page data`);
          if (budget.stopped) {
            flushCompleteRun();
            markUnvisited();
            status.bindingSites = decoded;
            return status;
          }
          continue;
        }
        let address = pageAddress + chainStartBig;
        let terminated = false;
        for (let guard = 0; guard < 100000; guard++) {
          if (!budget.take(chainedPtrCost, 'chained-pointer')) {
            flushCompleteRun();
            markUnvisited();
            fail('shared metadata budget exhausted while decoding pointer chain');
            status.bindingSites = decoded;
            return status;
          }
          if (address < pageAddress || address + widthBig > pageAddressEnd || address + widthBig > fileBackedAddressEnd) {
            fail(`segment ${segIndex} page ${page} chain leaves its page or file-backed segment range`); break;
          }
          const expectedOff = segFileOffset + (address - segAddress);
          if (!pageLinearBacked) {
            const off = image.addressToOffset(address);
            if (off == null || (typeof off === 'bigint' ? off : BigInt(off)) !== expectedOff || expectedOff + widthBig > segFileEndOff || expectedOff + widthBig > rLenBig) {
              fail(`segment ${segIndex} page ${page} chain address is not backed by its owning segment`); break;
            }
          }
          const offNum = Number(expectedOff);
          const viewOff = offNum - viewBase;
          const raw = pageView && viewOff >= 0 && viewOff + width <= pageView.byteLength
            ? (width === 4 ? BigInt(pageView.getUint32(viewOff, rLE)) : pageView.getBigUint64(viewOff, rLE))
            : (width === 4 ? BigInt(r.u32(offNum)) : r.u64(offNum));
          const ok = decodeChainedPointerInto(raw, pointerFormat, width, imageBase, maxValidPointerBig, hoistedCacheBase, scratchDecoded);
          if (!ok) { markUnsupportedChainedFormat(image, pointerFormat); fail(`segment ${segIndex} pointer format ${pointerFormat} could not be decoded`); break; }
          if (scratchDecoded.invalidReason) { fail(`segment ${segIndex} pointer format ${pointerFormat} has ${scratchDecoded.invalidReason}`); break; }
          const duplicate = rememberChainedPointerSite(image, address, expectedOff, raw, pointerFormat, scratchDecoded, budget);
          if (duplicate === null) {
            flushCompleteRun();
            markUnvisited();
            fail('shared metadata budget exhausted while storing chained pointer');
            status.bindingSites = decoded;
            return status;
          }
          if (duplicate) {
            fail(`segment ${segIndex} page ${page} has duplicate or conflicting chained site 0x${address.toString(16)}`);
          }
          if (!scratchDecoded.bind && scratchDecoded.target == null && scratchDecoded.coOpted !== true) {
            fail(`segment ${segIndex} pointer format ${pointerFormat} rebase target is unresolved without its authoritative base`);
          }
          if (scratchDecoded.bind) {
            const imp = scratchDecoded.ordinal >= 0 && scratchDecoded.ordinal < importList.length ? importList[scratchDecoded.ordinal] : null;
            if (!imp) {
              fail(`invalid bind ordinal ${scratchDecoded.ordinal} does not reference a parsed chained import`);
            } else {
              if (!budget.take(chainedBindSiteCost, 'chained-bind-site')) {
                flushCompleteRun();
                markUnvisited();
                fail('shared metadata budget exhausted while recording bind site');
                status.bindingSites = decoded;
                return status;
              }
              imp.sites.push({
                address,
                offset: expectedOff,
                sliceOffset: expectedOff,
                containerOffset: imgFileOffsetBig + expectedOff,
                kind: 'chained-bind',
                pointerFormat,
                storageWidth: scratchDecoded.storageWidth,
                addend: scratchDecoded.addend,
                authenticated: scratchDecoded.authenticated === true,
                authentication: scratchDecoded.authentication ? { ...scratchDecoded.authentication } : null,
              });
              decoded++;
            }
          }
          if (!scratchDecoded.next) { terminated = true; break; }
          const delta = BigInt(scratchDecoded.next * scratchDecoded.stride);
          const nextAddress = address + delta;
          if (delta <= 0n || nextAddress <= address || nextAddress + widthBig > pageAddressEnd || nextAddress + widthBig > fileBackedAddressEnd) {
            fail(`segment ${segIndex} page ${page} chained next leaves its page`); break;
          }
          address = nextAddress;
        }
        if (!terminated && failureEpoch === pageFailureEpoch && starts.length) fail(`segment ${segIndex} page ${page} chain exceeded iteration budget`);
        if (budget.stopped) {
          flushCompleteRun();
          markUnvisited();
          status.bindingSites = decoded;
          return status;
        }
      }
      if (failureEpoch === pageFailureEpoch) {
        if (completeRunStart === null) {
          completeRunStart = pageAddress;
          completeRunEnd = pageAddressEnd;
        } else if (pageAddress === completeRunEnd) {
          completeRunEnd = pageAddressEnd;
        } else {
          markChainedPointerCoverageComplete(image, completeRunStart, completeRunEnd);
          completeRunStart = pageAddress;
          completeRunEnd = pageAddressEnd;
        }
      } else {
        flushCompleteRun();
      }
    }
    flushCompleteRun();
  }
  status.bindingSites = decoded;
  return status;
}

function chainedPointerWidth(format) {
  if (format === 3 || format === 4 || format === 5) return 4;
  if (format === 1 || format === 2 || format === 6 || format === 7 || format === 9 || format === 10 || format === 12) return 8;
  return 0;
}

function decodeChainedPointerInto(raw, format, width, base, maxValidPointerBig, cacheBase, out) {
  out.invalidReason = null;
  out.coOpted = false;
  out.coOptedValue = null;
  out.authentication = null;
  out.authenticationKey = null;
  out.discriminator = null;
  out.addressDiversity = null;
  out.authenticated = false;
  out.storageWidth = width;
  out.addend = 0n;
  out.ordinal = -1;
  out.target = null;

  const invalidReason = chainedPointerReservedBitsReason(raw, format);
  if (invalidReason) { out.invalidReason = invalidReason; return true; }

  if (format === 2 || format === 6) {
    const bind = (raw >> 63n) !== 0n;
    out.bind = bind;
    out.next = Number((raw >> 51n) & 0xfffn);
    out.stride = 4;
    if (!bind) {
      const target = raw & 0xfffffffffn;
      const high8 = (raw >> 36n) & 0xffn;
      if (format === 6) {
        if (base == null) { out.target = null; return true; }
        const baseTarget = base + target;
        if (baseTarget > 0xffffffffffffffffn) { out.invalidReason = 'rebase target overflows 64-bit address space'; return true; }
        if (high8 !== 0n && baseTarget > 0x00ffffffffffffffn) { out.invalidReason = 'high8 tag collides with upper rebase target bits'; return true; }
        out.target = (baseTarget | (high8 << 56n)) & 0xffffffffffffffffn;
      } else {
        out.target = (target | (high8 << 56n)) & 0xffffffffffffffffn;
      }
      return true;
    }
    out.ordinal = Number(raw & 0xffffffn);
    out.addend = BigInt(Number((raw >> 24n) & 0xffn));
    return true;
  }

  if (format === 1 || format === 7 || format === 9 || format === 10 || format === 12) {
    const auth = ((raw >> 63n) & 1n) !== 0n;
    const bind = ((raw >> 62n) & 1n) !== 0n;
    out.bind = bind;
    out.next = Number((raw >> 51n) & 0x7ffn);
    // dyld strideSize(): ARM64E (1), ARM64E_USERLAND (9) and ARM64E_USERLAND24 (12)
    // chain in 8-byte units; only ARM64E_KERNEL (7) and ARM64E_FIRMWARE (10) use 4.
    out.stride = (format === 1 || format === 9 || format === 12) ? 8 : 4;
    out.authenticated = auth;
    if (auth) {
      const keyIndex = Number((raw >> 49n) & 0x3n);
      const diversity = Number((raw >> 32n) & 0xffffn);
      const addressDiversity = ((raw >> 48n) & 1n) !== 0n;
      out.authentication = { diversity, addressDiversity, key: AUTH_KEY_NAMES[keyIndex] };
      out.authenticationKey = keyIndex;
      out.discriminator = diversity;
      out.addressDiversity = addressDiversity;
    }
    if (bind) {
      out.ordinal = Number(raw & (format === 12 ? 0xffffffn : 0xffffn));
      if (!auth) {
        let a = Number((raw >> 32n) & 0x7ffffn);
        if (a & 0x40000) a -= 0x80000;
        out.addend = BigInt(a);
      }
      return true;
    }
    if (auth) {
      if (base == null) { out.target = null; return true; }
      const t = base + (raw & 0xffffffffn);
      if (t > 0xffffffffffffffffn) { out.invalidReason = 'authenticated rebase target overflows 64-bit address space'; return true; }
      out.target = t;
      return true;
    }
    const target = raw & 0x7ffffffffffn;
    const high8 = (raw >> 43n) & 0xffn;
    if (format === 7 || format === 9 || format === 12) {
      if (base == null) { out.target = null; return true; }
      const baseTarget = base + target;
      if (baseTarget > 0xffffffffffffffffn) { out.invalidReason = 'rebase target overflows 64-bit address space'; return true; }
      if (high8 !== 0n && baseTarget > 0x00ffffffffffffffn) { out.invalidReason = 'high8 tag collides with upper rebase target bits'; return true; }
      out.target = (baseTarget | (high8 << 56n)) & 0xffffffffffffffffn;
    } else {
      out.target = (target | (high8 << 56n)) & 0xffffffffffffffffn;
    }
    return true;
  }

  if (format === 3) {
    const bind = ((raw >> 31n) & 1n) !== 0n;
    out.bind = bind;
    out.next = Number((raw >> 26n) & 0x1fn);
    out.stride = 4;
    if (!bind) {
      const target = raw & 0x3ffffffn;
      if (maxValidPointerBig !== null && maxValidPointerBig > 0n && target > maxValidPointerBig) {
        const bias = (0x4000000n + maxValidPointerBig) / 2n;
        out.coOpted = true;
        out.coOptedValue = (target - bias) & 0xffffffffn;
        return true;
      }
      out.target = target;
      return true;
    }
    out.ordinal = Number(raw & 0xfffffn);
    out.addend = BigInt(Number((raw >> 20n) & 0x3fn));
    return true;
  }

  if (format === 4) {
    out.bind = false;
    out.next = Number((raw >> 30n) & 0x3n);
    out.stride = 4;
    const cacheOffset = raw & 0x3fffffffn;
    const target = cacheBase == null ? null : cacheBase + cacheOffset;
    if (target != null && target > 0xffffffffffffffffn) { out.invalidReason = 'shared-cache rebase target overflows 64-bit address space'; return true; }
    out.target = target;
    return true;
  }

  if (format === 5) {
    out.bind = false;
    out.next = Number((raw >> 26n) & 0x3fn);
    out.stride = 4;
    out.target = raw & 0x3ffffffn;
    return true;
  }

  return false;
}
function markUnsupportedChainedFormat(image, format) {
  image.metadata.chainedFixups ||= {};
  image.metadata.chainedFixups.complete = false;
  image.metadata.chainedFixups.bindingSitesComplete = false;
  const list = image.metadata.chainedFixups.unsupportedPointerFormats ||= [];
  if (!list.includes(format)) { list.push(format); image.warnings.push(`chained pointer format ${format} is not supported; binding sites are partial`); }
}
export function decodeChainedPointer(raw, format, imageBase = null, options = {}) {
  if (!Number.isInteger(format)) return null;
  const width = chainedPointerWidth(format);
  if (!width) return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return null;
    raw = BigInt(raw);
  } else if (typeof raw !== 'bigint') return null;
  if (raw < 0n || raw > (width === 4 ? 0xffffffffn : 0xffffffffffffffffn)) return null;
  let base = null;
  if (imageBase != null) {
    if (typeof imageBase === 'number') {
      if (!Number.isSafeInteger(imageBase)) return null;
      base = BigInt(imageBase);
    } else if (typeof imageBase === 'bigint') base = imageBase;
    else return null;
    if (base < 0n || base > 0xffffffffffffffffn) return null;
  }
  const invalidReason = chainedPointerReservedBitsReason(raw, format);
  if (invalidReason) return { invalidReason };
  let maxValidPointer = null;
  if (options?.maxValidPointer != null) {
    if (typeof options.maxValidPointer === 'number') {
      if (!Number.isSafeInteger(options.maxValidPointer)) return null;
      maxValidPointer = BigInt(options.maxValidPointer);
    } else if (typeof options.maxValidPointer === 'bigint') maxValidPointer = options.maxValidPointer;
    else return null;
    if (maxValidPointer < 0n || maxValidPointer > 0xffffffffffffffffn) return null;
  }
  const cacheBase = format === 4
    ? authoritativeDyldSharedCacheBase(
        options?.dyldCache,
        (typeof options?.binaryIdentity === 'string'
          && typeof options?.sliceIdentity === 'string'
          && typeof options?.architecture === 'string')
          ? {
              binaryIdentity: options.binaryIdentity,
              sliceIdentity: options.sliceIdentity,
              architecture: options.architecture,
            }
          : null,
      )
    : null;
  const offsetTarget = (offset) => {
    if (base == null) return null;
    const target = base + offset;
    return target <= 0xffffffffffffffffn ? target : undefined;
  };
  const taggedOffsetTarget = (offset, high8) => {
    const baseTarget = offsetTarget(offset);
    if (baseTarget === undefined) return undefined;
    if (baseTarget === null) return null;
    if (high8 !== 0n && baseTarget > 0x00ffffffffffffffn) return undefined;
    return (baseTarget | (high8 << 56n)) & 0xffffffffffffffffn;
  };
  if (format === 3) {
    const bind = !!((raw >> 31n) & 1n);
    const next = Number((raw >> 26n) & 0x1fn);
    if (!bind) {
      const target = raw & 0x3ffffffn;
      if (maxValidPointer != null && maxValidPointer > 0n && target > maxValidPointer) {
        const bias = (0x4000000n + maxValidPointer) / 2n;
        return { bind: false, ordinal: -1, addend: 0n, next, stride: 4, storageWidth: width, target: null,
          coOpted: true, coOptedValue: (target - bias) & 0xffffffffn, authenticated: false, authentication: null };
      }
      return { bind: false, ordinal: -1, addend: 0n, next, stride: 4, storageWidth: width, target, authenticated: false, authentication: null };
    }
    const ordinal = Number(raw & 0xfffffn);
    const addend = Number((raw >> 20n) & 0x3fn);
    return { bind: true, ordinal, addend: BigInt(addend), next, stride: 4, storageWidth: width, target: null, authenticated: false, authentication: null };
  }
  if (format === 4) {
    const next = Number((raw >> 30n) & 0x3n);
    const cacheOffset = raw & 0x3fffffffn;
    const target = cacheBase == null ? null : cacheBase + cacheOffset;
    if (target != null && target > 0xffffffffffffffffn) return null;
    return { bind: false, ordinal: -1, addend: 0n, next, stride: 4, storageWidth: width, target, targetOffset: cacheOffset, authenticated: false, authentication: null };
  }
  if (format === 5) {
    return { bind: false, ordinal: -1, addend: 0n, next: Number((raw >> 26n) & 0x3fn), stride: 4, storageWidth: width, target: raw & 0x3ffffffn, authenticated: false, authentication: null };
  }
  if (format === 2 || format === 6) {
    const bind = !!(raw >> 63n);
    const next = Number((raw >> 51n) & 0xfffn);
    if (!bind) {
      const target = raw & 0xfffffffffn;
      const high8 = (raw >> 36n) & 0xffn;
      const resolved = format === 6
        ? taggedOffsetTarget(target, high8)
        : ((target | (high8 << 56n)) & 0xffffffffffffffffn);
      if (resolved === undefined) return null;
      return { bind: false, ordinal: -1, addend: 0n, next, stride: 4, storageWidth: width, target: resolved, authenticated: false, authentication: null };
    }
    const ordinal = Number(raw & 0xffffffn);
    const addend = Number((raw >> 24n) & 0xffn);
    return { bind: true, ordinal, addend: BigInt(addend), next, stride: 4, storageWidth: width, target: null, authenticated: false, authentication: null };
  }
  if ([1, 7, 9, 10, 12].includes(format)) {
    const auth = !!((raw >> 63n) & 1n);
    const bind = !!((raw >> 62n) & 1n);
    const next = Number((raw >> 51n) & 0x7ffn);
    const ordinalBits = format === 12 ? 24n : 16n;
    const ordinalMask = (1n << ordinalBits) - 1n;
    const ordinal = Number(raw & ordinalMask);
    let addend = 0n;
    const keyIndex = Number((raw >> 49n) & 0x3n);
    const diversity = Number((raw >> 32n) & 0xffffn);
    const addressDiversity = !!((raw >> 48n) & 1n);
    const authentication = auth ? {
      diversity,
      addressDiversity,
      key: ['IA', 'IB', 'DA', 'DB'][keyIndex],
    } : null;
    if (bind && !auth) {
      let a = Number((raw >> 32n) & 0x7ffffn);
      if (a & 0x40000) a -= 0x80000;
      addend = BigInt(a);
    }
    const stride = (format === 1 || format === 9 || format === 12) ? 8 : 4;
    const authCompat = auth ? { authenticationKey: keyIndex, discriminator: diversity, addressDiversity } : {};
    if (bind) return { bind, ordinal, addend, next, stride, storageWidth: width, target: null, authenticated: auth, authentication, ...authCompat };
    if (auth) {
      const target = offsetTarget(raw & 0xffffffffn);
      if (target === undefined) return null;
      return { bind, ordinal: -1, addend: 0n, next, stride, storageWidth: width, target, authenticated: true, authentication, ...authCompat };
    }
    const target = raw & 0x7ffffffffffn;
    const high8 = (raw >> 43n) & 0xffn;
    const vmOffset = format === 7 || format === 9 || format === 12;
    const resolved = vmOffset
      ? taggedOffsetTarget(target, high8)
      : ((target | (high8 << 56n)) & 0xffffffffffffffffn);
    if (resolved === undefined) return null;
    return { bind, ordinal: -1, addend: 0n, next, stride, storageWidth: width, target: resolved, authenticated: false, authentication: null };
  }
  return null;
}

function classicBindPointerSize(image) {
  // ARM64_32 uses the 64-bit Mach-O container format but a 32-bit native
  // pointer ABI. Keep image.bits as file-class authority and derive the
  // classic dyld bind slot width from the target ABI instead.
  return image?.arch === 'arm64_32' ? 4n : image?.bits === 64 ? 8n : 4n;
}

export function parseClassicBindings(r,dc,image,segments,source,sharedBudget=null){
  const budget=ensureMachOMetadataBudget(image,sharedBudget);
  image.metadata.dyldBindings ||= { complete:true, streams:{} };
  if (!dc || !dc.size) return null;
  if (dc.offset + dc.size > r.length) {
    const invalid={source,complete:false,decodedBinds:0,threadedApplies:0,unsupportedOpcodes:[],partialReason:'truncated-range'};
    image.metadata.dyldBindings.complete=false;image.metadata.dyldBindings.streams[source]=invalid;
    image.warnings.push(`${source}: binding stream is truncated`);return invalid;
  }
  const BIND_OPCODE_MASK = 0xf0, BIND_IMMEDIATE_MASK = 0x0f, BIND_SYMBOL_FLAGS_KNOWN_MASK = 0x09;
  const ptrSize = classicBindPointerSize(image);
  let p = dc.offset;
  const end = dc.offset + dc.size;
  // Classic bind state mirrors dyld's BindOpcodes state machine: only
  // lazy-bind streams carry an implicit pointer type and weak-bind streams an
  // implicit library ordinal (-3); a bind location exists only after
  // SET_SEGMENT_AND_OFFSET_ULEB has run, and normal/lazy binds must have set a
  // library ordinal explicitly (issues #5834/#5835/#5832).
  let libOrdinal = source === 'weak-bind' ? -3 : 0, symbol = '', symbolFlags = 0, type = source === 'lazy-bind' ? 1 : 0, addend = 0n, segIndex = 0, segOffset = 0n, locationSet = false;
  const segOffsetBits = ptrSize === 4n ? 32 : 64;
  const addSegOffset = (delta) => { segOffset = BigInt.asUintN(segOffsetBits, segOffset + BigInt(delta)); };
  let libraryOrdinalSet = source === 'weak-bind';
  let threadedTable = null, threadedTableLimit = 0;
  let sawDone = false;
  const status = { source, complete: true, decodedBinds: 0, threadedApplies: 0, unsupportedOpcodes: [] };
  image.metadata.dyldBindings ||= { complete: true, streams: {} };
  image.metadata.dyldBindings.streams[source] = status;
  const seenWarnings = new Set(image.warnings || []);
  const fail = (message, opcode = null) => {
    status.complete = false; image.metadata.dyldBindings.complete = false;
    if (opcode != null && !status.unsupportedOpcodes.includes(opcode)) status.unsupportedOpcodes.push(opcode);
    const warning = `${source}: ${message}`;
    if (!seenWarnings.has(warning)) {
      seenWarnings.add(warning);
      if (!budget.warn(warning) && budget.stopped && image.warnings && image.warnings.length < (budget.limits?.warnings ?? 512)) {
        image.warnings.push(warning);
      }
    }
  };
  const MIN_I64 = -(1n << 63n), MAX_I64 = (1n << 63n) - 1n, MAX_U64 = (1n << 64n) - 1n;
  const validDylibOrdinal = () => {
    if (!Number.isSafeInteger(libOrdinal)) { fail('dylib ordinal exceeds safe integer range'); return false; }
    if (libOrdinal < -3) { fail(`invalid negative dylib ordinal ${libOrdinal}`); return false; }
    const libraryCount = Array.isArray(image.libraries) ? image.libraries.length : 0;
    if (libOrdinal > 0 && libOrdinal > libraryCount) { fail(`dylib ordinal ${libOrdinal} exceeds dependency count ${libraryCount}`); return false; }
    return true;
  };
  const snapshotImport = () => ({ name: symbol, library: dylibForOrdinal(image, libOrdinal), ordinal: libOrdinal, weak: !!(symbolFlags & 1), symbolFlags, nonWeakDefinition: !!(symbolFlags & 8), addend, type, source, sites: [] });
  const validLocation = (width = ptrSize) => {
    if (!locationSet) return false;
    const seg = segments[segIndex];
    return !!seg && segOffset >= 0n && segOffset <= seg.size && width <= seg.size - segOffset;
  };
  const bind = () => {
    if (!budget.take({ operations: 1 }, 'classic-bind-step')) { fail('shared metadata budget exhausted while recording bind'); return false; }
    if (!symbol) { fail('bind encountered before a symbol was set'); return false; }
    if (!validDylibOrdinal()) return false;
    if (threadedTable) {
      if (type !== 1) { fail(`unknown threaded bind type ${type}`); return false; }
      if (threadedTable.length < threadedTableLimit) {
        if (!budget.take({ objects: 1, estimatedHeapBytes: 256 }, 'classic-bind-threaded-entry')) { fail('shared metadata budget exhausted while recording threaded bind'); return false; }
        threadedTable.push(snapshotImport());
        return true;
      }
      fail(`threaded ordinal table exceeds declared ${threadedTableLimit} entries`);
      return false;
    }
    if (type !== 1 && type !== 2 && type !== 3) { fail(`unknown bind type ${type} at bind site`); return false; }
    if (!libraryOrdinalSet) { fail('missing preceding BIND_OPCODE_SET_DYLIB_ORDINAL'); return false; }
    if (!validLocation()) { fail(`bind location is outside segment ${segIndex} at +0x${segOffset.toString(16)}`); return false; }
    const seg = segments[segIndex];
    const address = seg.address + segOffset;
    const imp = snapshotImport();
    imp.sites.push({ address, offset: image.addressToOffset(address), kind: source, type, addend, weak: imp.weak });
    // The retained import name is resident metadata: account its string bytes
    // alongside the fixed object cost (issue #6303).
    if(!budget.take({objects:2,stringBytes:symbol.length*2,estimatedHeapBytes:320+symbol.length*2},'classic-bind-output')){fail('shared metadata budget exhausted while recording bind');return false;}
    image.imports.push(imp); status.decodedBinds++;
    return true;
  };
  let threadedSortedMappings = null;
  const ensureThreadedMappings = () => {
    if (threadedSortedMappings !== null) return threadedSortedMappings;
    const items = [];
    for (const mapping of image.sections || []) {
      if (mapping && mapping.size > 0n && mapping.address != null) items.push(mapping);
    }
    for (const mapping of image.segments || []) {
      if (mapping && mapping.size > 0n && mapping.address != null) items.push(mapping);
    }
    items.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
    const starts = new Array(items.length);
    for (let i = 0; i < items.length; i++) starts[i] = items[i].address;
    threadedSortedMappings = { items, starts };
    return threadedSortedMappings;
  };
  const threadedPointerFileOffset = (address) => {
    const width = 8n;
    if (typeof image.resolveVirtualMapping === 'function') {
      const first = image.resolveVirtualMapping(address);
      if (!first || first.kind !== 'file' || first.offset == null || first.available < width) return null;
      const last = image.resolveVirtualMapping(address + width - 1n);
      if (!last || last.kind !== 'file' || last.mapping !== first.mapping || last.offset !== first.offset + width - 1n) return null;

      // A narrower canonical mapping can begin in the middle of the word even
      // when both endpoints belong to the parent mapping. Do not stitch bytes
      // across that ownership boundary merely because their file offsets are
      // contiguous (#4296).
      const owner = first.mapping;
      const end = address + width;
      const { items, starts } = ensureThreadedMappings();
      let lo = 0, hi = starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (starts[mid] <= address) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < items.length; i++) {
        const mapping = items[i];
        if (mapping.address >= end) break;
        if (mapping !== owner && mapping.size < owner.size) return null;
      }
      return first.offset;
    }

    // Lightweight parser test doubles predate resolveVirtualMapping(). Still
    // require the complete word to map to one contiguous file span rather than
    // preserving the old first-byte-only proof.
    const first = image.addressToOffset(address);
    const last = image.addressToOffset(address + width - 1n);
    if (first == null || last == null || last !== first + width - 1n) return null;
    return first;
  };
  const applyThreaded = () => {
    if (!threadedTable) { fail('threaded APPLY encountered before ordinal table'); return; }
    // BIND_OPCODE_THREADED encodes 64-bit chain words even when a target's
    // ordinary native pointer ABI differs. Do not let ARM64_32's 4-byte
    // classic-bind slot width weaken this separate chain-word bounds proof.
    if (!validLocation(8n)) { fail('threaded APPLY starts outside its segment'); return; }
    const seg = segments[segIndex];
    let address = seg.address + segOffset;
    for (let guard = 0; guard < 100000; guard++) {
      // Every chain node re-reads an 8-byte word and re-scans every
      // section/segment mapping inside threadedPointerFileOffset(), but only
      // isBind hops used to charge the shared budget. A delta-only chain
      // therefore advanced `guard` while leaving `used.operations` frozen, so
      // the budget's every-1024-op wall-clock check never fired and
      // `signal.aborted` was never observed (issue #8853). Charge one node
      // before any pointer-byte work begins; exhaustion is fail-closed.
      if (!budget.take({ inputBytes: 8, operations: 1 }, 'classic-bind-threaded-walk')) { fail('shared metadata budget exhausted while walking threaded bind chain'); return; }
      const off = threadedPointerFileOffset(address);
      if (off == null || off + 8n > BigInt(r.length)) { fail('threaded binding chain leaves mapped file data'); return; }
      const raw = r.u64(Number(off));
      const isBind = !!((raw >> 62n) & 1n);
      const delta = Number((raw >> 51n) & 0x7ffn);
      if (isBind) {
        const ordinal = Number(raw & 0xffffn);
        const template = threadedTable[ordinal];
        if (!template) fail(`threaded bind ordinal ${ordinal} is outside table`);
        else {
          const imp = { ...template, sites: [{ address, offset: off, kind: 'threaded-bind', type: template.type, addend: template.addend, weak: template.weak }] };
          if(!budget.take({objects:2,operations:1,estimatedHeapBytes:320},'classic-bind-output')){fail('shared metadata budget exhausted while recording bind');return;}
    image.imports.push(imp); status.decodedBinds++;
        }
      }
      if (!delta) { status.threadedApplies++; return; }
      address += BigInt(delta * 8);
      if (address < seg.address || address + 8n > seg.address + seg.size) { fail('threaded binding delta leaves segment'); return; }
    }
    fail('threaded binding chain exceeded the 100000-entry budget');
  };
  try {
    while (p < end) {
    if(!budget.take({inputBytes:1,records:1,operations:1,estimatedHeapBytes:8},'classic-bind-opcode')){fail('shared metadata budget exhausted while decoding bind stream');break;}
    const byte = r.u8(p++);
    const op = byte & BIND_OPCODE_MASK;
    const imm = byte & BIND_IMMEDIATE_MASK;
    // dyld's lazy-bind decoder accepts only DONE, the dylib-ordinal setters,
    // SET_SYMBOL_TRAILING_FLAGS_IMM, SET_ADDEND_SLEB, SET_SEGMENT_AND_OFFSET_ULEB
    // and DO_BIND; everything else is "bad lazy bind opcode" (issue #5889).
    if (source === 'lazy-bind' && !LAZY_BIND_OPCODES.has(op)) {
      fail(`bad lazy bind opcode 0x${byte.toString(16)}`, byte);
      break;
    }
    if (op === 0x00) {
      if (source === 'lazy-bind') { symbol = ''; symbolFlags = 0; libOrdinal = 0; libraryOrdinalSet = false; addend = 0n; continue; }
      sawDone = true;
      break;
    } else if (op === 0x10) {
      if (source === 'weak-bind') { fail('dylib ordinal opcode is not allowed in weak-bind stream'); break; }
      libOrdinal = imm; libraryOrdinalSet = true;
    }
    else if (op === 0x20) {
      if (source === 'weak-bind') { fail('dylib ordinal opcode is not allowed in weak-bind stream'); break; }
      const x = r.uleb(p, 10, end); p = x.next;
      if (x.value > 0xffffffffffffffffn) { fail('ULEB128 operand exceeds 64-bit unsigned range'); break; }
      libOrdinal = Number(x.value); libraryOrdinalSet = true;
    }
    else if (op === 0x30) {
      if (source === 'weak-bind') { fail('dylib ordinal opcode is not allowed in weak-bind stream'); break; }
      libOrdinal = imm === 0 ? 0 : signExtend(imm | 0xf0, 8); libraryOrdinalSet = true;
      if (libOrdinal < -3) { fail(`invalid negative dylib ordinal ${libOrdinal}`); break; }
    }
    else if (op === 0x40) {
      if ((imm & ~BIND_SYMBOL_FLAGS_KNOWN_MASK) !== 0) { fail(`reserved symbol flags 0x${imm.toString(16)}`); break; }
      // Bound the symbol C-string scan by remaining budget before allocating or
      // decoding any slice, mirroring readBudgetedExportTrieCString().
      const x = readBudgetedExportTrieCString(r, p, end, budget, 'classic-bind-symbol');
      if (!x) { fail('shared metadata budget exhausted while decoding bind symbol'); break; }
      symbol = x.text; symbolFlags = imm; p = x.next;
    }
    else if (op === 0x50) type = imm;
    else if (op === 0x60) {
      const x = r.sleb(p, 10, end); p = x.next;
      if (x.value < MIN_I64 || x.value > MAX_I64) { fail(`bind addend ${x.value} exceeds signed 64-bit range`); break; }
      addend = x.value;
    }
    else if (op === 0x70) {
      segIndex = imm; const x = r.uleb(p, 10, end); p = x.next;
      if (x.value > MAX_U64) { fail(`segment offset 0x${x.value.toString(16)} exceeds 64-bit range`); break; }
      segOffset = BigInt.asUintN(64, x.value); locationSet = true;
    }
    else if (op === 0x80) {
      const x = r.uleb(p, 10, end); p = x.next;
      if (x.value > MAX_U64) { fail(`segment offset delta 0x${x.value.toString(16)} exceeds 64-bit range`); break; }
      addSegOffset(x.value);
    }
    else if (op === 0x90) { bind(); addSegOffset(ptrSize); }
    else if (op === 0xa0) {
      bind(); const x = r.uleb(p, 10, end); p = x.next;
      if (x.value > MAX_U64) { fail(`segment offset delta 0x${x.value.toString(16)} exceeds 64-bit range`); break; }
      addSegOffset(ptrSize + x.value);
    }
    else if (op === 0xb0) { bind(); addSegOffset(ptrSize + BigInt(imm) * ptrSize); }
    else if (op === 0xc0) {
      const a = r.uleb(p, 10, end); p = a.next; const b = r.uleb(p, 10, end); p = b.next;
      if (a.value > 0xffffffffffffffffn || b.value > 0xffffffffffffffffn) { fail('ULEB128 operand exceeds 64-bit unsigned range'); break; }
      if(a.value>BigInt(Number.MAX_SAFE_INTEGER)){fail('bind repeat count exceeds safe integer range');break;}
      if(b.value>MAX_U64){fail(`bind skip offset 0x${b.value.toString(16)} exceeds 64-bit range`);break;}
      const repeat=Number(a.value),step=ptrSize+b.value,owner=segments[segIndex];
      const maxBySegment=owner&&step>0n&&segOffset>=0n&&segOffset+ptrSize<=owner.size?Number(((owner.size-segOffset-ptrSize)/step)+1n):0;
      const maxByBudget=Math.min(budget.remaining('operations'),Math.floor(budget.remaining('objects')/2));
      const allowed=Math.max(0,Math.min(repeat,maxBySegment,maxByBudget));
      let stoppedByError = false;
      for(let i=0;i<allowed;i++){const ok=bind();addSegOffset(step);if(!ok){stoppedByError=true;break;}}
      if(budget.stopped)break;
      if(!stoppedByError && allowed<repeat){fail(`bind repeat count ${repeat} exceeds segment/shared metadata capacity ${allowed}`);break;}
    } else if (op === 0xd0) {
      if (imm === 0) {
        const x = r.uleb(p, 10, end); p = x.next;
        if (x.value > 0xffffffffffffffffn) { fail('ULEB128 operand exceeds 64-bit unsigned range'); break; }
        if (x.value > 65536n) { fail('threaded ordinal table exceeds 65536 entries'); break; }
        threadedTableLimit = Number(x.value); threadedTable = [];
        // Threaded bind entries are pointer-form chained fixups: the stream has
        // no SET_TYPE_IMM opcode, so the implicit pointer type applies here.
        type = 1;
      } else if (imm === 1) applyThreaded();
      else { fail(`unknown threaded bind subopcode 0x${imm.toString(16)}`, byte); break; }
    } else { fail(`unknown dyld bind opcode 0x${op.toString(16)}`, byte); break; }
    }
  } catch (e) {
    if (e?.code === 'BINARY_SOURCE_RANGE_MISSING') throw e;
    fail(`bounded stream operand is truncated: ${e.message}`);
  }
  if (threadedTable && threadedTable.length !== threadedTableLimit) fail(`threaded ordinal table expected ${threadedTableLimit} entries, decoded ${threadedTable.length}`);
  if (source !== 'lazy-bind' && status.complete && !sawDone) fail('binding stream ended without BIND_OPCODE_DONE');
  return status;
}

export function parseExportTrie(r,dc,image,sharedBudget=null){
  const budget=ensureMachOMetadataBudget(image,sharedBudget);
  if (!dc || !dc.size) return null;
  if (dc.offset + dc.size > r.length) {
    const invalid={complete:false,nodes:0,edges:0,cycleDetected:false,budgetExceeded:false,partialReason:'truncated-range'};
    image.metadata.exportTrie=invalid;budget.warn('exports trie: payload is truncated');return invalid;
  }
  const base = dc.offset, end = dc.offset + dc.size;
  const active = new Set();
  const status = { complete: true, nodes: 0, edges: 0, cycleDetected: false, budgetExceeded: false };
  image.metadata.exportTrie = status;
  const markPartial = (message, field) => {
    status.complete = false;
    if (field) status[field] = true;
    const warning = `exports trie: ${message}`;
    if (!budget.warn(warning)) {
      if (budget.stopped) {
        status.budgetExceeded = true;
        const maxWarnings = budget.limits?.warnings ?? 2048;
        if (image.warnings && image.warnings.length < maxWarnings && budget.used.warnings < maxWarnings) {
          image.warnings.push(warning);
          budget.used.warnings++;
        }
      }
    }
  };
  // #8802: Mach-O canonical export VAs must stay inside the target width domain.
  const maxExportAddress = image.bits === 32 ? 0xffffffffn : 0xffffffffffffffffn;
  const trieImageBase = image.imageBase ?? 0n;
  const closedTrieVa = (value, absolute) => {
    if (typeof value !== 'bigint' || value < 0n) return null;
    if (absolute) return value <= maxExportAddress ? value : null;
    if (trieImageBase < 0n || trieImageBase > maxExportAddress) return null;
    return value <= maxExportAddress - trieImageBase ? trieImageBase + value : null;
  };
  const walk = (nodeOff, path, depth) => {
    if (budget.stopped) { status.complete = false; status.budgetExceeded = true; return; }
    if (depth > 256) { markPartial('depth budget exceeded', 'budgetExceeded'); return; }
    if (!Number.isSafeInteger(nodeOff) || nodeOff < 0 || base + nodeOff >= end) { markPartial('child node offset is outside trie'); return; }
    if (active.has(nodeOff)) { markPartial(`cycle detected at node 0x${nodeOff.toString(16)}`, 'cycleDetected'); return; }
    // REG-MACHO-TRIE-FANOUT (tests/loader-macho-export-trie.test.mjs): one bad
    // byte in a 300-byte trie made its nodes reach each other by millions of
    // paths, and a 50 KB library took 3 seconds to open. A node is at least two
    // bytes, so a real trie never has more nodes than bytes.
    if (status.nodes >= dc.size) { if (!status.fanoutExceeded) markPartial('more nodes than bytes', 'fanoutExceeded'); return; }
    if(!budget.take({records:1,objects:1,operations:1,estimatedHeapBytes:48},'export-trie-node')){markPartial('shared metadata node budget exceeded','budgetExceeded');return;} status.nodes++;
    active.add(nodeOff);
    try {
      let p = base + nodeOff;
      const term = r.uleb(p, 10, end); p = term.next;
      const terminalSize = Number(term.value);
      if (!Number.isSafeInteger(terminalSize) || terminalSize < 0 || p + terminalSize > end) { markPartial('terminal payload is truncated'); return; }
      const terminalEnd = p + terminalSize;
      if (term.value) {
        const flagsX = r.uleb(p, 10, terminalEnd); p = flagsX.next;
        // Flag bits must be tested on the exact ULEB128 BigInt BEFORE any
        // Number() conversion: a rounded double loses the low REEXPORT/STUB
        // bits (mod 2^32) and even silences the high-bit guard, mis-decoding
        // the terminal layout while keeping complete:true (#5030). After the
        // >=6 guard the value is <= 0x3f, so Number() is exact below.
        const flagsBig = flagsX.value;
        const flags = Number(flagsBig);
        // Apple dyld's ExportsTrie.cpp rejects terminals with bits >= 6 set
        // ("unknown exports flag bits"). Laundering them into regular
        // exports would mint export metadata the container cannot mean
        // (#5392).
        if ((flagsBig >> 6n) !== 0n) {
          markPartial(`unknown exports flag bits 0x${flagsBig.toString(16)}`);
        } else if (flags & 0x08) {
          const ord = r.uleb(p, 10, terminalEnd); p = ord.next;
          const importedX = readBudgetedExportTrieCString(r, p, terminalEnd, budget, 'export-trie-reexport-string');
          if (!importedX) { markPartial('shared metadata re-export string budget exceeded', 'budgetExceeded'); return; }
          p = importedX.next;
          const imported = importedX.text || null;
          const ordinal = Number(ord.value);
          // A positive library ordinal is a 1-based index into the dependent
          // dylib list; an ordinal beyond it references no library and must
          // not become canonical export metadata (dyld binding semantics,
          // #5532).
          const libraryCount = Array.isArray(image.libraries) ? image.libraries.length : 0;
          if (ordinal > 0 && ordinal > libraryCount) {
            markPartial(`reexport ordinal ${ordinal} exceeds dependency count ${libraryCount}`);
          } else {
            const prefix = materializeExportTriePath(path, budget);
            if (prefix == null) { markPartial('shared metadata path string budget exceeded', 'budgetExceeded'); return; }
            if(!budget.take({objects:1,operations:1,estimatedHeapBytes:160},'export-trie-reexport-output')){markPartial('shared metadata output budget exceeded','budgetExceeded');return;}
            image.exports.push({ name: prefix, address: 0n, kind: 'reexport', flags, ordinal, imported, source: 'exports-trie' });
          }
        } else {
            const exportKind = flags & 0x03;
            if (exportKind === 3) {
              markPartial(`unsupported export kind ${exportKind}`);
            } else if (flags & 0x20) {
              // EXPORT_SYMBOL_FLAGS_FUNCTION_VARIANT: the terminal carries a
              // default-implementation offset plus a function-variant table
              // index. Decoding it as a regular export would drop the table
              // index and downgrade a variant-aware symbol to plain export
              // provenance (#5387). The variant table itself is not modeled
              // here yet, so publish typed provenance without an exact
              // address and keep the trie explicitly partial.
              const addrX = r.uleb(p, 10, terminalEnd); p = addrX.next;
              const tableIndexX = r.uleb(p, 10, terminalEnd); p = tableIndexX.next;
              if (tableIndexX.value == null) {
                markPartial('function-variant terminal is missing its variant table index');
              } else {
                const prefix = materializeExportTriePath(path, budget);
                if (prefix == null) { markPartial('shared metadata path string budget exceeded', 'budgetExceeded'); return; }
                if (!budget.take({objects:1,operations:1,estimatedHeapBytes:160},'export-trie-output')) {
                  markPartial('shared metadata output budget exceeded','budgetExceeded');
                } else {
                  image.exports.push({ name: prefix, address: null, kind: 'function-variant', flags, defaultImplementationOffset: addrX.value, variantTableIndex: Number(tableIndexX.value), source: 'exports-trie' });
                  markPartial(`function-variant export ${prefix} recorded without variant-table resolution`);
                }
              }
            } else {
             const addrX = r.uleb(p, 10, terminalEnd); p = addrX.next;
             // REGULAR and THREAD_LOCAL terminal values are implementation
             // offsets relative to the image; only ABSOLUTE is already a raw
             // address (dyld ExportsTrie semantics, #4366).
             const absoluteTerminal = exportKind === 2;
             // #8802: an exports-trie terminal only becomes canonical export
             // metadata when its resolved VA closes inside the Mach-O target
             // address domain. REGULAR/THREAD_LOCAL and the resolver are
             // image-base-relative; ABSOLUTE is a raw address. Withholding the
             // impossible address and keeping the trie explicitly partial mirrors
             // the width closure parseFunctionStarts already enforces.
             const address = closedTrieVa(addrX.value, absoluteTerminal);
             const kind = exportKind === 1 ? 'thread-local' : absoluteTerminal ? 'absolute' : 'export';
             const prefix = materializeExportTriePath(path, budget);
             if (prefix == null) { markPartial('shared metadata path string budget exceeded', 'budgetExceeded'); return; }
             let resolver = null; let resolverRequested = false;
             if (flags & 0x10) { resolverRequested = true; const resolverX = r.uleb(p, 10, terminalEnd); p = resolverX.next; resolver = closedTrieVa(resolverX.value, false); }
             if (address == null || (resolverRequested && resolver == null)) {
               status.partialReason ||= 'export-address-overflow';
               markPartial(`${prefix} ${resolverRequested && address != null ? 'resolver ' : ''}address is outside the target address domain`);
             } else {
               const ex = { name: prefix, address, kind, flags, source: 'exports-trie' };
               if (resolverRequested) ex.resolver = resolver;
               if(!budget.take({objects:1,operations:1,estimatedHeapBytes:160},'export-trie-output')){markPartial('shared metadata output budget exceeded','budgetExceeded');return;} image.exports.push(ex);
               if (exportKind === 0) {
                 const unit = (image.arch == null || (image.arch === 'unknown' && image.metadata?.cpu == null)) ? 1n : machoInstructionUnit(image.arch);
                 const sec = image.sectionAt(address);
                 const allowed = typeof image.isInstructionAllowed === 'function' ? image.isInstructionAllowed(address) : true;
                 const firstOff = sec && sec.perms.execute && unit != null ? image.addressToOffset(address) : null;
                 const secBoundsOk = unit != null && sec != null && (sec.address == null || sec.size == null || (BigInt(sec.size) >= unit && address <= BigInt(sec.address) + BigInt(sec.size) - unit));
                 let unitBacked = unit != null && firstOff != null && (unit === 1n || (address % unit) === 0n)
                   && sec != null && sec.perms.execute && secBoundsOk;
                 if (unitBacked && unit > 1n) {
                   const firstOffBig = BigInt(firstOff);
                   for (let d = 1n; d < unit; d++) {
                     const nextOff = image.addressToOffset(address + d);
                     if (nextOff == null || BigInt(nextOff) !== firstOffBig + d) {
                       unitBacked = false; break;
                     }
                   }
                 }
                 if (unitBacked && allowed) {
                   if(!budget.take({objects:1,operations:1,estimatedHeapBytes:128},'export-function')){markPartial('shared metadata function budget exceeded','budgetExceeded');return;}
                   image.functions.push(functionSeed(address, { name: prefix, source: 'export', confidence: 0.9 }));
                 }
               }
             }
          }
        }
      }
      p = terminalEnd; if (p >= end) return;
      const children = r.u8(p++);
      for (let i = 0; i < children; i++) {
        if(!budget.take({records:1,operations:1,estimatedHeapBytes:32},'export-trie-edge')){markPartial('shared metadata edge budget exceeded','budgetExceeded');return;} status.edges++;
        const edgeX = readBudgetedExportTrieCString(r, p, end, budget, 'export-trie-edge-string');
        if (!edgeX) { markPartial('shared metadata edge string budget exceeded', 'budgetExceeded'); return; }
        const edge = edgeX.text; p = edgeX.next;
        if (p >= end) { markPartial('child offset is truncated'); return; }
        const child = r.uleb(p, 10, end); p = child.next;
        path.push(edge);
        try { walk(Number(child.value), path, depth + 1); }
        finally { path.pop(); }
      }
    } finally { active.delete(nodeOff); }
  };
  try { walk(0, [], 0); } catch (e) {
    if (e?.code === 'BINARY_SOURCE_RANGE_MISSING') throw e; markPartial(e.message);
  }
  return status;
}

const LAZY_BIND_OPCODES = new Set([0x00, 0x10, 0x20, 0x30, 0x40, 0x60, 0x70, 0x90]);
let utf8LossyDecoder = null;
function getUtf8LossyDecoder() {
  if (!utf8LossyDecoder) utf8LossyDecoder = new TextDecoder('utf-8', { fatal: false });
  return utf8LossyDecoder;
}

function stopExportTrieBudget(budget, key, label) {
  return budget.take({ [key]: budget.remaining(key) + 1 }, label);
}

function isUtf8Cont(value) {
  return value >= 0x80 && value <= 0xbf;
}

function utf8CodeUnitsPacked(r, b0, p, end) {
  if (b0 < 0x80) return (1 << 2) | 1;
  if (b0 >= 0xc2 && b0 <= 0xdf && p + 1 < end) {
    const b1 = r.u8(p + 1);
    if (isUtf8Cont(b1)) return (2 << 2) | 1;
  } else if (b0 >= 0xe0 && b0 <= 0xef && p + 2 < end) {
    const b1 = r.u8(p + 1), b2 = r.u8(p + 2);
    const validB1 = b0 === 0xe0 ? b1 >= 0xa0 && b1 <= 0xbf
      : b0 === 0xed ? b1 >= 0x80 && b1 <= 0x9f
        : isUtf8Cont(b1);
    if (validB1 && isUtf8Cont(b2)) return (3 << 2) | 1;
  } else if (b0 >= 0xf0 && b0 <= 0xf4 && p + 3 < end) {
    const b1 = r.u8(p + 1), b2 = r.u8(p + 2), b3 = r.u8(p + 3);
    const validB1 = b0 === 0xf0 ? b1 >= 0x90 && b1 <= 0xbf
      : b0 === 0xf4 ? b1 >= 0x80 && b1 <= 0x8f
        : isUtf8Cont(b1);
    if (validB1 && isUtf8Cont(b2) && isUtf8Cont(b3)) return (4 << 2) | 2;
  }
  // TextDecoder({fatal:false}) replaces malformed input. Advancing one byte
  // at a time can only overestimate the resulting UTF-16 length, so it is a
  // safe pre-allocation bound without accepting an oversized string (#4154).
  return (1 << 2) | 1;
}

function readBudgetedExportTrieCString(r, start, end, budget, label) {
  if (!budget.take({ operations: 1 }, `${label}-scan`)) return null;
  const inputRemaining = budget.remaining('inputBytes');
  const stringRemaining = budget.remaining('stringBytes');
  const heapRemaining = budget.remaining('estimatedHeapBytes');
  const scanEnd = start + Math.min(end - start, inputRemaining);
  const maxStringUnits = Math.floor(stringRemaining / 2);
  const maxHeapUnits = Math.floor(Math.max(0, heapRemaining - 32) / 2);
  let p = start, utf16Units = 0, nextScanCheck = start + 4096;
  const isResident = r.view !== null && scanEnd <= r.bytes.byteLength;
  if (isResident) {
    const bytes = r.bytes;
    let allAscii = true;
    while (p < scanEnd) {
      if (p >= nextScanCheck) {
        if (!budget.take({ operations: 1 }, `${label}-scan`)) return null;
        nextScanCheck = p + 4096;
      }
      const b0 = bytes[p];
      if (b0 === 0) {
        const inputBytes = p + 1 - start;
        const stringBytes = utf16Units * 2;
        const estimatedHeapBytes = stringBytes + 32;
        if (!budget.take({ inputBytes, stringBytes, estimatedHeapBytes }, label)) return null;
        const byteLen = p - start;
        let text;
        if (byteLen === 0) {
          text = '';
        } else if (allAscii && byteLen <= 128) {
          text = '';
          for (let i = start; i < p; i++) text += String.fromCharCode(bytes[i]);
        } else {
          text = getUtf8LossyDecoder().decode(bytes.subarray(start, p));
        }
        return { text, next: p + 1, bytes: inputBytes };
      }
      let width, units;
      if (b0 < 0x80) {
        width = 1;
        units = 1;
      } else {
        allAscii = false;
        const packed = utf8CodeUnitsPacked(r, b0, p, scanEnd);
        width = packed >>> 2;
        units = packed & 3;
      }
      const nextUnits = utf16Units + units;
      if (nextUnits > maxStringUnits) {
        stopExportTrieBudget(budget, 'stringBytes', label);
        return null;
      }
      if (nextUnits > maxHeapUnits) {
        stopExportTrieBudget(budget, 'estimatedHeapBytes', label);
        return null;
      }
      utf16Units = nextUnits;
      p += width;
    }
    if (scanEnd < end) {
      stopExportTrieBudget(budget, 'inputBytes', label);
      return null;
    }
    throw new Error('unterminated C string');
  }
  while (p < scanEnd) {
    if (p >= nextScanCheck) {
      if (!budget.take({ operations: 1 }, `${label}-scan`)) return null;
      nextScanCheck = p + 4096;
    }
    const b0 = r.u8(p);
    if (b0 === 0) {
      const inputBytes = p + 1 - start;
      const stringBytes = utf16Units * 2;
      const estimatedHeapBytes = stringBytes + 32;
      if (!budget.take({ inputBytes, stringBytes, estimatedHeapBytes }, label)) return null;
      const raw = r.slice(start, p - start);
      const text = getUtf8LossyDecoder().decode(raw);
      return { text, next: p + 1, bytes: inputBytes };
    }
    let width, units;
    if (b0 < 0x80) {
      width = 1;
      units = 1;
    } else {
      const packed = utf8CodeUnitsPacked(r, b0, p, scanEnd);
      width = packed >>> 2;
      units = packed & 3;
    }
    const nextUnits = utf16Units + units;
    if (nextUnits > maxStringUnits) {
      stopExportTrieBudget(budget, 'stringBytes', label);
      return null;
    }
    if (nextUnits > maxHeapUnits) {
      stopExportTrieBudget(budget, 'estimatedHeapBytes', label);
      return null;
    }
    utf16Units = nextUnits;
    p += width;
  }
  if (scanEnd < end) {
    stopExportTrieBudget(budget, 'inputBytes', label);
    return null;
  }
  throw new Error('unterminated C string');
}

function materializeExportTriePath(path, budget) {
  if (!path.length) return '';
  if (path.length === 1) return path[0];
  let units = 0;
  for (const segment of path) {
    units += segment.length;
    if (!Number.isSafeInteger(units)) {
      stopExportTrieBudget(budget, 'stringBytes', 'export-trie-path');
      return null;
    }
  }
  const stringBytes = units * 2;
  if (!budget.take({ operations: 1, stringBytes, estimatedHeapBytes:stringBytes+32 }, 'export-trie-path')) return null;
  return path.join('');
}

function rawCString(r, p, end) {
  const start = p;
  while (p < end && r.u8(p) !== 0) p++;
  if (p >= end) throw new Error('unterminated C string');
  const raw = r.slice(start, p - start);
  let text;
  try { text = getUtf8LossyDecoder().decode(raw); }
  catch { text = Array.from(raw, (c) => c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : '\uFFFD').join(''); }
  return { text, next: p + 1, bytes: p + 1 - start };
}

function decodeChainedImportOrdinal(raw, bits) {
  if (bits === 8) {
    const v = raw & 0xff;
    return v >= 0xf1 ? v - 0x100 : v;
  }
  const v = raw & 0xffff;
  return v >= 0xfff1 ? v - 0x10000 : v;
}

function dylibForOrdinal(image, ordinal) {
  if (ordinal === 0) return null;
  if (ordinal === -1) return '<main-executable>';
  if (ordinal === -2) return '<flat-lookup>';
  if (ordinal === -3) return '<weak-lookup>';
  return ordinal > 0 ? image.libraries[ordinal - 1] || null : null;
}
function signExtend(v, bits) { const sign = 1 << (bits - 1); const mask = (1 << bits) - 1; v &= mask; return (v & sign) ? v - (1 << bits) : v; }
