import { inRange } from './reader.js';

export function sectionHasMappedAddress(sec) {
  if (sec?.source === 'section-header') return (BigInt(sec.flags || 0) & 0x2n) !== 0n; // ELF SHF_ALLOC
  if (sec?.source === 'unmapped-section') return false;
  return true;
}

// Loader/provider output is fixed into canonical BinaryImage mappings here.
// Raw BigInt() is a conversion API (BigInt(true) === 1n, BigInt(['16']) === 16n),
// so a structured value would fabricate a real segment/section mapping (#5195).
// Accept only exact integers: bigint, safe-integer number, or a strict
// decimal/hex string — the same shared exact-integer grammar the canonical
// address surface applies (/^-?(?:0x[0-9a-f]+|\d+)$/i). Anything else, and
// BigInt() success in general, is not schema validation.
function canonicalMappingBigInt(value, fallback, field) {
  if (value == null) return fallback;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`${field} must be an exact integer`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^-?(?:0x[0-9a-f]+|\d+)$/i.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new TypeError(`${field} must be an exact integer`);
}

function strictBigIntOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try { return BigInt(value.trim()); } catch { return null; }
}

function finiteConfidence(value, fallback = 0.5) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : fallback;
}

// Permissions are a canonical R/W/X authority consumed by memory-region
// derivation: only real booleans may become true. Truthiness would promote
// schema-invalid values ('false', [], {}) to execute/write authority (#5886).
function normalizePerms(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { read: false, write: false, execute: false };
  return {
    read: p.read === true,
    write: p.write === true,
    execute: p.execute === true,
  };
}

function minBigInt(a, b) { return a < b ? a : b; }

function identityKeyPart(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return null;
}

function identityTextKeyPart(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : null;
}

function identityFlagKeyPart(value) {
  if (value == null) return '0';
  return typeof value === 'boolean' ? (value ? '1' : '0') : null;
}

function importIdentityKey(i) {
  if (i == null || typeof i !== 'object' || Array.isArray(i)) return null;
  const parts = [
    identityTextKeyPart(i.library),
    identityTextKeyPart(i.name),
    identityKeyPart(i.ordinal),
    identityFlagKeyPart(i.weak),
    identityKeyPart(i.addend ?? 0n),
    identityKeyPart(i.pointerFormat),
    identityKeyPart(i.type),
    identityKeyPart(i.version),
    identityTextKeyPart(i.versionLibrary),
  ];
  return parts.includes(null) ? null : parts.join('\0');
}

function siteIdentityKey(s) {
  if (s == null || typeof s !== 'object' || Array.isArray(s)) return null;
  const parts = [
    identityKeyPart(s.address),
    identityKeyPart(s.offset),
    identityTextKeyPart(s.kind),
    identityKeyPart(s.type),
    identityKeyPart(s.addend),
    identityKeyPart(s.pointerFormat),
    identityFlagKeyPart(s.weak),
    identityKeyPart(s.recordFileOffset),
    identityKeyPart(s.recordIndex),
    identityTextKeyPart(s.recordEncoding),
  ];
  return parts.includes(null) ? null : parts.join(':');
}

function buildVirtualMappingLookup(sections, segments) {
  const items = [];
  let order = 0;
  for (const mapping of sections) {
    if (sectionHasMappedAddress(mapping) && mapping.size > 0n) {
      items.push({
        mapping,
        order,
        start: mapping.address,
        size: mapping.size,
        end: mapping.address + mapping.size,
      });
    }
    order++;
  }
  for (const mapping of segments) {
    if (mapping.size > 0n) {
      items.push({
        mapping,
        order,
        start: mapping.address,
        size: mapping.size,
        end: mapping.address + mapping.size,
      });
    }
    order++;
  }
  items.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.order - b.order);
  const starts = new Array(items.length);
  const prefixEnds = new Array(items.length);
  let maxEnd = null;
  for (let i = 0; i < items.length; i++) {
    starts[i] = items[i].start;
    if (maxEnd === null || items[i].end > maxEnd) maxEnd = items[i].end;
    prefixEnds[i] = maxEnd;
  }
  return { items, starts, prefixEnds, runs: buildVirtualMappingRuns(items) };
}

// Owner selection for overlapping mappings is "smallest size wins, earliest source
// order breaks ties" and is queried while sweeping interval boundaries in ascending
// order. One heap implements that comparator for both the virtual-mapping run index and
// the function-seed region sweep so the two boundaries cannot drift apart.
function createSizeOrderMinHeap() {
  const heap = [];
  const before = (a, b) => a.size < b.size || (a.size === b.size && a.order < b.order);

  const push = (item) => {
    heap.push(item);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (!before(heap[index], heap[parent])) break;
      [heap[index], heap[parent]] = [heap[parent], heap[index]];
      index = parent;
    }
  };

  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < heap.length && before(heap[left], heap[smallest])) smallest = left;
        if (right < heap.length && before(heap[right], heap[smallest])) smallest = right;
        if (smallest === index) break;
        [heap[index], heap[smallest]] = [heap[smallest], heap[index]];
        index = smallest;
      }
    }
    return top;
  };

  return { push, pop, clear: () => { heap.length = 0; }, top: () => heap[0], size: () => heap.length };
}

function buildVirtualMappingRuns(items) {
  const events = [];
  for (const item of items) {
    events.push({ point: item.start, kind: 1, item });
    events.push({ point: item.end, kind: -1, item });
  }
  events.sort((a, b) => a.point < b.point ? -1 : a.point > b.point ? 1 : a.kind - b.kind);
  const starts = [];
  const owners = [];
  // The owner of an interval is the smallest live mapping, so the minimum is carried
  // across boundaries in a lazy-deletion heap. Rescanning the whole live set at every
  // boundary made index construction Θ(N^2) on nested mappings, which let a small file
  // spend far beyond the parser's advertised deadline in the first mapping query (#8880).
  const live = new Set();
  const heap = createSizeOrderMinHeap();
  const bestActive = () => {
    while (heap.size() > 0 && !live.has(heap.top())) heap.pop();
    const best = heap.top();
    return best ? best.mapping : null;
  };
  let previous = null;
  let cursor = 0;
  while (cursor < events.length) {
    const point = events[cursor].point;
    if (previous !== null && previous < point) {
      starts.push(previous);
      owners.push(bestActive());
    }
    const groupEnd = cursor;
    while (cursor < events.length && events[cursor].point === point) cursor++;
    for (let i = groupEnd; i < cursor; i++) {
      if (events[i].kind < 0) live.delete(events[i].item);
    }
    for (let i = groupEnd; i < cursor; i++) {
      if (events[i].kind > 0) { live.add(events[i].item); heap.push(events[i].item); }
    }
    previous = point;
  }
  if (previous !== null) {
    starts.push(previous);
    owners.push(bestActive());
  }
  return { starts, owners, lastIdx: -1 };
}

function lookupVirtualMapping(lookup, address) {
  const runs = lookup.runs;
  if (runs) {
    const starts = runs.starts;
    const last = runs.lastIdx;
    if (last >= 0 && address >= starts[last] && (last + 1 >= starts.length || address < starts[last + 1])) {
      return runs.owners[last] || null;
    }
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= address) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return null;
    runs.lastIdx = lo - 1;
    return runs.owners[lo - 1] || null;
  }
  let lo = 0;
  let hi = lookup.starts.length;
  const starts = lookup.starts;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= address) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return null;
  const upper = lo;
  let best = null;
  for (let i = upper - 1; i >= 0 && lookup.prefixEnds[i] > address; i--) {
    const item = lookup.items[i];
    if (item.end <= address) continue;
    if (!best || item.size < best.size || (item.size === best.size && item.order < best.order)) best = item;
  }
  return best?.mapping || null;
}

// #8772: file-offset resolution is a mapping query, not a display scan. Sections and
// segments are indexed by their file range so a lookup costs O(log N + the ranges that
// actually contain the offset) instead of O(sections + segments) per call, and the
// containing window is answered from its first resolution-order candidate instead of a
// per-call sort. The candidate order is preserved exactly: ascending virtual size, ties
// broken by the original enumeration order (sections first, then segments).
function buildFileOffsetLookup(sections, segments) {
  const items = [];
  let rank = 0;
  for (const mapping of sections) {
    if (!sectionHasMappedAddress(mapping) || mapping.address == null) continue;
    // Validate the raw range the same way the per-query scan did, so malformed
    // provider output still fails closed at the identical boundary.
    inRange(0n, mapping.fileOffset, mapping.fileSize);
    const start = BigInt(mapping.fileOffset);
    const end = start + BigInt(mapping.fileSize);
    if (end > start) items.push({ mapping, rank, start, end, size: mapping.size });
    rank++;
  }
  for (const mapping of segments) {
    inRange(0n, mapping.fileOffset, mapping.fileSize);
    const start = BigInt(mapping.fileOffset);
    const end = start + BigInt(mapping.fileSize);
    if (end > start) items.push({ mapping, rank, start, end, size: mapping.size });
    rank++;
  }
  items.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.rank - b.rank));
  const starts = new Array(items.length);
  const prefixEnds = new Array(items.length);
  let maxEnd = null;
  for (let i = 0; i < items.length; i++) {
    starts[i] = items[i].start;
    if (maxEnd === null || items[i].end > maxEnd) maxEnd = items[i].end;
    prefixEnds[i] = maxEnd;
  }
  return { items, starts, prefixEnds };
}

function fileOffsetCandidateWindow(lookup, offset) {
  const { items, starts, prefixEnds } = lookup;
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid;
  }
  const upper = lo;
  if (upper === 0) return null;
  lo = 0;
  hi = upper;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefixEnds[mid] > offset) hi = mid;
    else lo = mid + 1;
  }
  return { lo, hi: upper };
}

const beforeCandidate = (a, b) => (a.size < b.size ? true : a.size > b.size ? false : a.rank < b.rank);

// The first candidate in resolution order, without materializing or sorting the window.
// Alias-heavy images (every section mapping the same bytes) have windows as wide as the
// section count, so a per-call sort made each resolution Θ(N log N) even though the
// earliest smallest mapping answers it; this keeps the common answer at one probe.
function firstFileOffsetCandidate(lookup, window, offset) {
  const { items } = lookup;
  let best = null;
  for (let i = window.lo; i < window.hi; i++) {
    const item = items[i];
    if (item.end <= offset) continue;
    if (best === null || beforeCandidate(item, best)) best = item;
  }
  return best;
}

function orderedFileOffsetCandidates(lookup, window, offset) {
  const { items } = lookup;
  const candidates = [];
  for (let i = window.lo; i < window.hi; i++) {
    if (items[i].end > offset) candidates.push(items[i]);
  }
  candidates.sort((a, b) => (a.size < b.size ? -1 : a.size > b.size ? 1 : a.rank - b.rank));
  return candidates;
}

function isAddressSorted(items) {
  for (let i = 1; i < items.length; i++) {
    if (items[i - 1].address > items[i].address) return false;
  }
  return true;
}

function isDataInCodeAddressSorted(entries) {
  let previous = null;
  for (const entry of entries) {
    if (entry.address == null) continue;
    if (previous !== null && entry.address < previous) return false;
    previous = entry.address;
  }
  return true;
}

function buildMappingLookup(items) {
  const starts = new Array(items.length);
  const prefixEnds = new Array(items.length);
  let maxEnd = null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const start = item.address;
    const end = start + item.size;
    starts[i] = start;
    if (maxEnd === null || end > maxEnd) maxEnd = end;
    prefixEnds[i] = maxEnd;
  }
  return { items, starts, prefixEnds };
}

function lookupMapping(lookup, address) {
  let lo = 0;
  let hi = lookup.starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lookup.starts[mid] <= address) lo = mid + 1;
    else hi = mid;
  }
  const upper = lo;
  if (upper === 0) return null;

  lo = 0;
  hi = upper;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lookup.prefixEnds[mid] > address) hi = mid;
    else lo = mid + 1;
  }
  if (lo >= upper) return null;
  const item = lookup.items[lo];
  return address < item.address + item.size ? item : null;
}



function buildDataInCodeLookup(entries) {
  const ranges = [];
  for (let order = 0; order < entries.length; order++) {
    const entry = entries[order];
    if (entry.address == null) continue;
    const size = BigInt(entry.length);
    if (size <= 0n) continue;
    ranges.push({ entry, order, address: entry.address, size });
  }
  ranges.sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : a.order - b.order);
  const starts = new Array(ranges.length);
  const prefixEnds = new Array(ranges.length);
  let maxEnd = null;
  for (let i = 0; i < ranges.length; i++) {
    starts[i] = ranges[i].address;
    const end = ranges[i].address + ranges[i].size;
    if (maxEnd === null || end > maxEnd) maxEnd = end;
    prefixEnds[i] = maxEnd;
  }
  return { items: ranges, starts, prefixEnds };
}

function lookupDataInCode(lookup, address) {
  const range = lookupMapping(lookup, address);
  return range?.entry || null;
}

function dataInCodeOverlaps(lookup, address, size) {
  const end = address + size;
  let lo = 0;
  let hi = lookup.starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lookup.starts[mid] < end) lo = mid + 1;
    else hi = mid;
  }
  const upper = lo;
  if (upper === 0) return false;
  lo = 0;
  hi = upper;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lookup.prefixEnds[mid] > address) hi = mid;
    else lo = mid + 1;
  }
  return lo < upper;
}

export const MAX_VIRTUAL_READ_BYTES = 64 * 1024 * 1024;
// Keep the established all-at-once materialization cap as the default. The
// separate name is the configurable resource-budget surface introduced for
// streaming reads; the legacy hard cap remains authoritative for callers that
// materialize one Uint8Array.
export const DEFAULT_MAX_VIRTUAL_READ_BYTES = MAX_VIRTUAL_READ_BYTES;
export const DEFAULT_MAX_VIRTUAL_READ_CHUNK_BYTES = 1024 * 1024;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export class BinaryImageResourceLimitError extends RangeError {
  constructor(requested, limit) {
    const requestedBytes = BigInt(requested);
    const limitBytes = BigInt(limit);
    super(`virtual read materialization ${requestedBytes} bytes exceeds the ${limitBytes}-byte limit; use readVirtualChunks()`);
    this.name = 'BinaryImageResourceLimitError';
    this.code = 'BINARY_VIRTUAL_READ_RESOURCE_LIMIT';
    this.resource = 'residentBytes';
    this.requested = requestedBytes;
    this.limit = limitBytes;
  }
}

function virtualReadLimit(value, fallback, field) {
  if (value == null) return BigInt(fallback);
  let limit = null;
  if (typeof value === 'bigint') limit = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) limit = BigInt(value);
  if (limit === null || limit < 0n || limit > MAX_SAFE_INTEGER_BIGINT) {
    throw new TypeError(`${field} must be a non-negative safe integer or bigint`);
  }
  return limit;
}

function throwIfSignalAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error('virtual read was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

export class BinaryImage {
  constructor(input, meta = {}) {
    if (input == null) this.bytes = null;
    else if (input instanceof Uint8Array) this.bytes = input;
    else if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) this.bytes = new Uint8Array(input.buffer || input, input.byteOffset || 0, input.byteLength);
    else if (input.__binaryByteBacking === true) this.bytes = input;
    else throw new TypeError('BinaryImage expects bytes or a binary byte backing');
    this.source = meta.source || null;
    this.format = meta.format || 'unknown';
    this.arch = meta.arch || 'unknown';
    this.bits = meta.bits || 0;
    this.endian = meta.endian || 'little';
    this.platform = meta.platform || null;
    this.abi = meta.abi || null;
    this.imageBase = canonicalMappingBigInt(meta.imageBase, 0n, 'Image base');
    this.entrypoint = canonicalMappingBigInt(meta.entrypoint, null, 'Entrypoint');
    this.fileOffset = canonicalMappingBigInt(meta.fileOffset, 0n, 'Image fileOffset');
    let defaultFileSize = 0n;
    if (this.bytes) {
      if (this.bytes instanceof Uint8Array) defaultFileSize = BigInt(this.bytes.length);
      else if (typeof this.bytes.size === 'bigint') defaultFileSize = this.bytes.size;
      else if (Number.isSafeInteger(this.bytes.length)) defaultFileSize = BigInt(this.bytes.length);
      else if (this.source?.size != null) defaultFileSize = this.source.size;
      else throw new TypeError('BinaryImage expects bytes or a valid binary byte backing');
    } else if (this.source?.size != null) {
      defaultFileSize = this.source.size;
    }
    this.fileSize = canonicalMappingBigInt(meta.fileSize, defaultFileSize, 'Image fileSize');
    this.maxVirtualReadBytes = virtualReadLimit(
      meta.maxVirtualReadBytes,
      DEFAULT_MAX_VIRTUAL_READ_BYTES,
      'maxVirtualReadBytes',
    );
    if (meta.resourceBudget != null && typeof meta.resourceBudget?.remaining !== 'function') {
      throw new TypeError('resourceBudget must expose remaining(resource)');
    }
    this.resourceBudget = meta.resourceBudget || null;
    this.segments = [];
    this.sections = [];
    this.imports = [];
    this.exports = [];
    this.symbols = [];
    this.relocations = [];
    this.relocationTargets = [];
    this.functions = [];
    this.unwindEntries = [];
    this.libraries = [];
    this.dataInCode = [];
    this.warnings = [];
    this.metadata = meta.metadata || {};
    this._finalized = false;
    this._mappingVersion = 0;
    // Track array lengths (not object identity) to preserve #8772 Proxy-wrapping contract.
    this._mappingLookups = {
      sections: null,
      segments: null,
      virtual: null,
      offsets: null,
      sectionsLen: -1,
      segmentsLen: -1,
    };
    this._lastOffsetLookupEntry = null;
    this._mappingSorted = { sections: null, segments: null };
    this._dataInCodeLookup = null;
    this._dataInCodeSorted = null;
    this._chpeLookup = null;
  }

  addSegment(s) {
    const address = canonicalMappingBigInt(s.address, 0n, 'Segment address');
    const size = canonicalMappingBigInt(s.size, 0n, 'Segment size');
    const fileOffset = canonicalMappingBigInt(s.fileOffset, 0n, 'Segment fileOffset');
    const fileSize = canonicalMappingBigInt(s.fileSize, 0n, 'Segment fileSize');
    if (address < 0n || size < 0n || fileOffset < 0n || fileSize < 0n) {
      throw new RangeError('Segment address, size, fileOffset, and fileSize must be non-negative');
    }
    const seg = {
      name: s.name || '',
      address,
      size,
      fileOffset,
      fileSize,
      perms: normalizePerms(s.perms),
      flags: s.flags ?? 0,
      source: s.source || this.format,
    };
    this.segments.push(seg);
    this._finalized = false;
    this._mappingLookups.segments = null;
    this._mappingLookups.virtual = null;
    this._mappingVersion += 1;
    this._mappingLookups.offsets = null;
    this._lastOffsetLookupEntry = null;
    this._mappingSorted.segments = null;
    return seg;
  }

  addSection(s) {
    const address = canonicalMappingBigInt(s.address, 0n, 'Section address');
    const size = canonicalMappingBigInt(s.size, 0n, 'Section size');
    const fileOffset = canonicalMappingBigInt(s.fileOffset, 0n, 'Section fileOffset');
    const fileSize = canonicalMappingBigInt(s.fileSize ?? s.size, 0n, 'Section fileSize');
    if (address < 0n || size < 0n || fileOffset < 0n || fileSize < 0n) {
      throw new RangeError('Section address, size, fileOffset, and fileSize must be non-negative');
    }
    const sec = {
      name: s.name || '',
      segment: s.segment || null,
      address,
      size,
      fileOffset,
      fileSize,
      perms: normalizePerms(s.perms),
      flags: s.flags ?? 0,
      type: s.type ?? null,
      index: s.index ?? null,
      source: s.source || this.format,
    };
    this.sections.push(sec);
    this._finalized = false;
    this._mappingLookups.sections = null;
    this._mappingLookups.virtual = null;
    this._mappingVersion += 1;
    this._mappingLookups.offsets = null;
    this._lastOffsetLookupEntry = null;
    this._mappingSorted.sections = null;
    return sec;
  }

  addressToOffset(address) {
    const a = typeof address === 'bigint' ? address : strictBigIntOrNull(address);
    if (a === null || a < 0n) return null;
    const owner = this._virtualMappingAt(a);
    if (!owner) return null;
    const delta = a - owner.address;
    const fileSize = owner.fileSize ?? 0n;
    if (delta < fileSize) {
      return owner.fileOffset + delta;
    }
    return null;
  }

  _ensureMappingLookupsFresh() {
    const lookups = this._mappingLookups;
    const secLen = Array.isArray(this.sections) ? this.sections.length : 0;
    const segLen = Array.isArray(this.segments) ? this.segments.length : 0;
    if (
      (lookups.sectionsLen >= 0 && lookups.sectionsLen !== secLen)
      || (lookups.segmentsLen >= 0 && lookups.segmentsLen !== segLen)
    ) {
      lookups.sections = null;
      lookups.segments = null;
      lookups.virtual = null;
      lookups.offsets = null;
      lookups.sectionsLen = secLen;
      lookups.segmentsLen = segLen;
      this._mappingSorted.sections = null;
      this._mappingSorted.segments = null;
      if (!Object.isFrozen(this)) this._lastOffsetLookupEntry = null;
    }
  }

  offsetToAddress(offset) {
    const o = typeof offset === 'bigint' ? offset : strictBigIntOrNull(offset);
    if (o === null || o < 0n) return null;
    this._ensureMappingLookupsFresh();
    const cached = Object.isFrozen(this) ? null : this._lastOffsetLookupEntry;
    if (
      this._mappingLookups.offsets !== null
      && this._mappingLookups.virtual !== null
      && cached !== null
      && o >= cached.start
      && o < cached.end
    ) {
      const m = cached.mapping;
      if (
        m
        && m.fileOffset === cached.fileOffset
        && m.address === cached.addrBase
        && m.fileSize === cached.fileSize
        && m.size === cached.size
        && m.source === cached.source
        && m.flags === cached.flags
      ) {
        return cached.addrBase + (o - cached.fileOffset);
      }
      this._mappingLookups.offsets = null;
      this._mappingLookups.virtual = null;
      if (!Object.isFrozen(this)) this._lastOffsetLookupEntry = null;
    }
    if (!this._mappingLookups.offsets) {
      this._mappingLookups.offsets = buildFileOffsetLookup(this.sections, this.segments);
      this._mappingLookups.sectionsLen = Array.isArray(this.sections) ? this.sections.length : 0;
      this._mappingLookups.segmentsLen = Array.isArray(this.segments) ? this.segments.length : 0;
      if (!Object.isFrozen(this)) this._lastOffsetLookupEntry = null;
    }
    const lookup = this._mappingLookups.offsets;
    const window = fileOffsetCandidateWindow(lookup, o);
    if (window === null) return null;
    const resolve = (candidate) => {
      const s = candidate.mapping;
      const a = s.address + (o - s.fileOffset);
      const owner = this._virtualMappingAt(a);
      if (!owner) return null;
      const delta = a - owner.address;
      const fileSize = owner.fileSize ?? 0n;
      return delta < fileSize && (owner.fileOffset + delta) === o ? { a, delta, fileSize } : null;
    };
    const cacheHit = (candidate, resolved) => {
      const vRuns = this._mappingLookups.virtual?.runs;
      if (!vRuns || vRuns.starts.length < 2) return;
      const a = resolved.a;
      let lo = 0;
      let hi = vRuns.starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (vRuns.starts[mid] <= a) lo = mid + 1;
        else hi = mid;
      }
      if (lo === 0 || lo >= vRuns.starts.length) return;
      const runStart = vRuns.starts[lo - 1];
      const runEnd = vRuns.starts[lo];
      let safeEnd = candidate.end;
      if (window.hi < lookup.starts.length && lookup.starts[window.hi] < safeEnd) {
        safeEnd = lookup.starts[window.hi];
      }
      const runFileEnd = o + (runEnd - a);
      if (runFileEnd < safeEnd) safeEnd = runFileEnd;
      const ownerFileEnd = o + (resolved.fileSize - resolved.delta);
      if (ownerFileEnd < safeEnd) safeEnd = ownerFileEnd;
      let safeStart = o;
      if (window.lo === window.hi - 1 && (window.lo === 0 || lookup.prefixEnds[window.lo - 1] <= candidate.start)) {
        const runFileStart = o - (a - runStart);
        safeStart = candidate.start > runFileStart ? candidate.start : runFileStart;
      }
      if (safeStart < safeEnd && !Object.isFrozen(this)) {
        this._lastOffsetLookupEntry = {
          start: safeStart,
          end: safeEnd,
          mapping: candidate.mapping,
          fileOffset: candidate.mapping.fileOffset,
          addrBase: candidate.mapping.address,
          fileSize: candidate.mapping.fileSize,
          size: candidate.mapping.size,
          source: candidate.mapping.source,
          flags: candidate.mapping.flags,
        };
      }
    };
    const first = firstFileOffsetCandidate(lookup, window, o);
    if (first !== null) {
      const resolved = resolve(first);
      if (resolved !== null) {
        cacheHit(first, resolved);
        return resolved.a;
      }
    }
    for (const candidate of orderedFileOffsetCandidates(lookup, window, o)) {
      const resolved = resolve(candidate);
      if (resolved !== null) return resolved.a;
    }
    return null;
  }

  _isMappedSection(s) {
    if (!s || !(s.size > 0n)) return false;
    if (s.alloc === false) return false;
    if (this.format === 'elf' && s.flags != null && (BigInt(s.flags) & 2n) === 0n) {
      if (!(s.perms?.read || s.perms?.write || s.perms?.execute)) return false;
    }
    return true;
  }

  sectionAt(address) {
    const a = strictBigIntOrNull(address);
    if (a === null || a < 0n) return null;
    this._ensureMappingLookupsFresh();
    if (!this._mappingLookups.sections) {
      const mapped = Array.isArray(this.sections) ? this.sections.filter((s) => this._isMappedSection(s)) : [];
      this._mappingSorted.sections = isAddressSorted(mapped);
      this._mappingLookups.sections = this._mappingSorted.sections ? buildMappingLookup(mapped) : mapped;
      this._mappingLookups.sectionsLen = Array.isArray(this.sections) ? this.sections.length : 0;
    }
    const mappedHit = this._mappingSorted.sections
      ? lookupMapping(this._mappingLookups.sections, a)
      : (this._mappingLookups.sections.find((s) => inRange(a, s.address, s.size)) || null);
    if (mappedHit) return mappedHit;
    if (!Array.isArray(this.sections)) return null;
    return this.sections.find((s) => !this._isMappedSection(s) && inRange(a, s.address, s.size)) || null;
  }

  segmentAt(address) {
    const a = strictBigIntOrNull(address);
    if (a === null || a < 0n) return null;
    this._ensureMappingLookupsFresh();
    if (this._mappingSorted.segments === null) this._mappingSorted.segments = isAddressSorted(this.segments);
    if (!this._mappingSorted.segments) return this.segments.find((s) => inRange(a, s.address, s.size)) || null;
    if (!this._mappingLookups.segments) {
      this._mappingLookups.segments = buildMappingLookup(this.segments);
      this._mappingLookups.segmentsLen = Array.isArray(this.segments) ? this.segments.length : 0;
    }
    return lookupMapping(this._mappingLookups.segments, a);
  }

  archAt(address) {
    if (this.metadata?.loadConfig?.chpeCodeMapInvalid) return null;
    if (this.metadata?.hybrid || this.metadata?.isHybrid) {
      if (!Array.isArray(this.chpeCodeMap) || this.chpeCodeMap.length === 0) {
        return null;
      }
      let addr = null;
      if (typeof address === 'bigint') {
        addr = address;
      } else if (typeof address === 'number' && Number.isSafeInteger(address)) {
        addr = BigInt(address);
      } else if (typeof address === 'string' && /^-?(?:0x[0-9a-f]+|\d+)$/i.test(address.trim())) {
        addr = BigInt(address.trim());
      }
      if (addr === null || addr < 0n) return null;

      let rva = null;
      let va = null;
      if (this.imageBase > 0n && addr >= this.imageBase) {
        va = addr;
        const delta = addr - this.imageBase;
        if (delta <= 0xffffffffn) rva = Number(delta);
      } else if (addr <= 0xffffffffn) {
        rva = Number(addr);
        va = this.imageBase + addr;
      }

      if (this.chpeCodeMap.length < 4) {
        for (const entry of this.chpeCodeMap) {
          if (!entry) continue;
          if (rva !== null && entry.startRva != null && entry.endRva != null) {
            if (rva >= entry.startRva && rva < entry.endRva) {
              return entry.arch;
            }
          }
          if (va !== null && entry.startAddress != null && entry.endAddress != null) {
            if (va >= entry.startAddress && va < entry.endAddress) {
              return entry.arch;
            }
          }
        }
        return null;
      }
      let lookup = this._chpeLookup;
      if (!lookup || lookup.ref !== this.chpeCodeMap || lookup.len !== this.chpeCodeMap.length) {
        const rvaItems = [];
        const vaItems = [];
        for (let order = 0; order < this.chpeCodeMap.length; order++) {
          const entry = this.chpeCodeMap[order];
          if (!entry) continue;
          if (entry.startRva != null && entry.endRva != null && entry.endRva > entry.startRva) {
            rvaItems.push({ start: entry.startRva, end: entry.endRva, order, arch: entry.arch });
          }
          if (entry.startAddress != null && entry.endAddress != null && entry.endAddress > entry.startAddress) {
            vaItems.push({ start: entry.startAddress, end: entry.endAddress, order, arch: entry.arch });
          }
        }
        rvaItems.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.order - b.order));
        vaItems.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.order - b.order));
        const rvaStarts = new Array(rvaItems.length);
        const rvaPrefixEnds = new Array(rvaItems.length);
        let maxRvaEnd = null;
        for (let i = 0; i < rvaItems.length; i++) {
          rvaStarts[i] = rvaItems[i].start;
          if (maxRvaEnd === null || rvaItems[i].end > maxRvaEnd) maxRvaEnd = rvaItems[i].end;
          rvaPrefixEnds[i] = maxRvaEnd;
        }
        const vaStarts = new Array(vaItems.length);
        const vaPrefixEnds = new Array(vaItems.length);
        let maxVaEnd = null;
        for (let i = 0; i < vaItems.length; i++) {
          vaStarts[i] = vaItems[i].start;
          if (maxVaEnd === null || vaItems[i].end > maxVaEnd) maxVaEnd = vaItems[i].end;
          vaPrefixEnds[i] = maxVaEnd;
        }
        lookup = { ref: this.chpeCodeMap, len: this.chpeCodeMap.length, rvaItems, rvaStarts, rvaPrefixEnds, vaItems, vaStarts, vaPrefixEnds };
        this._chpeLookup = lookup;
      }
      let best = null;
      if (rva !== null && lookup.rvaStarts.length > 0) {
        let lo = 0, hi = lookup.rvaStarts.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (lookup.rvaStarts[mid] <= rva) lo = mid + 1;
          else hi = mid;
        }
        const upper = lo;
        if (upper > 0) {
          lo = 0;
          hi = upper;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (lookup.rvaPrefixEnds[mid] > rva) hi = mid;
            else lo = mid + 1;
          }
          for (let i = lo; i < upper; i++) {
            const item = lookup.rvaItems[i];
            if (item.end <= rva) continue;
            if (best === null || item.order < best.order) best = item;
          }
        }
      }
      if (va !== null && lookup.vaStarts.length > 0) {
        let lo = 0, hi = lookup.vaStarts.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (lookup.vaStarts[mid] <= va) lo = mid + 1;
          else hi = mid;
        }
        const upper = lo;
        if (upper > 0) {
          lo = 0;
          hi = upper;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (lookup.vaPrefixEnds[mid] > va) hi = mid;
            else lo = mid + 1;
          }
          for (let i = lo; i < upper; i++) {
            const item = lookup.vaItems[i];
            if (item.end <= va) continue;
            if (best === null || item.order < best.order) best = item;
          }
        }
      }
      return best ? best.arch : null;
    }
    return this.arch;
  }

  _virtualMappingAt(address) {
    const a = typeof address === 'bigint' ? address : strictBigIntOrNull(address);
    if (a === null || a < 0n) return null;
    this._ensureMappingLookupsFresh();
    if (!this._mappingLookups.virtual) {
      this._mappingLookups.virtual = buildVirtualMappingLookup(this.sections, this.segments);
      this._mappingLookups.sectionsLen = Array.isArray(this.sections) ? this.sections.length : 0;
      this._mappingLookups.segmentsLen = Array.isArray(this.segments) ? this.segments.length : 0;
    }
    return lookupVirtualMapping(this._mappingLookups.virtual, a);
  }

  _nextMappingBoundary(current, owner) {
    // Issue #970: a narrower mapping starting inside `owner` (e.g. a zero-fill __bss
    // section inside a broader file-backed segment) ends the current chunk at its start.
    this._ensureMappingLookupsFresh();
    if (!this._mappingLookups.virtual) {
      this._mappingLookups.virtual = buildVirtualMappingLookup(this.sections, this.segments);
      this._mappingLookups.sectionsLen = Array.isArray(this.sections) ? this.sections.length : 0;
      this._mappingLookups.segmentsLen = Array.isArray(this.segments) ? this.segments.length : 0;
    }
    const { items, starts, runs } = this._mappingLookups.virtual;
    const end = owner.address + owner.size;
    if (runs && runs.starts.length) {
      const runStarts = runs.starts;
      const runOwners = runs.owners;
      let lo = 0;
      let hi = runStarts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (runStarts[mid] <= current) lo = mid + 1;
        else hi = mid;
      }
      while (lo < runStarts.length && runStarts[lo] < end && runOwners[lo] === owner) lo++;
      if (lo < runStarts.length && runStarts[lo] < end) return runStarts[lo];
      return null;
    }
    let ownerOrder = Infinity;
    for (let i = 0; i < items.length; i++) {
      if (items[i].mapping === owner) { ownerOrder = items[i].order; break; }
    }
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= current) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < items.length; i++) {
      const item = items[i];
      if (item.start >= end) break;
      if (item.mapping !== owner && (item.size < owner.size || (item.size === owner.size && item.order < ownerOrder))) {
        return item.start;
      }
    }
    return null;
  }

  resolveVirtualMapping(address) {
    const a = typeof address === 'bigint' ? address : strictBigIntOrNull(address);
    if (a === null) return null;
    const owner = this._virtualMappingAt(a);
    if (!owner) return null;
    const delta = a - owner.address;
    const fileSize = owner.fileSize ?? 0n;
    const fileBacked = delta < fileSize;
    return {
      kind: fileBacked ? 'file' : 'zero',
      mapping: owner,
      offset: fileBacked ? owner.fileOffset + delta : null,
      available: fileBacked ? minBigInt(fileSize - delta, owner.size - delta) : owner.size - delta,
    };
  }

  addDataInCodeEntry(entry) {
    if (!entry || typeof entry !== 'object') throw new TypeError('DataInCode entry must be an object');
    const offset = Number(entry.offset);
    const length = Number(entry.length);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError('DataInCode entry offset must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new RangeError('DataInCode entry length must be a non-negative safe integer');
    }
    const kind = Number(entry.kind);
    const address = entry.address != null ? strictBigIntOrNull(entry.address) : null;
    const normalized = {
      offset,
      length,
      kind,
      kindName: entry.kindName || null,
      address,
    };
    this.dataInCode.push(normalized);
    this._dataInCodeLookup = null;
    this._dataInCodeSorted = null;
    return normalized;
  }

  isDataInCode(address) {
    const a = strictBigIntOrNull(address);
    if (a === null) return false;
    if (this._dataInCodeSorted === null) this._dataInCodeSorted = isDataInCodeAddressSorted(this.dataInCode);
    if (this._dataInCodeSorted) {
      if (!this._dataInCodeLookup) this._dataInCodeLookup = buildDataInCodeLookup(this.dataInCode);
      return lookupDataInCode(this._dataInCodeLookup, a) !== null;
    }
    for (const entry of this.dataInCode) {
      if (entry.address == null) continue;
      if (a >= entry.address && a < entry.address + BigInt(entry.length)) {
        return true;
      }
    }
    return false;
  }

  dataInCodeAt(address) {
    const a = strictBigIntOrNull(address);
    if (a === null) return null;
    if (this._dataInCodeSorted === null) this._dataInCodeSorted = isDataInCodeAddressSorted(this.dataInCode);
    if (this._dataInCodeSorted) {
      if (!this._dataInCodeLookup) this._dataInCodeLookup = buildDataInCodeLookup(this.dataInCode);
      return lookupDataInCode(this._dataInCodeLookup, a);
    }
    for (const entry of this.dataInCode) {
      if (entry.address == null) continue;
      if (a >= entry.address && a < entry.address + BigInt(entry.length)) {
        return entry;
      }
    }
    return null;
  }

  isInstructionAllowed(address) {
    const a = strictBigIntOrNull(address);
    if (a === null || a < 0n) return false;

    const rawSec = this.sectionAt(a);
    const sec = rawSec && this._isMappedSection(rawSec) ? rawSec : null;
    const seg = this.segmentAt(a);
    const isExecutable = Boolean(sec ? sec.perms?.execute : seg?.perms?.execute);
    if (!isExecutable) return false;

    const arch = (this.arch === 'arm64ec' && typeof this.archAt === 'function' ? this.archAt(a) : null) || this.arch;
    const alignment = (arch === 'arm64' || arch === 'arm64e' || arch === 'arm64_32') ? 4n : arch === 'arm' ? 2n : 1n;
    if (a % alignment !== 0n) return false;

    const instructionBytes = (arch === 'arm64' || arch === 'arm64e' || arch === 'arm64_32') ? 4n : arch === 'arm' ? 2n : 1n;
    const offStart = this.addressToOffset(a);
    const offEnd = this.addressToOffset(a + instructionBytes - 1n);
    if (offStart === null || offEnd === null) return false;
    if (instructionBytes > 1n && offEnd !== offStart + instructionBytes - 1n) return false;

    const instEnd = a + instructionBytes;
    if (this._dataInCodeSorted === null) this._dataInCodeSorted = isDataInCodeAddressSorted(this.dataInCode);
    if (this._dataInCodeSorted) {
      if (!this._dataInCodeLookup) this._dataInCodeLookup = buildDataInCodeLookup(this.dataInCode);
      if (dataInCodeOverlaps(this._dataInCodeLookup, a, instructionBytes)) return false;
    } else {
      for (const entry of this.dataInCode) {
        if (entry.address == null) continue;
        const dataStart = entry.address;
        const dataEnd = entry.address + BigInt(entry.length);
        if (a < dataEnd && instEnd > dataStart) {
          return false;
        }
      }
    }

    return true;
  }

  _virtualReadRequest(address, size) {
    const current = strictBigIntOrNull(address);
    const remaining = strictBigIntOrNull(size);
    if (current === null || remaining === null) return null;
    if (current < 0n || remaining < 0n || remaining > MAX_SAFE_INTEGER_BIGINT) return null;
    return { address: current, size: remaining };
  }

  _virtualReadMaterializationLimit() {
    let limit = this.maxVirtualReadBytes;
    if (!this.resourceBudget) return limit;
    const remaining = this.resourceBudget.remaining('residentBytes');
    if (remaining === Infinity) return limit;
    const budgetRemaining = typeof remaining === 'bigint'
      ? remaining
      : (typeof remaining === 'number' && Number.isSafeInteger(remaining) ? BigInt(remaining) : null);
    if (budgetRemaining === null || budgetRemaining < 0n || budgetRemaining > MAX_SAFE_INTEGER_BIGINT) {
      throw new TypeError('resourceBudget.remaining(\'residentBytes\') must return a non-negative safe integer, bigint, or Infinity');
    }
    limit = minBigInt(limit, budgetRemaining);
    return limit;
  }

  _assertVirtualReadMaterialization(size) {
    if (size === 0n) return;
    const limit = this._virtualReadMaterializationLimit();
    if (size > limit) throw new BinaryImageResourceLimitError(size, limit);
  }

  _virtualReadPlan(address, size, { materialize = false } = {}) {
    const request = this._virtualReadRequest(address, size);
    if (!request) return null;
    // Preserve the established fail-closed all-at-once limit while allowing
    // readVirtualChunks() to service larger logical ranges incrementally.
    if (materialize && request.size > BigInt(MAX_VIRTUAL_READ_BYTES)) return null;
    let current = request.address;
    let remaining = request.size;
    if (remaining === 0n) return [];
    const chunks = [];
    while (remaining > 0n) {
      const owner = this._virtualMappingAt(current);
      if (!owner) return null;
      const delta = current - owner.address;
      const vmAvailable = owner.size - delta;
      if (vmAvailable <= 0n) return null;
      const boundary = this._nextMappingBoundary(current, owner);
      const span = boundary === null ? vmAvailable : minBigInt(vmAvailable, boundary - current);
      if (span <= 0n) return null;
      const fileAvailable = delta < owner.fileSize ? minBigInt(owner.fileSize - delta, span) : 0n;
      const length = fileAvailable > 0n ? minBigInt(fileAvailable, remaining) : minBigInt(span, remaining);
      if (length <= 0n) return null;
      if (fileAvailable > 0n) chunks.push({ kind:'file', offset:owner.fileOffset + delta, length });
      else chunks.push({ kind:'zero', length });
      current += length;
      remaining -= length;
    }
    return chunks;
  }

  readVirtual(address, size) {
    if (!this.bytes) return null;
    const request = this._virtualReadRequest(address, size);
    if (!request) return null;
    const plan = this._virtualReadPlan(request.address, request.size, { materialize: true });
    if (!plan) return null;
    this._assertVirtualReadMaterialization(request.size);
    const out = new Uint8Array(Number(request.size));
    let cursor = 0;
    for (const chunk of plan) {
      const length = Number(chunk.length);
      if (chunk.kind === 'zero') { cursor += length; continue; }
      const off = Number(chunk.offset);
      if (!Number.isSafeInteger(off) || off < 0 || off > this.bytes.length || length > this.bytes.length - off) return null;
      out.set(this.bytes.subarray(off, off + length), cursor);
      cursor += length;
    }
    return out;
  }

  async readVirtualAsync(address, size, options = {}) {
    const signal = options?.signal || null;
    throwIfSignalAborted(signal);
    const resident = this.readVirtual(address, size);
    if (resident) return resident;
    if (!this.source) return null;
    const request = this._virtualReadRequest(address, size);
    if (!request) return null;
    const plan = this._virtualReadPlan(request.address, request.size, { materialize: true });
    if (!plan) return null;
    this._assertVirtualReadMaterialization(request.size);
    const out = new Uint8Array(Number(request.size));
    const sourceReadLimit = Number.isSafeInteger(this.source.maxReadLength) && this.source.maxReadLength > 0
      ? BigInt(this.source.maxReadLength)
      : null;
    let cursor = 0;
    for (const chunk of plan) {
      throwIfSignalAborted(signal);
      const length = Number(chunk.length);
      if (chunk.kind === 'zero') { cursor += length; continue; }
      if (chunk.offset < 0n || chunk.offset > this.fileSize || chunk.length > this.fileSize - chunk.offset) return null;
      let done = 0n;
      while (done < chunk.length) {
        throwIfSignalAborted(signal);
        const remaining = chunk.length - done;
        const take = sourceReadLimit == null ? remaining : minBigInt(remaining, sourceReadLimit);
        const bytes = await this.source.readExactly(chunk.offset + done, take, { signal });
        throwIfSignalAborted(signal);
        const expected = Number(take);
        if (!bytes || bytes.length !== expected) return null;
        out.set(bytes, cursor);
        cursor += expected;
        done += take;
      }
    }
    return out;
  }

  async *readVirtualChunks(address, size, options = {}) {
    const request = this._virtualReadRequest(address, size);
    if (!request || (!this.bytes && !this.source)) return;
    const requestedChunkLimit = virtualReadLimit(
      options.maxChunkLength,
      DEFAULT_MAX_VIRTUAL_READ_CHUNK_BYTES,
      'maxChunkLength',
    );
    if (request.size > 0n && requestedChunkLimit === 0n) {
      throw new BinaryImageResourceLimitError(request.size, 0n);
    }
    const materializationLimit = this._virtualReadMaterializationLimit();
    if (request.size > 0n && materializationLimit === 0n) {
      throw new BinaryImageResourceLimitError(request.size, 0n);
    }
    const chunkLimit = minBigInt(requestedChunkLimit, materializationLimit);
    const plan = this._virtualReadPlan(request.address, request.size);
    if (!plan) return;

    // Prove every file-backed span before yielding anything. Streaming must not publish a
    // valid prefix and only later discover that a subsequent virtual chunk points outside
    // the resident/source file backing.
    const residentLength = this.bytes == null
      ? null
      : (Number.isSafeInteger(this.bytes.length)
        ? BigInt(this.bytes.length)
        : (typeof this.bytes.size === 'bigint' ? this.bytes.size : null));
    const sourceLength = typeof this.source?.size === 'bigint' ? this.source.size : null;
    const sourceBackingSize = sourceLength == null ? this.fileSize : minBigInt(this.fileSize, sourceLength);
    for (const chunk of plan) {
      if (chunk.kind !== 'file') continue;
      const backingSize = residentLength ?? sourceBackingSize;
      if (chunk.offset < 0n || backingSize == null || chunk.offset > backingSize || chunk.length > backingSize - chunk.offset) return;
    }

    const sourceReadLimit = !this.bytes && Number.isSafeInteger(this.source?.maxReadLength) && this.source.maxReadLength > 0
      ? BigInt(this.source.maxReadLength)
      : null;
    const signal = options.signal || null;
    for (const chunk of plan) {
      let done = 0n;
      while (done < chunk.length) {
        throwIfSignalAborted(signal);
        const remaining = chunk.length - done;
        let take = minBigInt(remaining, chunkLimit);
        if (sourceReadLimit != null) take = minBigInt(take, sourceReadLimit);
        if (take <= 0n) throw new BinaryImageResourceLimitError(remaining, 0n);
        const length = Number(take);
        if (chunk.kind === 'zero') {
          yield new Uint8Array(length);
          done += take;
          continue;
        }
        const offset = chunk.offset + done;
        if (this.bytes) {
          const off = Number(offset);
          if (!Number.isSafeInteger(off) || off < 0) return;
          const bytes = this.bytes.subarray(off, off + length);
          if (!bytes || bytes.length !== length) return;
          yield bytes;
        } else {
          const bytes = await this.source.readExactly(offset, take, { signal });
          throwIfSignalAborted(signal);
          if (!bytes || bytes.length !== length) return;
          yield bytes;
        }
        done += take;
      }
    }
  }

  attachSource(source, { discardBytes = false } = {}) {
    this.source = source;
    this.fileSize = source.size;
    if (discardBytes) this.bytes = null;
    return this;
  }

  finalize(opts = null) {
    sortByAddressInPlace(this.segments);
    sortByAddressInPlace(this.sections);
    this._mappingLookups.segments = null;
    this._mappingLookups.sections = null;
    this._mappingLookups.virtual = null;
    this._mappingVersion += 1;
    this._mappingLookups.offsets = null;
    this._lastOffsetLookupEntry = null;
    this._mappingSorted.segments = true;
    this._mappingSorted.sections = true;
    sortByAddressInPlace(this.symbols);
    sortByAddressInPlace(this.exports);
    sortByAddressInPlace(this.relocations);
    this.functions = mergeFunctionSeeds(this.functions, { sections:this.sections, segments:this.segments, _consumeOwnedSeeds: opts?._consumeOwnedSeeds === true });
    if ((this.metadata?.hybrid || this.metadata?.isHybrid) && Array.isArray(this.functions)) {
      for (const f of this.functions) {
        if (f && f.address != null && !f.arch) {
          const a = this.archAt(f.address);
          if (a) f.arch = a;
        }
      }
    }
    this.imports = this.imports.length === 0 ? [] : dedupeImports(this.imports);
    this.libraries = this.libraries.length === 0 ? [] : [...new Set(this.libraries.filter(Boolean))];
    this._finalized = true;
    return this;
  }

  summary() {
    return {
      format: this.format,
      arch: this.arch,
      bits: this.bits,
      endian: this.endian,
      platform: this.platform,
      imageBase: this.imageBase,
      entrypoint: this.entrypoint,
      segments: this.segments.length,
      sections: this.sections.length,
      imports: this.imports.length,
      exports: this.exports.length,
      symbols: this.symbols.length,
      relocations: this.relocations.length,
      relocationTargets: this.relocationTargets.length,
      functions: this.functions.length,
      libraries: this.libraries.length,
      warnings: [...this.warnings],
    };
  }

  toJSON() {
    const seen = new WeakSet();
    const convert = (v, depth = 0) => {
      if (typeof v === 'bigint') return v < 0n ? '-0x' + (-v).toString(16).toUpperCase() : '0x' + v.toString(16).toUpperCase();
      if (v && typeof v === 'object') {
        if (depth >= 64 || seen.has(v)) return '[Circular]';
        seen.add(v);
        try {
          if (Array.isArray(v)) return v.map((item) => convert(item, depth + 1));
          const out = {};
          for (const [k, x] of Object.entries(v)) Object.defineProperty(out, k, { value: convert(x, depth + 1), enumerable: true, configurable: true, writable: true });
          return out;
        } finally {
          seen.delete(v);
        }
      }
      return v;
    };
    return convert({
      ...this.summary(),
      libraries: this.libraries,
      segments: this.segments,
      sections: this.sections,
      imports: this.imports,
      exports: this.exports,
      symbols: this.symbols,
      relocations: this.relocations,
      relocationTargets: this.relocationTargets,
      functions: this.functions,
      metadata: this.metadata,
    });
  }
}

function compareByAddress(a, b) {
  const aa = a?.address;
  const bb = b?.address;
  if (aa == null && bb == null) return 0;
  if (aa == null) return 1;
  if (bb == null) return -1;
  return aa < bb ? -1 : aa > bb ? 1 : 0;
}

function sortByAddressInPlace(arr) {
  const len = arr.length;
  if (len <= 1) return;
  let prevAddr = arr[0]?.address;
  let prevNull = prevAddr == null;
  for (let i = 1; i < len; i++) {
    const addr = arr[i]?.address;
    const isNull = addr == null;
    if (prevNull) {
      if (!isNull) {
        arr.sort(compareByAddress);
        return;
      }
    } else if (!isNull && addr < prevAddr) {
      arr.sort(compareByAddress);
      return;
    }
    prevAddr = addr;
    prevNull = isNull;
  }
}

const EXACT_FUNCTION_START_SOURCES = Object.freeze(Object.assign(Object.create(null), {
  entrypoint: true, export: true, exception: true, unwind: true, function_starts: true,
  'tls-callback': true, 'guard-cf': true, constructor: true,
}));

const ELF_LOADER_ENTRY_CONTRACTS = new Set(['DT_INIT', 'DT_FINI']);
const EMPTY_LOADER_ENTRY_CONTRACTS = Object.freeze([]);
const MAX_SAFE_BIGINT = 9007199254740991n;
const MAX_SORTED_RUNS = 16;

function normalizedLoaderEntryContracts(value, sourceEvidence = []) {
  const raw = Array.isArray(value) ? value : value == null ? [] : [value];
  const sources = new Set((Array.isArray(sourceEvidence) ? sourceEvidence : [sourceEvidence])
    .filter((item) => typeof item === 'string'));
  return [...new Set(raw.filter((item) => ELF_LOADER_ENTRY_CONTRACTS.has(item)))]
    .filter((item) => item === 'DT_INIT' ? sources.has('dt-init') : sources.has('dt-fini'))
    .sort();
}

function normalizedLoaderAnalysisWindow(raw, address, contracts) {
  if (!raw || typeof raw !== 'object' || !contracts.length) return null;
  if (raw.kind !== 'elf-loader-entry-section') return null;
  const start = strictBigIntOrNull(raw.start);
  const end = strictBigIntOrNull(raw.end);
  if (start === null || end === null || start !== address || end <= start) return null;
  const sectionIndex = raw.sectionIndex == null ? null : Number(raw.sectionIndex);
  if (sectionIndex != null && (!Number.isSafeInteger(sectionIndex) || sectionIndex < 0)) return null;
  const provenance = typeof raw.provenance === 'string' && raw.provenance.trim()
    ? raw.provenance.trim()
    : 'ELF loader entry section analysis window';
  return { kind:'elf-loader-entry-section', start, end, sectionIndex, provenance };
}

export function functionSeed(address, opts = {}) {
  const canonicalAddress = typeof address === 'bigint' ? address : strictBigIntOrNull(address);
  if (canonicalAddress === null) throw new TypeError('function-seed-address-must-be-exact-integer');
  const rawSize = opts.size;
  const size = rawSize == null ? null : (typeof rawSize === 'bigint' ? rawSize : strictBigIntOrNull(rawSize));
  if (rawSize != null && size === null) throw new TypeError('function-seed-size-must-be-exact-integer');
  const rawEnd = opts.end;
  const end = rawEnd == null ? null : (typeof rawEnd === 'bigint' ? rawEnd : strictBigIntOrNull(rawEnd));
  if (rawEnd != null && end === null) throw new TypeError('function-seed-end-must-be-exact-integer');
  const source = opts.source || 'heuristic';
  const rawConf = opts.confidence;
  const confidence = (typeof rawConf === 'number' && rawConf > 0 && rawConf <= 1)
    ? rawConf
    : finiteConfidence(rawConf, 0.5);
  const hasExtent = size !== null || end !== null;
  const rawContracts = opts.loaderEntryContracts ?? opts.loaderEntryContract;
  const loaderEntryContracts = (rawContracts == null || rawContracts === EMPTY_LOADER_ENTRY_CONTRACTS || (Array.isArray(rawContracts) && rawContracts.length === 0))
    ? EMPTY_LOADER_ENTRY_CONTRACTS
    : normalizedLoaderEntryContracts(rawContracts, source);
  const analysisWindow = (opts.analysisWindow != null && loaderEntryContracts.length > 0)
    ? normalizedLoaderAnalysisWindow(opts.analysisWindow, canonicalAddress, loaderEntryContracts)
    : null;
  const rawExactConf = opts.exactFunctionStartConfidence;
  const exactFunctionStartConfidence = rawExactConf == null
    ? (opts.exactFunctionStart === true || EXACT_FUNCTION_START_SOURCES[source] === true ? confidence : null)
    : ((typeof rawExactConf === 'number' && rawExactConf > 0 && rawExactConf <= 1) ? rawExactConf : finiteConfidence(rawExactConf, 0));
  const rawExtConf = opts.extentConfidence;
  const extentConfidence = rawExtConf == null
    ? (hasExtent ? confidence : null)
    : ((typeof rawExtConf === 'number' && rawExtConf > 0 && rawExtConf <= 1) ? rawExtConf : finiteConfidence(rawExtConf, 0.5));
  return {
    address: canonicalAddress, size, end, name: opts.name || null,
    source, confidence, kind: opts.kind || 'function',
    exactFunctionStart: opts.exactFunctionStart === true,
    exactFunctionStartConfidence,
    functionStartEvidence: opts.functionStartEvidence || null,
    loaderEntryContracts,
    analysisWindow,
    extentSource: opts.extentSource || (hasExtent ? source : null),
    extentConfidence,
    extentInherited: !!opts.extentInherited,
    callingConvention: opts.callingConvention || null,
    abiMetadata: opts.abiMetadata == null ? null : { ...opts.abiMetadata },
    arch: opts.arch || null,
  };
}


export function createMonotonicRegionLookup(regions) {
  const ordered = [];
  for (let order = 0; order < regions.length; order++) {
    const region = regions[order];
    if (!region || region.address == null || region.size == null) continue;
    const start = typeof region.address === 'bigint' ? region.address : BigInt(region.address);
    const size = typeof region.size === 'bigint' ? region.size : BigInt(region.size);
    if (size <= 0n) continue;
    ordered.push({ region, order, start, size, end: start + size });
  }
  ordered.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.order - b.order);

  const heap = createSizeOrderMinHeap();
  const len = ordered.length;
  let cursor = 0;
  let lastAddress = null;
  let nextStart = len > 0 ? ordered[0].start : null;
  let topEntry = null;

  const reset = () => {
    cursor = 0;
    heap.clear();
    lastAddress = null;
    nextStart = len > 0 ? ordered[0].start : null;
    topEntry = null;
  };

  return (address) => {
    const value = typeof address === 'bigint' ? address : BigInt(address);
    if (lastAddress !== null) {
      if (value >= lastAddress) {
        if (topEntry !== null && value < topEntry.end && (nextStart === null || value < nextStart)) {
          lastAddress = value;
          return topEntry.region;
        }
      } else {
        reset();
      }
    }
    lastAddress = value;
    while (cursor < len && ordered[cursor].start <= value) heap.push(ordered[cursor++]);
    nextStart = cursor < len ? ordered[cursor].start : null;
    while (heap.size() > 0 && heap.top().end <= value) heap.pop();
    topEntry = heap.top() || null;
    return topEntry ? topEntry.region : null;
  };
}

const SEED_SOURCE_RANK = Object.freeze(Object.assign(Object.create(null), {
  symbol: 5, 'ifunc-resolver': 5, exception: 4, unwind: 4, function_starts: 4,
  constructor: 4, export: 3, entrypoint: 2, heuristic: 1,
}));

function hasSeedSource(seed, target) {
  const srcs = seed.sources;
  if (srcs == null) return seed.source === target;
  if (Array.isArray(srcs)) return srcs[0] === target || srcs.includes(target);
  if (srcs instanceof Set) return srcs.has(target);
  return seed.source === target;
}

function finalizeNewSeed(f0, address, size, end, confidence, exactFunctionStartConfidence, loaderEntryContracts, analysisWindow, extentConfidenceVal, extentSourceVal, consumeOwned) {
  if (consumeOwned) {
    if (f0.address !== address) f0.address = address;
    if (f0.size !== size) f0.size = size;
    if (f0.end !== end) f0.end = end;
    if (f0.confidence !== confidence) f0.confidence = confidence;
    if (f0.exactFunctionStartConfidence !== exactFunctionStartConfidence) f0.exactFunctionStartConfidence = exactFunctionStartConfidence;
    if (f0.loaderEntryContracts !== loaderEntryContracts) f0.loaderEntryContracts = loaderEntryContracts;
    if (f0.analysisWindow !== analysisWindow) f0.analysisWindow = analysisWindow;
    if (f0.extentConfidence !== extentConfidenceVal) f0.extentConfidence = extentConfidenceVal;
    if (extentSourceVal !== undefined && f0.extentSource !== extentSourceVal) f0.extentSource = extentSourceVal;
    return f0;
  }
  const f = {
    ...f0,
    address,
    size,
    end,
    confidence,
    exactFunctionStartConfidence,
    loaderEntryContracts,
    analysisWindow,
    extentConfidence: extentConfidenceVal,
  };
  if (extentSourceVal !== undefined) f.extentSource = extentSourceVal;
  return f;
}

function mergeDuplicateSeed(prev, f0, address, size, end, confidence, exactFunctionStartConfidence, loaderEntryContracts, analysisWindow, extentConfidenceVal, extentSourceVal, consumeOwned) {
  const prevRank = SEED_SOURCE_RANK[prev.source] || 0;
  const curRank = SEED_SOURCE_RANK[f0.source] || 0;
  const fWins = curRank > prevRank || (curRank === prevRank && (confidence || 0) > (prev.confidence || 0));
  let best;
  if (fWins) {
    if (consumeOwned && f0 !== prev) {
      best = f0;
      if (best.address !== address) best.address = address;
      if (best.size !== size) best.size = size;
      if (best.end !== end) best.end = end;
      if (best.confidence !== confidence) best.confidence = confidence;
      if (best.exactFunctionStartConfidence !== exactFunctionStartConfidence) best.exactFunctionStartConfidence = exactFunctionStartConfidence;
      if (best.loaderEntryContracts !== loaderEntryContracts) best.loaderEntryContracts = loaderEntryContracts;
      if (best.analysisWindow !== analysisWindow) best.analysisWindow = analysisWindow;
      if (best.extentConfidence !== extentConfidenceVal) best.extentConfidence = extentConfidenceVal;
      if (extentSourceVal !== undefined && best.extentSource !== extentSourceVal) best.extentSource = extentSourceVal;
    } else {
      best = {
        ...f0,
        address,
        size,
        end,
        confidence,
        exactFunctionStartConfidence,
        loaderEntryContracts,
        analysisWindow,
        extentConfidence: extentConfidenceVal,
      };
      if (extentSourceVal !== undefined) best.extentSource = extentSourceVal;
    }
    if (!best.name && prev.name) best.name = prev.name;
    if (!best.functionStartEvidence) best.functionStartEvidence = prev.functionStartEvidence || null;
    if (!best.callingConvention && prev.callingConvention) best.callingConvention = prev.callingConvention;
    if (!best.abiMetadata && prev.abiMetadata) best.abiMetadata = { ...prev.abiMetadata };
    if (!best.arch && prev.arch) best.arch = prev.arch;
  } else {
    best = prev;
    if (!best.name && f0.name) best.name = f0.name;
    if (!best.functionStartEvidence) best.functionStartEvidence = f0.functionStartEvidence || null;
    if (!best.callingConvention && f0.callingConvention) best.callingConvention = f0.callingConvention;
    if (!best.abiMetadata && f0.abiMetadata) best.abiMetadata = { ...f0.abiMetadata };
    if (!best.arch && f0.arch) best.arch = f0.arch;
  }
  const prevContracts = prev.loaderEntryContracts;
  if ((!prevContracts || prevContracts.length === 0) && loaderEntryContracts.length === 0) {
    if (best.loaderEntryContracts !== EMPTY_LOADER_ENTRY_CONTRACTS) {
      best.loaderEntryContracts = EMPTY_LOADER_ENTRY_CONTRACTS;
    }
  } else {
    best.loaderEntryContracts = [...new Set([
      ...(prevContracts || []),
      ...loaderEntryContracts,
    ])].filter((item) => ELF_LOADER_ENTRY_CONTRACTS.has(item)).sort();
  }
  const otherWindowRaw = fWins ? prev.analysisWindow : analysisWindow;
  if (best.analysisWindow == null && otherWindowRaw == null) {
    if (best.analysisWindow !== null) best.analysisWindow = null;
  } else {
    const bestWindow = normalizedLoaderAnalysisWindow(best.analysisWindow, best.address, best.loaderEntryContracts);
    const otherWindow = normalizedLoaderAnalysisWindow(otherWindowRaw, best.address, best.loaderEntryContracts);
    if (bestWindow && otherWindow && (bestWindow.end !== otherWindow.end || bestWindow.sectionIndex !== otherWindow.sectionIndex)) {
      best.analysisWindow = null;
      best.analysisWindowConflict = true;
    } else {
      best.analysisWindow = bestWindow || otherWindow || null;
    }
  }
  let inheritedExtent = false;
  const bestHasExtent = best.size != null || best.end != null;
  const otherSize = fWins ? prev.size : size;
  const otherEnd = fWins ? prev.end : end;
  const otherHasExtent = otherSize != null || otherEnd != null;
  if (!bestHasExtent && otherHasExtent) {
    best.size = otherSize ?? null;
    best.end = otherEnd ?? null;
    inheritedExtent = true;
  }
  if (inheritedExtent) {
    best.extentSource = fWins ? (prev.extentSource || prev.source || 'unknown') : (extentSourceVal || f0.source || 'unknown');
    best.extentConfidence = fWins ? Number(prev.extentConfidence ?? prev.confidence ?? 0) : Number(extentConfidenceVal ?? confidence ?? 0);
    best.extentInherited = true;
  } else if ((best.size != null || best.end != null) && !best.extentSource) {
    best.extentSource = best.source || 'unknown';
    best.extentConfidence = Number(best.confidence ?? 0);
  }
  const prevSrcs = prev.sources;
  const fSrcs = f0.sources;
  if (!prevSrcs && !fSrcs) {
    best.sources = prev.source === f0.source ? [prev.source] : [prev.source, f0.source];
  } else {
    const mergedSrcs = [];
    if (prevSrcs) {
      for (const s of prevSrcs) {
        if (!mergedSrcs.includes(s)) mergedSrcs.push(s);
      }
    } else {
      mergedSrcs.push(prev.source);
    }
    if (fSrcs) {
      for (const s of fSrcs) {
        if (!mergedSrcs.includes(s)) mergedSrcs.push(s);
      }
    } else if (!mergedSrcs.includes(f0.source)) {
      mergedSrcs.push(f0.source);
    }
    best.sources = mergedSrcs;
  }
  const prevExConf = prev.exactFunctionStartConfidence;
  const prevExOk = Number.isFinite(prevExConf);
  const fExOk = Number.isFinite(exactFunctionStartConfidence);
  best.exactFunctionStartConfidence = prevExOk && fExOk
    ? (prevExConf >= exactFunctionStartConfidence ? prevExConf : exactFunctionStartConfidence)
    : (prevExOk ? prevExConf : (fExOk ? exactFunctionStartConfidence : null));
  // Exactness authority and its confidence must come from the SAME evidence
  // record: adopting the exact marker of one seed while inflating the merged
  // confidence with an unrelated seed's score would synthesize
  // exactFunctionStart+high-confidence evidence that neither input carried
  // (#5950).
  const prevExact = !!prev.exactFunctionStart;
  const curExact = !!f0.exactFunctionStart;
  if (prevExact && curExact) {
    // Both records carry the exact marker: their confidences agree in kind.
    best.exactFunctionStart = true;
    best.confidence = Math.max(prev.confidence || 0, confidence || 0);
  } else if (prevExact) {
    best.exactFunctionStart = true;
    best.confidence = prev.confidence || 0;
  } else if (curExact) {
    best.exactFunctionStart = true;
    best.confidence = confidence || 0;
  } else {
    best.exactFunctionStart = false;
    best.confidence = Math.max(prev.confidence || 0, confidence || 0);
  }
  return best;
}

export function mergeFunctionSeeds(input, context = {}) {
  const consumeOwned = context?._consumeOwnedSeeds === true;
  let out;

  // Fast path: when input is an array of >= 64 BigInt-addressed seeds partitioned
  // into <= MAX_SORTED_RUNS non-decreasing runs (e.g. Mach-O/ELF/PE parser output),
  // perform a stable K-way merge directly into sorted `out` without Map hashing,
  // HeapNumber conversion, or a post-merge sort.
  let useRunMerge = Array.isArray(input) && input.length >= 64;
  let runStarts = null;
  let runEnds = null;
  let runCount = 0;
  let maxRunLen = 0;
  if (useRunMerge) {
    runStarts = new Int32Array(MAX_SORTED_RUNS);
    runEnds = new Int32Array(MAX_SORTED_RUNS);
    let prevA = null;
    runStarts[0] = 0;
    runCount = 1;
    for (let i = 0; i < input.length; i++) {
      const f0 = input[i];
      if (f0 == null || typeof f0.address !== 'bigint') {
        useRunMerge = false;
        break;
      }
      const a = f0.address;
      if (prevA !== null && a < prevA) {
        const rLen = i - runStarts[runCount - 1];
        if (rLen > maxRunLen) maxRunLen = rLen;
        runEnds[runCount - 1] = i;
        if (runCount >= MAX_SORTED_RUNS) {
          // PR #10239 (tests/chained-imports-unwind-budget.test.mjs): a
          // disordered export tail on YWP forced all 293,794 starts into
          // a Map. Stable sorting owned, canonical rows keeps equal-address
          // evidence in input order and lets the same merge consume one run.
          useRunMerge = consumeOwned;
          for (let j = i + 1; useRunMerge && j < input.length; j++) {
            if (typeof input[j]?.address !== 'bigint') useRunMerge = false;
          }
          if (useRunMerge) {
            input = input.slice().sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
            runCount = 1;
          }
          break;
        }
        runStarts[runCount] = i;
        runCount++;
      }
      prevA = a;
    }
    if (useRunMerge) {
      const rLen = input.length - runStarts[runCount - 1];
      if (rLen > maxRunLen) maxRunLen = rLen;
      runEnds[runCount - 1] = input.length;
    }
  }

  if (useRunMerge) {
    out = new Array(maxRunLen);
    let outIdx = 0;
    let activeCount = runCount;
    const rCur = new Int32Array(activeCount);
    const rEnd = new Int32Array(activeCount);
    const rAddr = new Array(activeCount);
    for (let r = 0; r < activeCount; r++) {
      rCur[r] = runStarts[r];
      rEnd[r] = runEnds[r];
      rAddr[r] = input[runStarts[r]].address;
    }
    let lastOut = null;
    let lastAddr = null;
    while (activeCount > 0) {
      let bestR = 0;
      if (activeCount === 2) {
        if (rAddr[1] < rAddr[0]) bestR = 1;
      } else if (activeCount > 2) {
        let bestAddr = rAddr[0];
        for (let r = 1; r < activeCount; r++) {
          if (rAddr[r] < bestAddr) {
            bestAddr = rAddr[r];
            bestR = r;
          }
        }
      }
      const idx = rCur[bestR];
      const f0 = input[idx];
      const address = rAddr[bestR];
      const nextIdx = idx + 1;
      if (nextIdx < rEnd[bestR]) {
        rCur[bestR] = nextIdx;
        rAddr[bestR] = input[nextIdx].address;
      } else {
        activeCount--;
        for (let r = bestR; r < activeCount; r++) {
          rCur[r] = rCur[r + 1];
          rEnd[r] = rEnd[r + 1];
          rAddr[r] = rAddr[r + 1];
        }
      }

      // Ultra-fast path for owned seeds already normalized by functionSeed()
      if (
        consumeOwned
        && f0.size === null
        && f0.end === null
        && f0.loaderEntryContracts === EMPTY_LOADER_ENTRY_CONTRACTS
        && f0.analysisWindow === null
        && f0.extentConfidence === null
      ) {
        const rawConf = f0.confidence;
        const rawExactConf = f0.exactFunctionStartConfidence;
        if (
          typeof rawConf === 'number' && rawConf > 0 && rawConf <= 1
          && typeof rawExactConf === 'number' && rawExactConf > 0 && rawExactConf <= 1
        ) {
          if (lastOut === null || lastAddr !== address) {
            out[outIdx++] = f0;
            lastOut = f0;
            lastAddr = address;
            continue;
          }
          // Fast duplicate merge when incoming seed loses rank/confidence and adds only source
          const prevRank = SEED_SOURCE_RANK[lastOut.source] || 0;
          const curRank = SEED_SOURCE_RANK[f0.source] || 0;
          if (
            !(curRank > prevRank || (curRank === prevRank && rawConf > (lastOut.confidence || 0)))
            && !f0.name
            && !f0.functionStartEvidence
            && !f0.callingConvention
            && !f0.abiMetadata
            && !f0.arch
            && !lastOut.exactFunctionStart
            && !f0.exactFunctionStart
            && lastOut.sources == null
            && f0.sources == null
            && lastOut.loaderEntryContracts === EMPTY_LOADER_ENTRY_CONTRACTS
            && lastOut.analysisWindow === null
          ) {
            lastOut.sources = lastOut.source === f0.source ? [lastOut.source] : [lastOut.source, f0.source];
            const prevExConf = lastOut.exactFunctionStartConfidence;
            if (typeof prevExConf === 'number' && Number.isFinite(prevExConf)) {
              if (rawExactConf > prevExConf) lastOut.exactFunctionStartConfidence = rawExactConf;
            } else {
              lastOut.exactFunctionStartConfidence = rawExactConf;
            }
            lastOut.exactFunctionStart = false;
            if (rawConf > (lastOut.confidence || 0)) lastOut.confidence = rawConf;
            continue;
          }
          const best = mergeDuplicateSeed(
            lastOut, f0, address, null, null, rawConf, rawExactConf,
            EMPTY_LOADER_ENTRY_CONTRACTS, null, null, f0.extentSource, true,
          );
          if (best !== lastOut) {
            out[outIdx - 1] = best;
            lastOut = best;
          }
          continue;
        }
      }

      const rawSize = f0.size;
      const size = rawSize == null ? null : (typeof rawSize === 'bigint' ? rawSize : strictBigIntOrNull(rawSize));
      const rawEnd = f0.end;
      const end = rawEnd == null ? null : (typeof rawEnd === 'bigint' ? rawEnd : strictBigIntOrNull(rawEnd));
      if ((rawSize != null && size === null) || (rawEnd != null && end === null)) continue;
      const rawConf = f0.confidence;
      const confidence = (typeof rawConf === 'number' && rawConf > 0 && rawConf <= 1)
        ? rawConf
        : finiteConfidence(rawConf, 0.5);
      const rawExactConf = f0.exactFunctionStartConfidence;
      const exactFunctionStartConfidence = rawExactConf != null
        ? ((typeof rawExactConf === 'number' && rawExactConf > 0 && rawExactConf <= 1) ? rawExactConf : finiteConfidence(rawExactConf, 0))
        : ((f0.exactFunctionStart === true || (!Array.isArray(f0.sources) && EXACT_FUNCTION_START_SOURCES[f0.source] === true)) ? confidence : null);
      const rawContracts = f0.loaderEntryContracts ?? f0.loaderEntryContract;
      const loaderEntryContracts = (rawContracts === EMPTY_LOADER_ENTRY_CONTRACTS || rawContracts == null || (Array.isArray(rawContracts) && rawContracts.length === 0))
        ? EMPTY_LOADER_ENTRY_CONTRACTS
        : normalizedLoaderEntryContracts(
          rawContracts,
          [f0.source, ...(Array.isArray(f0.sources) ? f0.sources : [])],
        );
      const analysisWindow = (f0.analysisWindow != null && loaderEntryContracts.length > 0)
        ? normalizedLoaderAnalysisWindow(f0.analysisWindow, address, loaderEntryContracts)
        : null;
      const hasExtent = size !== null || end !== null;
      const rawExtConf = f0.extentConfidence;
      const extentConfidenceVal = rawExtConf == null
        ? (hasExtent ? Number(confidence ?? 0) : null)
        : ((typeof rawExtConf === 'number' && rawExtConf > 0 && rawExtConf <= 1) ? rawExtConf : finiteConfidence(rawExtConf, 0.5));
      const extentSourceVal = hasExtent ? (f0.extentSource || f0.source || 'unknown') : f0.extentSource;

      if (lastOut !== null && lastAddr === address) {
        const best = mergeDuplicateSeed(
          lastOut, f0, address, size, end, confidence, exactFunctionStartConfidence,
          loaderEntryContracts, analysisWindow, extentConfidenceVal, extentSourceVal, consumeOwned,
        );
        if (best !== lastOut) {
          out[outIdx - 1] = best;
          lastOut = best;
        }
      } else {
        const f = finalizeNewSeed(
          f0, address, size, end, confidence, exactFunctionStartConfidence,
          loaderEntryContracts, analysisWindow, extentConfidenceVal, extentSourceVal, consumeOwned,
        );
        out[outIdx++] = f;
        lastOut = f;
        lastAddr = address;
      }
    }
    if (out.length !== outIdx) out.length = outIdx;
  } else {
    const m = new Map();
    for (const f0 of input || []) {
      if (f0 == null || f0.address == null) continue;
      const address = typeof f0.address === 'bigint' ? f0.address : strictBigIntOrNull(f0.address);
      if (address === null) continue;
      const rawSize = f0.size;
      const size = rawSize == null ? null : (typeof rawSize === 'bigint' ? rawSize : strictBigIntOrNull(rawSize));
      const rawEnd = f0.end;
      const end = rawEnd == null ? null : (typeof rawEnd === 'bigint' ? rawEnd : strictBigIntOrNull(rawEnd));
      // Raw providers may use exact numbers or numeric strings, but structured,
      // fractional, unsafe, and malformed extents are not promoted through
      // BigInt() coercion. Drop that seed at the canonical boundary (#5891).
      if ((rawSize != null && size === null) || (rawEnd != null && end === null)) continue;
      const rawConf = f0.confidence;
      const confidence = (typeof rawConf === 'number' && rawConf > 0 && rawConf <= 1)
        ? rawConf
        : finiteConfidence(rawConf, 0.5);
      const rawExactConf = f0.exactFunctionStartConfidence;
      const exactFunctionStartConfidence = rawExactConf != null
        ? ((typeof rawExactConf === 'number' && rawExactConf > 0 && rawExactConf <= 1) ? rawExactConf : finiteConfidence(rawExactConf, 0))
        : ((f0.exactFunctionStart === true || (!Array.isArray(f0.sources) && EXACT_FUNCTION_START_SOURCES[f0.source] === true)) ? confidence : null);
      const rawContracts = f0.loaderEntryContracts ?? f0.loaderEntryContract;
      const loaderEntryContracts = (rawContracts === EMPTY_LOADER_ENTRY_CONTRACTS || rawContracts == null || (Array.isArray(rawContracts) && rawContracts.length === 0))
        ? EMPTY_LOADER_ENTRY_CONTRACTS
        : normalizedLoaderEntryContracts(
          rawContracts,
          [f0.source, ...(Array.isArray(f0.sources) ? f0.sources : [])],
        );
      const analysisWindow = (f0.analysisWindow != null && loaderEntryContracts.length > 0)
        ? normalizedLoaderAnalysisWindow(f0.analysisWindow, address, loaderEntryContracts)
        : null;
      // Safe-integer Number key avoids V8 BigInt Map hashing overhead on 100k+ seeds (exact 1:1 with BigInt).
      const k = (address >= 0n && address <= MAX_SAFE_BIGINT) ? Number(address) : address;
      const prev = m.get(k);
      const hasExtent = size !== null || end !== null;
      const rawExtConf = f0.extentConfidence;
      const extentConfidenceVal = rawExtConf == null
        ? (hasExtent ? Number(confidence ?? 0) : null)
        : ((typeof rawExtConf === 'number' && rawExtConf > 0 && rawExtConf <= 1) ? rawExtConf : finiteConfidence(rawExtConf, 0.5));
      const extentSourceVal = hasExtent ? (f0.extentSource || f0.source || 'unknown') : f0.extentSource;
      if (!prev) {
        m.set(k, finalizeNewSeed(
          f0, address, size, end, confidence, exactFunctionStartConfidence,
          loaderEntryContracts, analysisWindow, extentConfidenceVal, extentSourceVal, consumeOwned,
        ));
        continue;
      }
      const best = mergeDuplicateSeed(
        prev, f0, address, size, end, confidence, exactFunctionStartConfidence,
        loaderEntryContracts, analysisWindow, extentConfidenceVal, extentSourceVal, consumeOwned,
      );
      if (best !== prev) m.set(k, best);
    }
    out = new Array(m.size);
    let outIdx = 0;
    let alreadySorted = true;
    let prevAddr = null;
    for (const val of m.values()) {
      if (prevAddr !== null && val.address < prevAddr) alreadySorted = false;
      prevAddr = val.address;
      out[outIdx++] = val;
    }
    if (!alreadySorted) {
      out.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
    }
  }

  const regions = [...(context.sections || []), ...(context.segments || [])]
    .filter((r) => r && r.address != null && r.size != null && BigInt(r.size) > 0n && r.perms?.execute)
    .sort((a,b) => BigInt(a.size) < BigInt(b.size) ? -1 : BigInt(a.size) > BigInt(b.size) ? 1 : 0);
  const hasRegions = regions.length > 0;
  const regionFor = hasRegions ? createMonotonicRegionLookup(regions) : null;
  let cachedRegionIdx = -1;
  let cachedRegionAddr = null;
  let cachedRegionVal = null;
  let cachedEndRegion = null;
  let cachedEndVal = 0n;
  let cachedFnStartsIdx = -1;
  let cachedFnStartsVal = false;
  const outLen = out.length;
  for (let i = 0; i < outLen; i++) {
    const f = out[i];
    if (f.end == null && f.size != null) f.end = f.address + f.size;
    if (f.size == null && f.end != null && f.end > f.address) f.size = f.end - f.address;
    if (f.size == null && i + 1 < outLen) {
      const next = out[i + 1];
      if (next.address > f.address) {
        const curFnStarts = cachedFnStartsIdx === i ? cachedFnStartsVal : hasSeedSource(f, 'function_starts');
        const nextFnStarts = hasSeedSource(next, 'function_starts');
        cachedFnStartsIdx = i + 1;
        cachedFnStartsVal = nextFnStarts;
        if (curFnStarts && nextFnStarts) {
          const delta = next.address - f.address;
          if (delta <= 0x1000000n) {
            let currentRegion = null;
            let sameCanonicalRegion = true;
            if (hasRegions) {
              currentRegion = (cachedRegionIdx === i && cachedRegionAddr === f.address) ? cachedRegionVal : regionFor(f.address);
              const nextRegion = regionFor(next.address);
              cachedRegionIdx = i + 1;
              cachedRegionAddr = next.address;
              cachedRegionVal = nextRegion;
              sameCanonicalRegion = currentRegion != null && currentRegion === nextRegion;
            }
            let withinRegionEnd = true;
            if (currentRegion) {
              if (currentRegion !== cachedEndRegion) {
                cachedEndRegion = currentRegion;
                cachedEndVal = (typeof currentRegion.address === 'bigint' ? currentRegion.address : BigInt(currentRegion.address))
                  + (typeof currentRegion.size === 'bigint' ? currentRegion.size : BigInt(currentRegion.size));
              }
              withinRegionEnd = next.address <= cachedEndVal;
            }
            if (sameCanonicalRegion && withinRegionEnd) {
              f.size = delta; f.end = next.address;
              f.extentInferred = true;
              const fc = f.confidence;
              f.extentConfidence = typeof fc === 'number' ? (fc < 0.35 ? fc : 0.35) : Math.min(0.35, Number(fc ?? 0.35));
              f.extentSource = 'next-function-start';
            }
          }
        }
      }
    }
  }
  return out;
}

function dedupeImports(input) {
  const byKey = new Map();
  const out = [];
  for (const i of input || []) {
    const key = importIdentityKey(i);
    const prev = key === null ? undefined : byKey.get(key);
    if (prev) {
      if (prev.address == null && i.address != null) prev.address = i.address;
      if (!prev.source && i.source) prev.source = i.source;
      if (i.sites) prev.sites.push(...i.sites);
      continue;
    }
    const record = { ...i, sites: i.sites ? [...i.sites] : [] };
    out.push(record);
    if (key !== null) byKey.set(key, record);
  }
  for (const i of out) {
    if (i.sites) {
      const seen = new Set();
      i.sites = i.sites.filter((s) => {
        const key = siteIdentityKey(s);
        if (key === null) return true;
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
    }
  }
  return out;
}
