import { functionSeed } from './model.js';
import { parseCHPELoadConfig } from './pe-chpe.js';

export const PE_METADATA_LIMITS = Object.freeze({
  inputBytes: 64 * 1024 * 1024,
  records: 250_000,
  objects: 500_000,
  stringBytes: 16 * 1024 * 1024,
  operations: 2_000_000,
  estimatedHeapBytes: 96 * 1024 * 1024,
  // Wall-clock stops made parse output depend on host speed. Work is strictly
  // bounded by the deterministic count/byte/operation limits above; a wall-clock
  // stop applies only when a caller explicitly requests an opt-in wallClockMs.
  wallClockMs: Infinity,
});

const PE_MAX_WARNINGS = 2048;
const PE_WARNING_SETS = new WeakMap();
const PE_REASON_SETS = new WeakMap();

function pushPEWarning(image, warning) {
  if (!warning) return;
  let seen = PE_WARNING_SETS.get(image);
  if (!seen) {
    seen = new Set(image.warnings || []);
    PE_WARNING_SETS.set(image, seen);
  }
  if (seen.has(warning)) return;
  if (image.warnings.length >= PE_MAX_WARNINGS) return;
  seen.add(warning);
  image.warnings.push(warning);
}

function markPEPartial(image, reason, warning = null) {
  image.metadata ||= {};
  image.metadata.peMetadata ||= { complete: true, reasons: [] };
  image.metadata.peMetadata.complete = false;
  let reasonSet = PE_REASON_SETS.get(image);
  if (!reasonSet) {
    reasonSet = new Set(image.metadata.peMetadata.reasons);
    PE_REASON_SETS.set(image, reasonSet);
  }
  if (!reasonSet.has(reason)) {
    reasonSet.add(reason);
    image.metadata.peMetadata.reasons.push(reason);
  }
  if (warning) pushPEWarning(image, warning);
}

// Budget limits and costs are typed evidence: only real safe-integer numbers
// participate. JavaScript coercion would otherwise let structured values
// ('16', ['1'], true) silently shrink analysis coverage or turn the used
// counters into strings (#5188) — fail closed to the fallback/typed zero.
function metadataLimit(key, value, fallback) {
  if (key === 'wallClockMs') {
    if (value === Infinity) return Infinity;
    return typeof value === 'number' && (value === Infinity || (Number.isSafeInteger(value) && value >= 0)) ? value : fallback;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function metadataCost(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function resolveMetadataLimits(overrides = {}) {
  const out = {};
  for (const [key, fallback] of Object.entries(PE_METADATA_LIMITS)) {
    out[key] = metadataLimit(key, overrides[key], fallback);
  }
  return out;
}

const PE_BUDGET_KEYS = ['inputBytes','records','objects','stringBytes','operations','estimatedHeapBytes'];

export function createPEMetadataBudget(image, options = {}) {
  image.metadata ||= {};
  const limits = resolveMetadataLimits(options.limits || options.metadataLimits || {});
  const signal = options.signal || null;
  const started = Date.now();
  const used = { inputBytes:0, records:0, objects:0, stringBytes:0, operations:0, estimatedHeapBytes:0 };
  const meta = image.metadata.peMetadata ||= { complete:true, reasons:[] };
  meta.limits = { ...limits };
  meta.used = used;
  let nextTimeCheck = 1024;
  // Budget exhaustion is irreversible for this instance, unlike partial metadata.
  let stopped = false;
  const fail = (reason) => { stopped = true; markPEPartial(image, `budget:${reason}`, `PE metadata budget exhausted: ${reason}`); return false; };
  const budget = {
    limits, used, signal,
    get stopped() { return stopped; },
    get remainingStringBytes() { return Math.max(0, limits.stringBytes - used.stringBytes); },
    take(cost = {}, reason = 'metadata') {
      if (stopped) return false;
      if (signal?.aborted) return fail('aborted');
      // A malformed cost is a caller contract violation, never silently zero:
      // reject the take and stop the budget so typed accounting cannot drift.
      const typedCost = {};
      for (const key of PE_BUDGET_KEYS) {
        const value = cost[key];
        if (value === undefined) continue;
        const typed = metadataCost(value);
        if (typed === null) return fail(`${reason}:${key}`);
        typedCost[key] = typed;
      }
      const nextOps = used.operations + (typedCost.operations ?? 0);
      if (nextOps >= nextTimeCheck) {
        nextTimeCheck = nextOps + 1024;
        if (Date.now() - started > limits.wallClockMs) return fail('wall-clock');
      }
      for (const key of PE_BUDGET_KEYS) {
        const next = used[key] + (typedCost[key] ?? 0);
        if (!Number.isFinite(next) || next < 0 || next > limits[key]) return fail(`${reason}:${key}`);
      }
      for (const key of PE_BUDGET_KEYS) used[key] += typedCost[key] ?? 0;
      return true;
    },
    partial(reason, warning = null) { markPEPartial(image, reason, warning); return false; },
  };
  return budget;
}

function ensureBudget(image, budget) { return budget || createPEMetadataBudget(image); }

export const PE_SECTION_MAPPING_SOURCE = 'PE-section';
export const PE_LOW_ALIGNMENT_RAW_IDENTITY_SOURCE = 'PE-section-low-alignment-raw-offset';

export function peExactMappingOwner(owner) {
  return !!owner && owner.source !== PE_LOW_ALIGNMENT_RAW_IDENTITY_SOURCE;
}

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const peOwnerIndexCache = new WeakMap();

function sampleOwnerSig(owner) {
  if (!owner) return null;
  return {
    ref: owner,
    address: owner.address,
    size: owner.size,
    fileOffset: owner.fileOffset,
    fileSize: owner.fileSize,
    source: owner.source,
    write: !!owner.perms?.write,
  };
}

function sameOwnerSig(sig, owner) {
  if (sig === null) return !owner;
  return !!owner
    && sig.ref === owner
    && sig.address === owner.address
    && sig.size === owner.size
    && sig.fileOffset === owner.fileOffset
    && sig.fileSize === owner.fileSize
    && sig.source === owner.source
    && sig.write === !!owner.perms?.write;
}

function sampleListSigs(list) {
  const len = list.length;
  if (len === 0) return null;
  return [
    sampleOwnerSig(list[0]),
    sampleOwnerSig(list[len >>> 1]),
    sampleOwnerSig(list[len - 1]),
  ];
}

function sameListSigs(sigs, list) {
  const len = list.length;
  if (len === 0) return sigs === null;
  if (sigs === null) return false;
  return sameOwnerSig(sigs[0], list[0])
    && sameOwnerSig(sigs[1], list[len >>> 1])
    && sameOwnerSig(sigs[2], list[len - 1]);
}

function buildMergedMemoryIntervals(owners, writableOnly) {
  const raw = [];
  for (let i = 0; i < owners.length; i++) {
    const owner = owners[i];
    if (!owner || owner.address == null || owner.size == null) continue;
    if (writableOnly && !owner.perms?.write) continue;
    const ownerAddress = BigInt(owner.address);
    const ownerSize = BigInt(owner.size);
    if (ownerSize <= 0n) continue;
    raw.push({ start: ownerAddress, end: ownerAddress + ownerSize });
  }
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  const merged = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = raw[i];
    if (curr.start <= prev.end) {
      if (curr.end > prev.end) prev.end = curr.end;
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

function buildPeOwnerIndex(image, sections, segments) {
  const owners = [];
  const fileItems = [];
  let order = 0;
  const collect = (list) => {
    for (let i = 0; i < list.length; i++) {
      const owner = list[i];
      if (!peExactMappingOwner(owner)) continue;
      owners.push(owner);
      const itemOrder = order++;
      if (owner.address == null || owner.fileOffset == null || owner.fileSize == null) continue;
      const fileSize = BigInt(owner.fileSize);
      if (fileSize <= 0n) continue;
      const start = owner.address;
      const end = start + fileSize;
      fileItems.push({ owner, order: itemOrder, start, end, fileOffset: BigInt(owner.fileOffset), fileSize });
    }
  };
  collect(sections);
  collect(segments);
  fileItems.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.order - b.order));
  const fileStarts = new Array(fileItems.length);
  const filePrefixEnds = new Array(fileItems.length);
  let maxEnd = null;
  for (let i = 0; i < fileItems.length; i++) {
    fileStarts[i] = fileItems[i].start;
    if (maxEnd === null || fileItems[i].end > maxEnd) maxEnd = fileItems[i].end;
    filePrefixEnds[i] = maxEnd;
  }
  return {
    sectionsRef: image.sections,
    sectionsLen: sections.length,
    sectionsSigs: sampleListSigs(sections),
    segmentsRef: image.segments,
    segmentsLen: segments.length,
    segmentsSigs: sampleListSigs(segments),
    finalized: Boolean(image._finalized),
    owners,
    fileItems,
    fileStarts,
    filePrefixEnds,
    allMemIntervals: null,
    writeMemIntervals: null,
  };
}

function getPeOwnerIndex(image) {
  const sections = Array.isArray(image?.sections) ? image.sections : [];
  const segments = Array.isArray(image?.segments) ? image.segments : [];
  const finalized = Boolean(image?._finalized);
  if (image && typeof image === 'object') {
    const cached = peOwnerIndexCache.get(image);
    if (cached
      && cached.sectionsRef === image.sections
      && cached.sectionsLen === sections.length
      && cached.segmentsRef === image.segments
      && cached.segmentsLen === segments.length
      && cached.finalized === finalized
      && sameListSigs(cached.sectionsSigs, sections)
      && sameListSigs(cached.segmentsSigs, segments)) {
      return cached;
    }
    const fresh = buildPeOwnerIndex(image, sections, segments);
    peOwnerIndexCache.set(image, fresh);
    return fresh;
  }
  return buildPeOwnerIndex(image || {}, sections, segments);
}

export function mappedFileRangeForRva(image, rva) {
  if (!Number.isInteger(rva) || rva <= 0) return null;
  const address = image.imageBase + BigInt(rva);
  const { fileItems, fileStarts, filePrefixEnds } = getPeOwnerIndex(image);
  let lo = 0, hi = fileStarts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (fileStarts[mid] <= address) lo = mid + 1;
    else hi = mid;
  }
  const upper = lo;
  if (upper === 0) return null;
  lo = 0;
  hi = upper;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (filePrefixEnds[mid] > address) hi = mid;
    else lo = mid + 1;
  }
  let best = null;
  for (let i = lo; i < upper; i++) {
    const item = fileItems[i];
    if (item.end <= address) continue;
    if (best === null || item.order < best.order) best = item;
  }
  if (best === null) return null;
  const delta = address - best.start;
  const start = best.fileOffset + delta;
  const end = best.fileOffset + best.fileSize;
  if (start > MAX_SAFE_INTEGER_BIGINT || end > MAX_SAFE_INTEGER_BIGINT) return null;
  return { start: Number(start), end: Number(end), owner: best.owner, address };
}

export function mappedFileSpanForRva(image, rva, size) {
  if (!Number.isSafeInteger(size) || size < 0) return null;
  if (size === 0) return mappedFileRangeForRva(image, rva);
  const range = mappedFileRangeForRva(image, rva);
  if (!range || size > range.end - range.start) return null;
  return { ...range, spanEnd: range.start + size };
}

function mappedMemorySpanForRva(image, rva, size, { writable = false } = {}) {
  if (!Number.isInteger(rva) || rva <= 0 || !Number.isSafeInteger(size) || size <= 0) return null;
  const address = image.imageBase + BigInt(rva), spanEnd = address + BigInt(size);
  const index = getPeOwnerIndex(image);
  const intervals = writable
    ? (index.writeMemIntervals ??= buildMergedMemoryIntervals(index.owners, true))
    : (index.allMemIntervals ??= buildMergedMemoryIntervals(index.owners, false));
  const hit = findMergedInterval(intervals, address, -1);
  if (hit < 0 || spanEnd > intervals[hit].end) return null;
  return { address, spanEnd };
}

function mappedFileRangeForAddress(image, address) {
  const a = BigInt(address);
  if (image.imageBase != null) {
    const base = BigInt(image.imageBase);
    if (a < base || a - base > 0xffffffffn) return null;
    return mappedFileRangeForRva(image, Number(a - base));
  }
  for (const sec of image.sections || []) {
    const start = BigInt(sec.address ?? 0n);
    const fsize = BigInt(sec.fileSize ?? 0n);
    if (fsize > 0n && a >= start && a < start + fsize) return { section: sec, address: a };
  }
  return null;
}

const PE_FAILED_STRING_SPANS = new WeakMap();
function peFailedStringSpans(budget) {
  let set = PE_FAILED_STRING_SPANS.get(budget);
  if (!set) { set = new Set(); PE_FAILED_STRING_SPANS.set(budget, set); }
  return set;
}

function mappedCStringAtRva(r, image, rva, budget, label) {
  const range = mappedFileRangeForRva(image, rva);
  if (!range) { budget.partial(`${label}:unmapped-string`, `Ignored ${label} string outside a file-backed mapping`); return ''; }
  const rawMax = Math.min(1 << 16, range.end - range.start);
  const maxByStringBudget = Math.max(1, Math.floor(budget.remainingStringBytes / 2) + 1);
  const max = Math.min(rawMax, maxByStringBudget);
  if (max <= 0) return '';
  const failed = peFailedStringSpans(budget);
  const failKey = `${range.start}:${rawMax}`;
  if (failed.has(failKey)) {
    budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its mapped span`);
    return '';
  }
  // ByteView.cstring() tolerates a missing NUL and returns the whole span, so
  // it would accept unterminated bytes as canonical metadata (#2187).
  let value;
  let rawBytes;
  if (typeof r.check === 'function' && typeof r.findZero === 'function' && typeof r.decodeString === 'function') {
    r.check(range.start, max);
    const nulPos = r.findZero(range.start, range.start + max);
    if (nulPos < 0) {
      if (maxByStringBudget < rawMax) {
        budget.take({ inputBytes: max, stringBytes: max * 2, operations: 1 }, `${label}-string`);
        budget.partial(`${label}:string-budget-exhausted`, `Ignored ${label} string exceeding remaining string budget`);
      } else {
        budget.take({ inputBytes: max, operations: 1 }, `${label}-string-scan`);
        failed.add(failKey);
        budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its mapped span`);
      }
      return '';
    }
    rawBytes = (nulPos - range.start) + 1;
    value = r.decodeString(range.start, nulPos);
  } else {
    const nulAt = r.slice(range.start, max).indexOf(0);
    if (nulAt < 0) {
      if (maxByStringBudget < rawMax) {
        budget.take({ inputBytes: max, stringBytes: max * 2, operations: 1 }, `${label}-string`);
        budget.partial(`${label}:string-budget-exhausted`, `Ignored ${label} string exceeding remaining string budget`);
      } else {
        budget.take({ inputBytes: max, operations: 1 }, `${label}-string-scan`);
        failed.add(failKey);
        budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its mapped span`);
      }
      return '';
    }
    rawBytes = nulAt + 1;
    value = r.cstring(range.start, max);
  }
  const inputBytes = Math.min(max, rawBytes);
  if (!budget.take({ inputBytes, stringBytes:value.length*2, operations:1, estimatedHeapBytes:value.length*2+32 }, `${label}-string`)) return '';
  return value;
}

function mappedCStringAtOffset(r, start, end, budget, label) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > r.length) return '';
  const rawMax = Math.min(1 << 16, end - start);
  const maxByStringBudget = Math.max(1, Math.floor(budget.remainingStringBytes / 2) + 1);
  const max = Math.min(rawMax, maxByStringBudget);
  if (max <= 0) return '';
  const failed = peFailedStringSpans(budget);
  const failKey = `${start}:${rawMax}`;
  if (failed.has(failKey)) {
    budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its span`);
    return '';
  }
  // Same contract as mappedCStringAtRva: no NUL inside the span -> not a string.
  let value;
  let rawBytes;
  if (typeof r.check === 'function' && typeof r.findZero === 'function' && typeof r.decodeString === 'function') {
    r.check(start, max);
    const nulPos = r.findZero(start, start + max);
    if (nulPos < 0) {
      if (maxByStringBudget < rawMax) {
        budget.take({ inputBytes: max, stringBytes: max * 2, operations: 1 }, `${label}-string`);
        budget.partial(`${label}:string-budget-exhausted`, `Ignored ${label} string exceeding remaining string budget`);
      } else {
        budget.take({ inputBytes: max, operations: 1 }, `${label}-string-scan`);
        failed.add(failKey);
        budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its span`);
      }
      return '';
    }
    rawBytes = (nulPos - start) + 1;
    value = r.decodeString(start, nulPos);
  } else {
    const nulAt = r.slice(start, max).indexOf(0);
    if (nulAt < 0) {
      if (maxByStringBudget < rawMax) {
        budget.take({ inputBytes: max, stringBytes: max * 2, operations: 1 }, `${label}-string`);
        budget.partial(`${label}:string-budget-exhausted`, `Ignored ${label} string exceeding remaining string budget`);
      } else {
        budget.take({ inputBytes: max, operations: 1 }, `${label}-string-scan`);
        failed.add(failKey);
        budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its span`);
      }
      return '';
    }
    rawBytes = nulAt + 1;
    value = r.cstring(start, max);
  }
  if (!budget.take({ inputBytes:Math.min(max,rawBytes), stringBytes:value.length*2, operations:1, estimatedHeapBytes:value.length*2+32 }, `${label}-string`)) return '';
  return value;
}

function markImportPartial(image, message) {
  image.metadata.peImports ||= { complete: true, truncatedTables: 0 };
  image.metadata.peImports.complete = false;
  image.metadata.peImports.truncatedTables++;
  markPEPartial(image, 'imports-partial', message);
}

const PE64_IMPORT_ORDINAL_FLAG = 0x8000000000000000n;
const PE64_IMPORT_NAME_RESERVED_MASK = 0x7fffffff80000000n;
const PE64_IMPORT_ORDINAL_RESERVED_MASK = 0x7fffffffffff0000n;

function pe64ImportThunkHasReservedBits(raw, { nameIsRva = true } = {}) {
  if ((raw & PE64_IMPORT_ORDINAL_FLAG) !== 0n) return (raw & PE64_IMPORT_ORDINAL_RESERVED_MASK) !== 0n;
  return nameIsRva && (raw & PE64_IMPORT_NAME_RESERVED_MASK) !== 0n;
}

export function parseImports(r, dir, image, sharedBudget = null) {
  if (!dir || !dir.rva || !dir.size) return;
  const budget = ensureBudget(image, sharedBudget);
  image.metadata.peImports ||= { complete: true, truncatedTables: 0 };
  const dirRange = mappedFileSpanForRva(image, dir.rva, dir.size);
  if (!dirRange) { markImportPartial(image, 'PE import directory crosses a mapped RVA/file boundary'); return; }
  let off = dirRange.start;
  const end = dirRange.spanEnd;
  const ptrSize = image.bits === 64 ? 8 : 4;
  let terminatedDescriptors = false;
  for (let guard = 0; guard < 65536 && off + 20 <= end; guard++, off += 20) {
    if (!budget.take({inputBytes:20,records:1,operations:1,estimatedHeapBytes:32},'import-descriptor')) break;
    const originalFirstThunk = r.u32(off), timeDateStamp = r.u32(off+4), forwarderChain = r.u32(off+8);
    const nameRva = r.u32(off+12), firstThunk = r.u32(off+16);
    if (!(originalFirstThunk || timeDateStamp || forwarderChain || nameRva || firstThunk)) { terminatedDescriptors=true; break; }
    const library = mappedCStringAtRva(r,image,nameRva,budget,'PE import library');
    if (library) image.libraries.push(library);
    const thunkRva = originalFirstThunk || firstThunk;
    const thunkRange = mappedFileRangeForRva(image, thunkRva), iatRange = mappedFileRangeForRva(image, firstThunk);
    const hasVirtualIat = !!(originalFirstThunk && mappedMemorySpanForRva(image, firstThunk, ptrSize));
    if (!thunkRange || (!iatRange && !hasVirtualIat)) { markImportPartial(image, `PE import thunk table for ${library||'<unknown>'} is not fully file-backed`); continue; }
    let terminated=false;
    for (let index=0; index<100000; index++) {
      const thunkOff=thunkRange.start+index*ptrSize;
      const iatOff=iatRange?iatRange.start+index*ptrSize:null;
      const iatInFile=iatOff!==null&&iatOff+ptrSize<=iatRange.end&&iatOff+ptrSize<=r.length;
      const iatSlotRva=firstThunk+index*ptrSize;
      const iatInMemory=iatInFile||(originalFirstThunk&&mappedMemorySpanForRva(image,iatSlotRva,ptrSize));
      if (thunkOff+ptrSize>thunkRange.end || thunkOff+ptrSize>r.length || !iatInMemory) break;
      if (!budget.take({inputBytes:ptrSize*2,records:1,objects:1,operations:2,estimatedHeapBytes:192},'import-thunk')) break;
      const raw=image.bits===64?r.u64(thunkOff):BigInt(r.u32(thunkOff));
      if(raw===0n){terminated=true;break;}
      const ordinalMask=image.bits===64?PE64_IMPORT_ORDINAL_FLAG:0x80000000n;
      let name=null,ordinal=null,hint=null;
      if(image.bits===64&&pe64ImportThunkHasReservedBits(raw)){markImportPartial(image,`Ignored PE32+ import thunk with nonzero reserved bits for ${library||'<unknown>'}`);continue;}
      if(image.bits===32&&(raw&ordinalMask)&&((raw&0x7fff0000n)!==0n)){markImportPartial(image,`Ignored PE32 ordinal import thunk with nonzero reserved bits 30..16 for ${library||'<unknown>'}`);continue;}
      if(raw&ordinalMask) ordinal=Number(raw&0xffffn);
      else {
        const ibnRaw=raw&(image.bits===64?0x7fffffffn:0x7fffffffn);
        const ibnRva=Number(ibnRaw), ibnRange=mappedFileRangeForRva(image,ibnRva);
        if(ibnRange && ibnRange.start+2<ibnRange.end){hint=r.u16(ibnRange.start);name=mappedCStringAtOffset(r,ibnRange.start+2,ibnRange.end,budget,'PE import name');}
        if(!name){markImportPartial(image,`Ignored malformed PE import thunk for ${library||'<unknown>'}`);continue;}
      }
      const iatAddress=image.imageBase+BigInt(iatSlotRva);
      image.imports.push({name:name||`#${ordinal}`,library,ordinal,hint,source:'PE-import',sites:[{address:iatAddress,offset:iatInFile?BigInt(iatOff):null,kind:'iat'}]});
    }
    if(!terminated)markImportPartial(image,`PE import thunk table for ${library||'<unknown>'} reached its mapped file boundary without a NUL terminator`);
  }
  if (!terminatedDescriptors && off + 20 > end) markImportPartial(image,'PE import descriptor table reached its mapped boundary without a zero descriptor');
}

function executableRvaRange(image, beginRva, size = 1) {
  if (!Number.isInteger(beginRva) || beginRva <= 0 || !Number.isInteger(size) || size <= 0) return false;
  const begin = image.imageBase + BigInt(beginRva), end = begin + BigInt(size), sec = image.sectionAt(begin);
  return !!(sec?.perms?.execute && end <= sec.address + sec.size);
}

function exceptionDirectoryMetadata(image, kind) {
  const current = image.metadata.exceptionDirectory;
  if (!current || current.kind !== kind) image.metadata.exceptionDirectory = { count:0, kind, fragments:[], invalidRecords:0 };
  else {
    current.fragments ||= [];
    current.invalidRecords ||= 0;
  }
  return image.metadata.exceptionDirectory;
}

function recordExceptionFragment(image, kind, beginRva, sizeBytes, details = {}) {
  const meta = exceptionDirectoryMetadata(image, kind);
  meta.fragments.push({
    kind:'unwind-fragment',
    address:image.imageBase + BigInt(beginRva),
    size:BigInt(sizeBytes),
    ...details,
  });
}

function invalidExceptionRecord(image, kind, budget, reason, warning) {
  const meta = exceptionDirectoryMetadata(image, kind);
  meta.invalidRecords++;
  budget.partial(`exception:${reason}`, warning);
  return null;
}

function parseX64UnwindDescriptor(r, image, runtimeFunction, budget, seen = new Set(), depth = 0) {
  const kind = 'x64-pdata';
  const { begin, finish, unwind } = runtimeFunction;
  if (!unwind || depth > 32 || seen.has(unwind)) {
    return invalidExceptionRecord(image, kind, budget, depth > 32 ? 'x64-chain-depth' : 'x64-chain-cycle', `Ignored cyclic/excessive x64 chained unwind info at RVA 0x${unwind.toString(16)}`);
  }
  const range = mappedFileRangeForRva(image, unwind);
  if (!range || range.start + 4 > range.end || range.start + 4 > r.length) {
    return invalidExceptionRecord(image, kind, budget, 'x64-unwind-span', `Ignored x64 exception range with unmapped/truncated UNWIND_INFO RVA 0x${unwind.toString(16)}`);
  }
  if (!budget.take({ inputBytes:4, operations:1, estimatedHeapBytes:32 }, 'x64-unwind-header')) return null;
  const first = r.u8(range.start), version = first & 7, flags = first >>> 3, count = r.u8(range.start + 2);
  if ((version !== 1 && version !== 2) || (flags & ~7) !== 0 || ((flags & 4) && (flags & 3))) {
    return invalidExceptionRecord(image, kind, budget, 'x64-unwind-header', `Ignored unsupported/invalid x64 UNWIND_INFO version/flags at RVA 0x${unwind.toString(16)}`);
  }
  const tail = range.start + 4 + (((count + 1) & ~1) * 2);
  if (tail > range.end || tail > r.length) {
    return invalidExceptionRecord(image, kind, budget, 'x64-unwind-codes', `Ignored truncated x64 unwind-code array at RVA 0x${unwind.toString(16)}`);
  }
  if (flags & 4) {
    if (tail + 12 > range.end || tail + 12 > r.length) {
      return invalidExceptionRecord(image, kind, budget, 'x64-chain-tail', `Ignored truncated x64 chained RUNTIME_FUNCTION at RVA 0x${unwind.toString(16)}`);
    }
    if (!budget.take({ inputBytes:12, records:1, operations:2, estimatedHeapBytes:96 }, 'x64-chain-record')) return null;
    const chained = { begin:r.u32(tail), finish:r.u32(tail + 4), unwind:r.u32(tail + 8) };
    if (!chained.begin || chained.finish <= chained.begin || !executableRvaRange(image, chained.begin, chained.finish - chained.begin) || !mappedFileSpanForRva(image, chained.begin, chained.finish - chained.begin)) {
      return invalidExceptionRecord(image, kind, budget, 'x64-chain-range', `Ignored invalid x64 chained primary range RVA 0x${chained.begin.toString(16)}..0x${chained.finish.toString(16)}`);
    }
    const nextSeen = new Set(seen); nextSeen.add(unwind);
    const nested = parseX64UnwindDescriptor(r, image, chained, budget, nextSeen, depth + 1);
    if (!nested) return null;
    return { primary:nested.primary, fragments:[runtimeFunction, ...nested.fragments] };
  }
  if (flags & 3) {
    if (tail + 4 > range.end || tail + 4 > r.length) {
      return invalidExceptionRecord(image, kind, budget, 'x64-handler-tail', `Ignored truncated x64 handler RVA at unwind RVA 0x${unwind.toString(16)}`);
    }
    const handlerRva = r.u32(tail);
    // The handler field is the address of the language-specific exception
    // handler *routine*: it must live in an executable, file-backed mapping,
    // not merely any mapped data section. Accepting data-section RVAs let
    // malformed UNWIND_INFO mint 0.999-confidence function seeds (#5466).
    if (!handlerRva || !mappedFileRangeForRva(image, handlerRva) || !executableRvaRange(image, handlerRva, 1)) {
      return invalidExceptionRecord(image, kind, budget, 'x64-handler-not-executable', `Ignored x64 UNWIND_INFO whose handler RVA 0x${handlerRva.toString(16)} is not an executable file-backed routine`);
    }
  }
  return { primary:{ begin, finish, unwind }, fragments:[] };
}

function arm64UnwindOpcode(r, start, size, index) {
  const first = r.u8(start + index);
  let length = 1;
  if (first >= 0xc0 && first <= 0xdf) length = 2;
  else if (first === 0xe0) length = 4;
  else if (first === 0xe2) length = 2;
  else if (first === 0xe7) length = 3;
  else if ((first >= 0xed && first <= 0xfb) || first >= 0xfd) return { reserved:true, length:1 };
  if (index + length > size) return { truncated:true, length };
  if (first === 0xe7) {
    const second = r.u8(start + index + 1), third = r.u8(start + index + 2);
    // save_any encodings with bit 7 set are reserved. For the P-register form
    // (type=11, p=1), registers p0-p3 are reserved as well.
    if ((second & 0x80) !== 0 || ((third & 0xc0) === 0xc0 && (second & 0x10) !== 0 && (second & 0x0f) < 4)) {
      return { reserved:true, length };
    }
  }
  return { length, end:first === 0xe4 };
}

function validateArm64XdataUnwindCodes(r, image, kind, xdataRva, recordSpan, headerBytes, packedEpilog, epilogCount, codeWords, budget, functionLength = null) {
  const codeBytes = codeWords * 4;
  if (!codeBytes) {
    return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-unwind-index', `Ignored ARM64 .xdata record without an unwind-code byte pool at RVA 0x${xdataRva.toString(16)}`);
  }
  const scopeBytes = packedEpilog ? 0 : epilogCount * 4;
  const codeStart = recordSpan.start + headerBytes + scopeBytes;
  if (!budget.take({ estimatedHeapBytes:codeBytes }, 'arm64-xdata-unwind-index-set')) return null;
  const requiredStarts = new Uint8Array(codeBytes);
  requiredStarts[0] = 1;
  let unresolvedStarts = 1, maxStart = 0;
  const requireStart = (index) => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= codeBytes) return false;
    if (!requiredStarts[index]) { requiredStarts[index] = 1; unresolvedStarts++; }
    if (index > maxStart) maxStart = index;
    return true;
  };

  if (packedEpilog) {
    if (!requireStart(epilogCount)) {
      return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-unwind-index', `Ignored ARM64 .xdata packed epilog index ${epilogCount} outside its unwind-code pool at RVA 0x${xdataRva.toString(16)}`);
    }
  } else if (epilogCount > 0) {
    if (!budget.take({ inputBytes:scopeBytes }, 'arm64-xdata-epilog-scopes')) return null;
    const scopeStart = recordSpan.start + headerBytes;
    for (let i = 0; i < epilogCount; i++) {
      if (!budget.take({ operations:1 }, 'arm64-xdata-epilog-index')) return null;
      const scope = r.u32(scopeStart + i * 4);
      if (((scope >>> 18) & 0xf) !== 0) {
        const scopeRva = xdataRva + headerBytes + i * 4;
        return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-epilog-reserved', `Ignored ARM64 .xdata epilog scope with nonzero reserved bits at RVA 0x${scopeRva.toString(16)}`);
      }
    }
    for (let i = 0; i < epilogCount; i++) {
      const scope = r.u32(scopeStart + i * 4), epilogStartOffset = scope & 0x3ffff, index = scope >>> 22;
      if (functionLength != null && epilogStartOffset >= functionLength) {
        const scopeRva = xdataRva + headerBytes + i * 4;
        return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-epilog-offset', `Ignored ARM64 .xdata epilog scope offset ${epilogStartOffset} outside function length ${functionLength} at RVA 0x${scopeRva.toString(16)}`);
      }
      if (!requireStart(index)) {
        return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-unwind-index', `Ignored ARM64 .xdata epilog index ${index} outside its unwind-code pool at RVA 0x${xdataRva.toString(16)}`);
      }
    }
  }

  // The whole declared code pool is metadata input, while operation cost is
  // charged only for decoded reachable opcodes. Decoding stops at the first
  // real `end` at/after the greatest referenced start, so trailing word
  // padding is never interpreted as unwind instructions.
  if (!budget.take({ inputBytes:codeBytes }, 'arm64-xdata-unwind-codes')) return null;
  let cursor = 0, finalEnd = -1;
  while (cursor < codeBytes) {
    if (!budget.take({ operations:1 }, 'arm64-xdata-unwind-opcode')) return null;
    if (requiredStarts[cursor]) { requiredStarts[cursor] = 0; unresolvedStarts--; }
    const opcode = arm64UnwindOpcode(r, codeStart, codeBytes, cursor);
    if (opcode.reserved) {
      return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-unwind-reserved', `Ignored ARM64 .xdata record with a reserved unwind opcode at byte index ${cursor} (RVA 0x${(xdataRva + headerBytes + scopeBytes + cursor).toString(16)})`);
    }
    if (opcode.truncated) {
      return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-unwind-truncated', `Ignored ARM64 .xdata record with a truncated unwind opcode at byte index ${cursor} (RVA 0x${(xdataRva + headerBytes + scopeBytes + cursor).toString(16)})`);
    }
    if (opcode.end) finalEnd = cursor;
    cursor += opcode.length;
    if (finalEnd >= maxStart) break;
  }
  if (unresolvedStarts !== 0) {
    return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-unwind-index', `Ignored ARM64 .xdata epilog index that does not name an unwind opcode boundary at RVA 0x${xdataRva.toString(16)}`);
  }
  if (finalEnd < maxStart) {
    return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-unwind-unterminated', `Ignored ARM64 .xdata unwind sequence without a reachable end opcode at RVA 0x${xdataRva.toString(16)}`);
  }
  return true;
}

function parseArm64XdataDescriptor(r, image, begin, xdataRva, budget) {
  const kind = 'arm64-pdata';
  const first = mappedFileSpanForRva(image, xdataRva, 4);
  if (!first || first.start + 4 > r.length) return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-header', `Ignored ARM64 exception entry with unmapped/truncated .xdata RVA 0x${xdataRva.toString(16)}`);
  if (!budget.take({ inputBytes:4, operations:1, estimatedHeapBytes:32 }, 'arm64-xdata-header')) return null;
  const header = r.u32(first.start), functionLength = header & 0x3ffff, version = (header >>> 18) & 3;
  const hasHandler = !!(header & (1 << 20)), packedEpilog = !!(header & (1 << 21));
  let epilogCount = (header >>> 22) & 0x1f, codeWords = (header >>> 27) & 0x1f, headerBytes = 4;
  if (version !== 0 || functionLength === 0) return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-fields', `Ignored invalid ARM64 .xdata header at RVA 0x${xdataRva.toString(16)}`);
  if (epilogCount === 0 && codeWords === 0) {
    const ext = mappedFileSpanForRva(image, xdataRva, 8);
    if (!ext || ext.start + 8 > r.length) return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-extension', `Ignored truncated ARM64 .xdata extension at RVA 0x${xdataRva.toString(16)}`);
    const word = r.u32(ext.start + 4);
    if ((word >>> 24) !== 0) return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-extension-reserved', `Ignored ARM64 .xdata extension with non-zero reserved bits at RVA 0x${xdataRva.toString(16)}`);
    epilogCount = word & 0xffff; codeWords = (word >>> 16) & 0xff; headerBytes = 8;
    if (!budget.take({ inputBytes:4, operations:1 }, 'arm64-xdata-extension')) return null;
  }
  const recordBytes = headerBytes + (packedEpilog ? 0 : epilogCount * 4) + codeWords * 4 + (hasHandler ? 4 : 0);
  const recordSpan = Number.isSafeInteger(recordBytes) ? mappedFileSpanForRva(image, xdataRva, recordBytes) : null;
  if (!recordSpan) return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-span', `Ignored ARM64 .xdata record that crosses its file-backed mapping at RVA 0x${xdataRva.toString(16)}`);
  let handlerRva = null;
  if (hasHandler) {
    const handlerOffset = recordSpan.spanEnd - 4;
    if (handlerOffset < 0 || handlerOffset + 4 > r.length) return invalidExceptionRecord(image, kind, budget, 'arm64-handler-tail', `Ignored truncated ARM64 exception handler RVA at .xdata RVA 0x${xdataRva.toString(16)}`);
    if (!budget.take({ inputBytes:4, operations:1 }, 'arm64-xdata-handler')) return null;
    handlerRva = r.u32(handlerOffset);
    if (!handlerRva || !mappedFileRangeForRva(image, handlerRva) || !executableRvaRange(image, handlerRva, 1)) {
      return invalidExceptionRecord(image, kind, budget, 'arm64-handler-not-executable', `Ignored ARM64 .xdata whose exception handler RVA 0x${handlerRva.toString(16)} is not an executable file-backed routine`);
    }
  }
  const bytes = functionLength * 4;
  if (!executableRvaRange(image, begin, bytes)) return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-range', `Ignored ARM64 .xdata range outside executable mapping at RVA 0x${begin.toString(16)}`);
  if (!mappedFileSpanForRva(image, begin, bytes)) return invalidExceptionRecord(image, kind, budget, 'arm64-xdata-backing', `Ignored ARM64 .xdata range at RVA 0x${begin.toString(16)} whose ${bytes}-byte extent is not fully file-backed`);
  if (!validateArm64XdataUnwindCodes(r, image, kind, xdataRva, recordSpan, headerBytes, packedEpilog, epilogCount, codeWords, budget, functionLength)) return null;
  return { size:bytes, xdataRva, version, hasHandler, handlerRva, packedEpilog, epilogCount, codeWords };
}

function arm64PackedFrameFields(unwindData) {
  const regF = (unwindData >>> 13) & 0x7;
  const regI = (unwindData >>> 16) & 0xf;
  const home = (unwindData >>> 20) & 0x1;
  const cr = (unwindData >>> 21) & 0x3;
  const frameSize = (unwindData >>> 23) & 0x1ff;
  const integerSaveBytes = regI * 8 + (cr === 1 ? 8 : 0);
  const fpSaveBytes = regF === 0 ? 0 : (regF + 1) * 8;
  const mandatoryBytes = integerSaveBytes + fpSaveBytes + (home ? 64 : 0);
  const saveAreaBytes = Math.ceil(mandatoryBytes / 16) * 16;
  return { regF, regI, home, cr, frameSize, frameBytes:frameSize * 16, saveAreaBytes };
}

export function parseExceptionFunctions(r, dir, image, machine, sharedBudget = null) {
  if(!dir||!dir.rva||!dir.size)return; const budget=ensureBudget(image,sharedBudget);
  const span=mappedFileSpanForRva(image,dir.rva,dir.size); if(!span){budget.partial('exception:directory-span','PE exception directory crosses a mapped boundary');return;}
  const off=span.start,end=span.spanEnd;
  if(machine===0x8664){
    if(Number.isSafeInteger(dir.size)&&dir.size%12!==0)budget.partial('exception:directory-record-remainder',`PE exception directory size ${dir.size} is not a multiple of 12`);
    const meta=exceptionDirectoryMetadata(image,'x64-pdata'); let previousBegin=null,previousEnd=null,pendingZeroRecords=0; const emittedPrimaries=[];
    for(let p=off;p+12<=end;p+=12){
      if(!budget.take({inputBytes:12,records:1,objects:1,operations:2,estimatedHeapBytes:128},'exception-record'))break;
      const begin=r.u32(p),finish=r.u32(p+4),unwind=r.u32(p+8);
      // The directory size bounds this fixed-record array. Zero-filled slots
      // are tolerated as padding, but never terminate the scan: a later
      // nonzero record must remain visible. If one follows, account for the
      // zero slot as an internal malformed record below.
      if (!begin && !finish && !unwind) { pendingZeroRecords++; continue; }
      if (pendingZeroRecords) {
        meta.invalidRecords += pendingZeroRecords;
        budget.partial('exception:internal-zero-record', `Ignored ${pendingZeroRecords} internal zero-filled x64 exception record(s) before a later record`);
        pendingZeroRecords = 0;
      }
      const ordered=previousBegin==null||(begin>previousBegin&&begin>=previousEnd);
      if(!begin||finish<=begin||!ordered||!executableRvaRange(image,begin,finish-begin)){if(begin||finish)pushPEWarning(image, `Ignored ${!ordered?'overlapping/out-of-order':'invalid/unmapped'} x64 exception range RVA 0x${begin.toString(16)}..0x${finish.toString(16)}`);meta.invalidRecords++;continue;}
      if(!mappedFileSpanForRva(image,begin,finish-begin)){invalidExceptionRecord(image,'x64-pdata',budget,'x64-pdata-backing',`Ignored x64 exception range RVA 0x${begin.toString(16)}..0x${finish.toString(16)} whose ${finish-begin}-byte extent is not fully file-backed`);continue;}
      const decoded=parseX64UnwindDescriptor(r,image,{begin,finish,unwind},budget);
      if(!decoded)continue;
      previousBegin=begin;previousEnd=finish;
      const primary=decoded.primary;
      let primaryDuplicate=false;
      if(primary&&executableRvaRange(image,primary.begin,primary.finish-primary.begin)&&mappedFileSpanForRva(image,primary.begin,primary.finish-primary.begin)){
        let primaryConflict=false;
        for(const prev of emittedPrimaries){
          if(prev.begin===primary.begin&&prev.finish===primary.finish){primaryDuplicate=true;break;}
          if(primary.begin<prev.finish&&prev.begin<primary.finish){primaryConflict=true;break;}
        }
        if(primaryConflict){
          invalidExceptionRecord(image,'x64-pdata',budget,'x64-primary-overlap',`Ignored overlapping resolved x64 primary range RVA 0x${primary.begin.toString(16)}..0x${primary.finish.toString(16)}`);
          continue;
        }
      }
      if(decoded.fragments.length){
        for(const fragment of decoded.fragments)recordExceptionFragment(image,'x64-pdata',fragment.begin,fragment.finish-fragment.begin,{encoding:'chaininfo',unwindRva:fragment.unwind,primaryAddress:image.imageBase+BigInt(decoded.primary.begin)});
      }
      if(primary&&executableRvaRange(image,primary.begin,primary.finish-primary.begin)&&mappedFileSpanForRva(image,primary.begin,primary.finish-primary.begin)&&!primaryDuplicate){
        emittedPrimaries.push({begin:primary.begin,finish:primary.finish});
        image.functions.push(functionSeed(image.imageBase+BigInt(primary.begin),{size:BigInt(primary.finish-primary.begin),source:'exception',confidence:0.999}));
      }
      meta.count++;
    }
  }else if(machine===0xaa64||machine===0xa641||machine===0xa64e){
    const meta=exceptionDirectoryMetadata(image,'arm64-pdata'); let previousBegin=null,previousEnd=null,pendingZeroRecords=0;
    for(let p=off;p+8<=end;p+=8){
      if(!budget.take({inputBytes:8,records:1,objects:1,operations:2,estimatedHeapBytes:128},'exception-record'))break;
      const begin=r.u32(p),unwindData=r.u32(p+4);
      // Keep scanning the size-bounded array after zero-filled padding slots;
      // a later nonzero ARM64 record must not be hidden by an early zero.
      if (!begin && !unwindData) { pendingZeroRecords++; continue; }
      if (pendingZeroRecords) {
        meta.invalidRecords += pendingZeroRecords;
        budget.partial('exception:internal-zero-record', `Ignored ${pendingZeroRecords} internal zero-filled ARM64 exception record(s) before a later record`);
        pendingZeroRecords = 0;
      }
      if(!begin||(previousBegin!=null&&begin<=previousBegin)||!executableRvaRange(image,begin,1)){if(begin)pushPEWarning(image, `Ignored ARM64 exception entry outside executable order/range at RVA 0x${begin.toString(16)}`);meta.invalidRecords++;continue;}
      // AArch64 instructions are fixed 4-byte units: an exception range that
      // does not start on an instruction boundary cannot describe a real
      // function start, so it must not mint a high-confidence seed (#5667).
      if(begin%4!==0){invalidExceptionRecord(image,'arm64-pdata',budget,'arm64-pdata-alignment',`Ignored ARM64 exception entry at unaligned RVA 0x${begin.toString(16)} (AArch64 instructions are 4-byte aligned)`);continue;}
      const flag=unwindData&3; let descriptor=null;
      if(flag===1||flag===2){const functionLength=(unwindData>>>2)&0x7ff;if(!functionLength){invalidExceptionRecord(image,'arm64-pdata',budget,'arm64-packed-length',`Ignored zero-length ARM64 packed unwind entry at RVA 0x${begin.toString(16)}`);continue;}
        // Decode the packed frame as one structural unit: individual fields can
        // be representable while their combination is impossible.  Windows'
        // canonical packed-unwind reconstruction requires FrameSize to cover
        // the rounded integer/FP save area plus the optional x0-x7 home area.
        const packed=arm64PackedFrameFields(unwindData);
        if(packed.regI>10){invalidExceptionRecord(image,'arm64-pdata',budget,'arm64-packed-registers',`Ignored ARM64 packed unwind entry with invalid RegI ${packed.regI} (x19-x28 hold at most 10 registers) at RVA 0x${begin.toString(16)}`);continue;}
        if(packed.frameBytes<packed.saveAreaBytes){invalidExceptionRecord(image,'arm64-pdata',budget,'arm64-packed-frame-size',`Ignored ARM64 packed unwind entry whose FrameSize ${packed.frameBytes} byte(s) cannot contain the mandatory ${packed.saveAreaBytes}-byte save/home area at RVA 0x${begin.toString(16)}`);continue;}
        const bytes=functionLength*4;if((previousEnd!=null&&begin<previousEnd)||!executableRvaRange(image,begin,bytes)){pushPEWarning(image, `Ignored overlapping/unmapped ARM64 exception range at RVA 0x${begin.toString(16)}`);meta.invalidRecords++;continue;}
        // #8787: a packed .pdata entry publishes a concrete `bytes`-wide extent, so
        // the whole extent must be file-backed. executableRvaRange() only proves the
        // virtual range is executable; validate the real backing before claiming the
        // extent (an extent that crosses into zero-fill is downgraded, not seeded).
        if(!mappedFileSpanForRva(image,begin,bytes)){invalidExceptionRecord(image,'arm64-pdata',budget,'arm64-pdata-backing',`Ignored ARM64 exception entry at RVA 0x${begin.toString(16)} whose ${bytes}-byte extent is not fully file-backed`);continue;}descriptor={size:bytes,fragment:flag===2,encoding:flag===2?'packed-fragment':'packed'};}
      else if(flag===0){descriptor=parseArm64XdataDescriptor(r,image,begin,unwindData>>>0,budget);}
      else{invalidExceptionRecord(image,'arm64-pdata',budget,'arm64-reserved-flag',`Ignored reserved ARM64 packed unwind flag at RVA 0x${begin.toString(16)}`);continue;}
      if(!descriptor){continue;}
      if(previousEnd!=null&&begin<previousEnd){pushPEWarning(image, `Ignored overlapping ARM64 exception range at RVA 0x${begin.toString(16)}`);meta.invalidRecords++;continue;}
      if(descriptor.fragment)recordExceptionFragment(image,'arm64-pdata',begin,descriptor.size,{encoding:descriptor.encoding||'xdata-fragment',xdataRva:descriptor.xdataRva??null});
      else image.functions.push(functionSeed(image.imageBase+BigInt(begin),{size:BigInt(descriptor.size),source:'exception',confidence:0.995}));
      meta.count++;previousBegin=begin;previousEnd=begin+descriptor.size;
    }
  }
}

function allowedBaseRelocationTypes(machine, bits = 64) {
  if (machine === 0x014c) return new Set([1, 2, 3, 4]);
  if (machine === 0x8664) return new Set([1, 2, 3, 4, 10]);
  if (machine === 0x01c0 || machine === 0x01c4) return new Set([3, 5, 7]);
  if (machine === 0xaa64 || machine === 0xa641 || machine === 0xa64e) return new Set([3, 4, 10]);
  return bits === 32 ? new Set([1, 2, 3, 4, 5, 6, 7, 8]) : new Set([1, 2, 3, 4, 5, 6, 7, 8, 10]);
}
function buildMergedOwnerIntervals(mappingOwners) {
  const raw = [];
  for (const owner of mappingOwners) {
    if (!owner || typeof owner.address !== 'bigint' || typeof owner.size !== 'bigint' || owner.size <= 0n) continue;
    raw.push({ start: owner.address, end: owner.address + owner.size });
  }
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  const merged = [raw[0]];
  for (let i = 1; i < raw.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = raw[i];
    if (curr.start <= prev.end) {
      if (curr.end > prev.end) prev.end = curr.end;
    } else {
      merged.push(curr);
    }
  }
  return merged;
}
function findMergedInterval(merged, address, hint) {
  if (hint >= 0 && hint < merged.length) {
    const interval = merged[hint];
    if (address >= interval.start && address < interval.end) return hint;
  }
  let lo = 0, hi = merged.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const interval = merged[mid];
    if (address < interval.start) hi = mid - 1;
    else if (address >= interval.end) lo = mid + 1;
    else return mid;
  }
  return -1;
}
function mappedBaseRelocationTarget(image, rva, mappingOwners = null) {
  if (!Number.isSafeInteger(rva) || rva < 0 || rva > 0xffffffff) return null;
  const sizeOfImage = image.metadata?.sizeOfImage;
  if (Number.isSafeInteger(sizeOfImage) && sizeOfImage >= 0 && rva >= sizeOfImage) return null;
  const address = image.imageBase + BigInt(rva);
  const owners = mappingOwners || [...(image.sections || []), ...(image.segments || [])].filter(peExactMappingOwner);
  for (const owner of owners) {
    if (!owner || typeof owner.address !== 'bigint' || typeof owner.size !== 'bigint' || owner.size <= 0n) continue;
    if (address >= owner.address && address < owner.address + owner.size) return address;
  }
  return null;
}
function baseRelocationTargetWidth(machine, type) {
  if (type === 10) return 8;
  if (type === 3) return 4;
  if ((machine === 0x01c0 || machine === 0x01c4) && (type === 5 || type === 7)) return 8;
  if ((machine === 0x5032 || machine === 0x5064) && (type === 5 || type === 7 || type === 8)) return 4;
  if (type === 1 || type === 2 || type === 4) return 2;
  return 1;
}
function mappedBaseRelocationTargetSpan(image, rva, width, mappingOwners = null) {
  if (!Number.isSafeInteger(width) || width <= 0) return false;
  const sizeOfImage = image.metadata?.sizeOfImage;
  if (Number.isSafeInteger(sizeOfImage) && sizeOfImage >= 0 && (rva > sizeOfImage - width)) return false;
  const start = image.imageBase + BigInt(rva), finish = start + BigInt(width);
  const owners = mappingOwners || [...(image.sections || []), ...(image.segments || [])].filter(peExactMappingOwner);
  let cursor = start;
  while (cursor < finish) {
    let coveredTo = cursor;
    for (const owner of owners) {
      if (!owner || typeof owner.address !== 'bigint' || typeof owner.size !== 'bigint' || owner.size <= 0n) continue;
      const ownerEnd = owner.address + owner.size;
      if (owner.address <= cursor && cursor < ownerEnd && ownerEnd > coveredTo) coveredTo = ownerEnd;
    }
    if (coveredTo === cursor) return false;
    cursor = coveredTo;
  }
  return true;
}
export function parseBaseRelocations(r, dir, image, machine = null, sharedBudget = null) {
  if(!dir||!dir.rva||dir.size===0)return; const budget=ensureBudget(image,sharedBudget);
  if(dir.size<8){budget.partial('relocations:malformed-block','Malformed PE base-relocation block: directory is shorter than a block header');return;}
  if((dir.size&3)!==0){budget.partial('relocations:malformed-block','Malformed PE base-relocation block: directory size is not 4-byte aligned');return;}
  if((dir.rva&3)!==0){budget.partial('relocations:malformed-block',`Malformed PE base-relocation block at unaligned RVA 0x${dir.rva.toString(16)}`);return;}
  const span=mappedFileSpanForRva(image,dir.rva,dir.size);if(!span){budget.partial('relocations:directory-span','PE base-relocation directory crosses a mapped boundary');return;}
  let off=span.start;const end=span.spanEnd,allowed=allowedBaseRelocationTypes(machine,image.bits);
  if((off&3)!==0){budget.partial('relocations:malformed-block',`Malformed PE base-relocation block at file offset 0x${off.toString(16)}`);return;}
  const mappingOwners = [...(image.sections || []), ...(image.segments || [])].filter(peExactMappingOwner);
  const mergedOwners = buildMergedOwnerIntervals(mappingOwners);
  const sizeOfImage = image.metadata?.sizeOfImage;
  const hasSizeOfImage = Number.isSafeInteger(sizeOfImage) && sizeOfImage >= 0;
  let lastOwnerIdx = -1;
  while(off+8<=end){
    if((off&3)!==0){budget.partial('relocations:malformed-block',`Malformed PE base-relocation block at file offset 0x${off.toString(16)}`);break;}
    if(!budget.take({inputBytes:8,records:1,operations:1,estimatedHeapBytes:32},'relocation-block'))break;
    const pageRva=r.u32(off),blockSize=r.u32(off+4);if(blockSize<8||(blockSize&1)!==0||(blockSize&3)!==0||off+blockSize>end){budget.partial('relocations:malformed-block',`Malformed PE base-relocation block at file offset 0x${off.toString(16)}`);break;}
    const count=(blockSize-8)/2;
    for(let i=0;i<count;i++){
      if(!budget.take({inputBytes:2,records:1,objects:1,operations:1,estimatedHeapBytes:112},'relocation-entry'))break;
      const raw=r.u16(off+8+i*2),type=raw>>>12,within=raw&0xfff;if(!type)continue;if(!allowed.has(type)){budget.partial('relocations:unsupported-type',`Ignored reserved/unsupported PE base relocation type ${type} at RVA 0x${(pageRva+within).toString(16)}`);continue;}
      let addend=null;
      if(type===4){
        if(i+1>=count){budget.partial('relocations:highadj-payload',`Malformed PE HIGHADJ base relocation without its second adjustment slot at RVA 0x${(pageRva+within).toString(16)}`);break;}
        // HIGHADJ occupies two 16-bit slots. Preserve the previous conservative
        // budget charge for the payload slot even though it is not a record.
        if(!budget.take({inputBytes:2,records:1,objects:1,operations:1,estimatedHeapBytes:112},'relocation-entry'))break;
        addend=BigInt(r.i16(off+8+(i+1)*2));
        i++;
      }
      const targetRva=pageRva+within;
      let address=null, intervalIdx=-1;
      if(Number.isSafeInteger(targetRva)&&targetRva>=0&&targetRva<=0xffffffff&&(!hasSizeOfImage||targetRva<sizeOfImage)){
        const candidate=image.imageBase+BigInt(targetRva);
        intervalIdx=findMergedInterval(mergedOwners,candidate,lastOwnerIdx);
        if(intervalIdx>=0){lastOwnerIdx=intervalIdx;address=candidate;}
      }
      if(address===null){budget.partial('relocations:unmapped-target',`Ignored PE base relocation target outside loaded image at RVA 0x${targetRva.toString(16)}`);continue;}
      const targetWidth=baseRelocationTargetWidth(machine,type);
      const spanOk=Number.isSafeInteger(targetWidth)&&targetWidth>0&&(!hasSizeOfImage||targetRva<=sizeOfImage-targetWidth)&&(address+BigInt(targetWidth)<=mergedOwners[intervalIdx].end);
      if(!spanOk){budget.partial('relocations:target-span',`Ignored PE base relocation whose ${targetWidth}-byte target field crosses the loaded image at RVA 0x${targetRva.toString(16)}`);continue;}
      image.relocations.push({address,fileOffset:image.addressToOffset(address),type,symbol:null,addend,section:null,source:'PE-base-reloc'});
    }
    off+=blockSize;
  }
  if(off<end&&off+8>end)budget.partial('relocations:malformed-block',`Malformed PE base-relocation block at file offset 0x${off.toString(16)}: ${end-off} trailing byte(s)`);
}

export function parseCoffSymbols(r, ptr, count, image, sharedBudget = null) {
  if (!count) return;
  const budget = ensureBudget(image, sharedBudget);
  // PR #10239 (tests/ui/issue-bainary-L5-evidence-tab.test.mjs): a declared
  // symbol without a table pointer cannot certify a stripped file.
  if (!ptr) {
    budget.partial('coff:symbol-table-missing', 'PE declares COFF symbols without a symbol table pointer');
    return;
  }
  const tableBytes = count * 18;
  if(!Number.isSafeInteger(tableBytes)||ptr+tableBytes>r.length){budget.partial('coff:symbol-table-span','PE COFF symbol table exceeds the input');return;}
  const strBase=ptr+tableBytes;if(strBase+4>r.length){budget.partial('coff:string-table-header','PE COFF string table header is missing');return;}
  const strSize=r.u32(strBase),strEnd=Math.min(r.length,strBase+Math.max(4,strSize));if(strBase+strSize>r.length)budget.partial('coff:string-table-span','PE COFF string table is truncated');
  const sectionByIndex=new Map();
  for(const s of image.sections||[]){if(peExactMappingOwner(s)&&!sectionByIndex.has(s.index))sectionByIndex.set(s.index,s);}
  let i=0;
  while(i<count){
    if(!budget.take({inputBytes:18,records:1,objects:2,operations:2,estimatedHeapBytes:256},'coff-symbol-record'))break;
    const p=ptr+i*18;let name;
    if(r.u32(p)===0){const noff=r.u32(p+4);if(noff>=4&&noff<strSize&&strBase+noff<strEnd){name=mappedCStringAtOffset(r,strBase+noff,strEnd,budget,'COFF symbol');}else{budget.partial('coff:string-offset-out-of-range',`Ignored PE COFF symbol with out-of-range string table offset 0x${noff.toString(16)} (string table size 0x${strSize.toString(16)})`);name='';}}else{name=r.ascii(p,8);if(name&&!budget.take({stringBytes:name.length*2,estimatedHeapBytes:name.length*2+32},'coff-inline-name'))name='';}
    const value=r.u32(p+8),secNo=r.i16(p+12),type=r.u16(p+14),storage=r.u8(p+16),aux=r.u8(p+17);const sec=sectionByIndex.get(secNo);const address=sec?sec.address+BigInt(value):0n;
    const maxAddr=image.bits===32?0xffffffffn:0xffffffffffffffffn;
    const valueInSection=!!(sec&&sec.size!=null&&BigInt(value)<BigInt(sec.size));
    const addrOverflow=!!(sec&&address>maxAddr);
    const invalidSection=(secNo>0&&!sec)||secNo<-2;
    if(invalidSection){budget.partial('coff:invalid-section-number',`Ignored PE COFF symbol with invalid SectionNumber ${secNo}`);}
    else if(addrOverflow){budget.partial('coff:symbol-value-out-of-range',`Ignored PE COFF symbol ${name||`#${i}`} with Value 0x${value.toString(16)} exceeding ${image.bits}-bit address space`);}
    else if(name){if(sec&&!valueInSection){budget.partial('coff:symbol-value-out-of-range',`PE COFF symbol ${name} has Value 0x${value.toString(16)} outside section bounds`);}const derivedFunction=((type>>>4)&0x3)===2,executable=!!(valueInSection&&sec.perms?.execute),fileBacked=!!(address&&mappedFileRangeForAddress(image,address)),executableExternal=!!(executable&&storage===2);image.symbols.push({name,address,size:null,kind:derivedFunction?'function':'symbol',binding:storage===2?'global':'local',defined:secNo>0&&!!sec&&valueInSection,sectionIndex:secNo,source:'COFF'});if(derivedFunction&&executable&&fileBacked&&address)image.functions.push(functionSeed(address,{name,source:'symbol',confidence:0.98,exactFunctionStart:true,functionStartEvidence:'COFF derived function type'}));else if(executableExternal&&fileBacked&&address)image.functions.push(functionSeed(address,{name,source:'symbol-heuristic',confidence:0.55}));}
    if(aux>count-i-1){budget.partial('coff:aux-overrun','PE COFF auxiliary symbol records exceed declared symbol count');break;}i+=1+aux;
  }
}

export function directory(dirs, index) { return dirs[index] || { rva: 0, size: 0 }; }
function rvaToOffset(image, rva) {
  const o = image.addressToOffset(image.imageBase + BigInt(rva));
  return o == null || o > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(o);
}
export function peMachineName(m) {
  return ({ 0x014c: 'x86', 0x8664: 'x86_64', 0x01c0: 'arm', 0x01c4: 'armv7', 0xaa64: 'arm64', 0xa641: 'arm64ec', 0xa64e: 'arm64x', 0x5032: 'riscv32', 0x5064: 'riscv64' })[m] || `machine-${m.toString(16)}`;
}

export function resolveCoffSectionName(r, inlineName, ptrSymbols, count) {
  const raw = String(inlineName || '');
  const m = /^\/(\d+)$/.exec(raw);
  if (!m) return raw;
  if (!ptrSymbols || !Number.isInteger(count) || count < 0) return raw;
  const stringBase = ptrSymbols + count * 18;
  if (!Number.isSafeInteger(stringBase) || stringBase < 0 || stringBase + 4 > r.length) return raw;
  const stringSize = r.u32(stringBase);
  const offset = Number(m[1]);
  if (!Number.isSafeInteger(offset) || offset < 4 || offset >= stringSize || stringBase + offset >= r.length) return raw;
  const start = stringBase + offset;
  const max = Math.min(stringSize - offset, r.length - start);
  if (max <= 0) return raw;
  if (typeof r.check === 'function' && typeof r.findZero === 'function' && typeof r.decodeString === 'function') {
    r.check(start, max);
    const nulPos = r.findZero(start, start + max);
    if (nulPos < 0) return raw;
    return r.decodeString(start, nulPos) || raw;
  }
  if (r.slice(start, max).indexOf(0) < 0) return raw;
  return r.cstring(start, max) || raw;
}

function rvaFromDelayField(value, attrs, image) {
  if (!value) return 0;
  if (attrs & 1) return value >>> 0;
  const va = BigInt(value >>> 0), base = image.imageBase;
  if (va < base || va - base > 0xffffffffn) return 0;
  return Number(va - base);
}

export function parseDelayImports(r, dir, image, sharedBudget = null) {
  if(!dir||!dir.rva||!dir.size)return;const budget=ensureBudget(image,sharedBudget);if(dir.size<32){budget.partial('delay-imports:truncated-header',`PE delay-import directory size ${dir.size} is smaller than the 32-byte descriptor`);return;}const dirRange=mappedFileSpanForRva(image,dir.rva,dir.size);if(!dirRange){budget.partial('delay-imports:directory-span','PE delay-import directory crosses a mapped boundary');return;}
  let off=dirRange.start;const end=dirRange.spanEnd,ptrSize=image.bits===64?8:4;
  for(let guard=0;guard<65536&&off+32<=end;guard++,off+=32){
    if(!budget.take({inputBytes:32,records:1,operations:1,estimatedHeapBytes:32},'delay-import-descriptor'))break;
    const attrs=r.u32(off),nameField=r.u32(off+4),hmodField=r.u32(off+8),iatField=r.u32(off+12),intField=r.u32(off+16),bound=r.u32(off+20),unload=r.u32(off+24),stamp=r.u32(off+28);if(!(attrs||nameField||hmodField||iatField||intField||bound||unload||stamp))break;
    if((attrs>>>1)!==0){budget.partial('delay-imports:reserved-attributes','Ignored PE delay-import descriptor with reserved Attributes bits');continue;}
    const hmodRva=rvaFromDelayField(hmodField,attrs,image);
    if(!hmodRva||!mappedMemorySpanForRva(image,hmodRva,ptrSize)){budget.partial('delay-imports:module-handle-span','Ignored PE delay-import descriptor with unmapped/truncated module-handle storage');continue;}
    if(!mappedMemorySpanForRva(image,hmodRva,ptrSize,{writable:true})){budget.partial('delay-imports:module-handle-non-writable','Ignored PE delay-import descriptor with non-writable module-handle storage');continue;}
    const nameRva=rvaFromDelayField(nameField,attrs,image),iatRva=rvaFromDelayField(iatField,attrs,image),intRva=rvaFromDelayField(intField,attrs,image);const library=mappedCStringAtRva(r,image,nameRva,budget,'PE delay import library');
    const iatRange=mappedFileRangeForRva(image,iatRva),thunkRange=mappedFileRangeForRva(image,intRva||iatRva);if(!library||!iatRva||!iatRange||!thunkRange){budget.partial('delay-imports:malformed-descriptor','Ignored malformed PE delay-import descriptor');continue;}image.libraries.push(library);
    let terminated=false;
    for(let index=0;index<100000;index++){
      const thunkOff=thunkRange.start+index*ptrSize,iatOff=iatRange.start+index*ptrSize;if(thunkOff+ptrSize>thunkRange.end||iatOff+ptrSize>iatRange.end||thunkOff+ptrSize>r.length||iatOff+ptrSize>r.length)break;
      if(!budget.take({inputBytes:ptrSize*2,records:1,objects:1,operations:2,estimatedHeapBytes:192},'delay-import-thunk'))break;
      const raw=image.bits===64?r.u64(thunkOff):BigInt(r.u32(thunkOff));if(raw===0n){terminated=true;break;}const ordinalMask=image.bits===64?PE64_IMPORT_ORDINAL_FLAG:0x80000000n;let name=null,ordinal=null,hint=null;
      if(image.bits===64&&pe64ImportThunkHasReservedBits(raw,{nameIsRva:!!(attrs&1)})){budget.partial('delay-imports:malformed-thunk',`Ignored malformed PE32+ delay-import thunk with nonzero reserved bits for ${library||'<unknown>'}`);continue;}
      if(image.bits===32&&(raw&ordinalMask)&&((raw&0x7fff0000n)!==0n)){budget.partial('delay-imports:malformed-thunk',`Ignored malformed PE32 ordinal delay-import thunk with nonzero reserved bits 30..16 for ${library||'<unknown>'}`);continue;}
      if(raw&ordinalMask)ordinal=Number(raw&0xffffn);else{let ibnRva;if(attrs&1){const masked=raw&(image.bits===64?0x7fffffffn:0x7fffffffn);ibnRva=Number(masked);}else{const va=raw&(image.bits===64?0x7fffffffffffffffn:0x7fffffffn);ibnRva=va>=image.imageBase&&va-image.imageBase<=0xffffffffn?Number(va-image.imageBase):0;}const ibnRange=mappedFileRangeForRva(image,ibnRva);if(ibnRange&&ibnRange.start+2<ibnRange.end){hint=r.u16(ibnRange.start);name=mappedCStringAtOffset(r,ibnRange.start+2,ibnRange.end,budget,'PE delay import name');}if(!name){budget.partial('delay-imports:malformed-thunk',`Ignored malformed PE delay-import thunk for ${library||'<unknown>'}`);continue;}}
      const iatAddress=image.imageBase+BigInt(iatRva+index*ptrSize);image.imports.push({name:name||`#${ordinal}`,library,ordinal,hint,source:'PE-delay-import',sites:[{address:iatAddress,offset:BigInt(iatOff),kind:'delay-iat'}]});
    }
    if(!terminated)budget.partial('delay-imports:unterminated-thunk',`PE delay-import thunk table for ${library} reached its mapped boundary`);
  }
}

function readPointer(r, off, bits) { return bits===64?r.u64(off):BigInt(r.u32(off)); }

const IMAGE_GUARD_FLAG_FID_SUPPRESSED = 0x01;
const IMAGE_GUARD_FLAG_EXPORT_SUPPRESSED = 0x02;

function peInstructionAlignment(machine) {
  if (machine === 0xaa64 || machine === 0x01c0) return 4n;
  if (machine === 0x5032 || machine === 0x5064 || machine === 0x01c4) return 2n;
  return 1n;
}

export function parseTlsDirectory(r, dir, image, sharedBudget = null) {
  const need=image.bits===64?40:24;if(!dir||!dir.rva||!dir.size)return;const budget=ensureBudget(image,sharedBudget);if(dir.size<need){budget.partial('tls:truncated-header',`PE TLS directory size ${dir.size} is smaller than the ${need}-byte header`);return;}const hdr=mappedFileSpanForRva(image,dir.rva,need);if(!hdr){budget.partial('tls:directory-span','PE TLS directory header is not fully file-backed');return;}const off=hdr.start,callbacksVa=readPointer(r,off+(image.bits===64?24:12),image.bits),callbacks=[];
  if(callbacksVa){const ptrSize=image.bits===64?8:4,range=mappedFileRangeForAddress(image,callbacksVa);if(!range){budget.partial('tls:callback-table-span','PE TLS callback table is not file-backed');}else{let terminated=false;for(let i=0,p=range.start;i<65536&&p+ptrSize<=range.end;i++,p+=ptrSize){if(!budget.take({inputBytes:ptrSize,records:1,objects:1,operations:1,estimatedHeapBytes:128},'tls-callback'))break;const target=readPointer(r,p,image.bits);if(!target){terminated=true;break;}const sec=image.sectionAt(target);if(!sec?.perms?.execute)continue;if(!mappedFileRangeForAddress(image,target))continue;
    // A callback address that is not on the architecture's instruction
    // boundary cannot be a function entry: mirror seedValidatedEntrypoint()'s
    // alignment contract so crafted tables cannot mint misplaced seeds (#5667).
    const alignment=peInstructionAlignment(image.metadata?.machine);
    if(target%alignment!==0n){budget.partial('tls:callback-target-alignment',`Ignored PE TLS callback target 0x${target.toString(16)} not ${alignment}-byte aligned`);continue;}
    // #8787: an aligned ARM64 callback whose first byte is file-backed but whose
    // remaining instruction bytes fall in zero-fill must not mint a seed; require
    // the whole minimum instruction span to be file-backed.
    if(image.imageBase==null||BigInt(target)<image.imageBase||BigInt(target)-image.imageBase>0xffffffffn||!mappedFileSpanForRva(image,Number(BigInt(target)-image.imageBase),Number(alignment))){budget.partial('tls:callback-target-span',`Ignored PE TLS callback target 0x${target.toString(16)} whose ${alignment}-byte instruction span is not fully file-backed`);continue;}
    callbacks.push(target);image.functions.push(functionSeed(target,{source:'tls-callback',confidence:0.999}));}if(!terminated)budget.partial('tls:unterminated-callback-table','PE TLS callback table reached its mapped boundary without a zero terminator');}}
  image.metadata.tls={callbacks,callbacksAddress:callbacksVa||null};
}

export function parseLoadConfig(r, dir, image, sharedBudget = null) {
  if (!dir || !dir.rva || !dir.size) return;
  const budget = ensureBudget(image, sharedBudget);
  if (dir.size < 4) { budget.partial('load-config:truncated-header', `PE load-config directory size ${dir.size} is smaller than the 4-byte Size field`); return; }
  const head = mappedFileSpanForRva(image, dir.rva, 4);
  if (!head) {
    budget.partial('load-config:header-span', 'PE load-config header is not file-backed');
    return;
  }
  const off = head.start;
  const declared = Math.min(r.u32(off), dir.size);
  const full = mappedFileSpanForRva(image, dir.rva, declared);
  if (!full) {
    budget.partial('load-config:directory-span', 'PE load-config directory crosses a mapped boundary');
    return;
  }
  const is64 = image.bits === 64;
  const tableOffset = is64 ? 128 : 80;
  const countOffset = is64 ? 136 : 84;
  const flagsOffset = is64 ? 144 : 88;
  const ptrSize = is64 ? 8 : 4;
  if (declared < countOffset + ptrSize) return;

  const tableVa = readPointer(r, off + tableOffset, image.bits);
  const count64 = readPointer(r, off + countOffset, image.bits);
  const guardFlags = declared >= flagsOffset + 4 ? r.u32(off + flagsOffset) : 0;
  const extra = (guardFlags >>> 28) & 0xf;
  const entrySize = 4 + extra;
  const functions = [];
  const guardCFFunctionMetadata = [];
  const suppressedGuardCFFunctions = [];
  const exportSuppressedGuardCFFunctions = [];
  const tableRange = tableVa ? mappedFileRangeForAddress(image, tableVa) : null;

  if (tableVa && !tableRange) {
    budget.partial('load-config:guardcf-table-span', 'PE GuardCF table is not file-backed');
  }
  if (tableRange) {
    const capacity = Math.floor((tableRange.end - tableRange.start) / entrySize);
    if (count64 > BigInt(capacity)) {
      budget.partial('load-config:guardcf-count-span', 'PE GuardCF count exceeds its mapped file-backed table');
    }
    const count = Number(count64 < BigInt(capacity) ? count64 : BigInt(capacity));
    const entries = [];
    let previousRva = null;
    let ordered = true;
    for (let i = 0; i < count; i++) {
      if (!budget.take({ inputBytes: entrySize, records: 1, objects: 1, operations: 1, estimatedHeapBytes: 128 }, 'guardcf-function')) break;
      const p = tableRange.start + i * entrySize;
      const rva = r.u32(p);
      const metadataFlags = extra > 0 ? r.u8(p + 4) : 0;
      if (previousRva !== null && rva < previousRva) {
        budget.partial('load-config:guardcf-order', 'PE GuardCF function table RVAs are not sorted');
        ordered = false;
        break;
      }
      if (previousRva !== null && rva === previousRva) {
        budget.partial('load-config:guardcf-duplicate', `Ignored duplicate PE GuardCF function table RVA 0x${rva.toString(16)}`);
        continue;
      }
      previousRva = rva;
      entries.push([rva, metadataFlags]);
    }
    if (ordered) for (const [rva, metadataFlags] of entries) {
      if (!rva) continue;
      const address = image.imageBase + BigInt(rva);
      guardCFFunctionMetadata.push({ rva, address, flags: metadataFlags });
      const sec = image.sectionAt(address);
      if (!sec?.perms?.execute) continue;
      if (!mappedFileRangeForAddress(image, address)) continue;
      // GuardCF targets are function entries: reject addresses that are not on
      // the architecture's instruction boundary (seedValidatedEntrypoint's
      // alignment contract), so crafted tables cannot mint misplaced seeds (#5667).
      const alignment = peInstructionAlignment(image.metadata?.machine);
      if (address % alignment !== 0n) {
        budget.partial('load-config:guardcf-target-alignment', `Ignored PE GuardCF target 0x${address.toString(16)} not ${alignment}-byte aligned`);
        continue;
      }
      // #8787: require the whole minimum instruction span to be file-backed, not
      // just the first byte, so an aligned ARM64 GuardCF target straddling the
      // raw/zero-fill boundary cannot mint a high-confidence seed.
      if (!mappedFileSpanForRva(image, rva, Number(alignment))) {
        budget.partial('load-config:guardcf-target-span', `Ignored PE GuardCF target 0x${address.toString(16)} whose ${alignment}-byte instruction span is not fully file-backed`);
        continue;
      }
      if (metadataFlags & IMAGE_GUARD_FLAG_FID_SUPPRESSED) {
        suppressedGuardCFFunctions.push(address);
        continue;
      }
      if (metadataFlags & IMAGE_GUARD_FLAG_EXPORT_SUPPRESSED) {
        exportSuppressedGuardCFFunctions.push(address);
      }
      functions.push(address);
      image.functions.push(functionSeed(address, { source: 'guard-cf', confidence: 0.995 }));
    }
  }
  image.metadata.loadConfig = {
    guardFlags,
    guardCFFunctionTable: tableVa || null,
    guardCFFunctionCount: count64,
    guardCFFunctions: functions,
    guardCFFunctionMetadata,
    suppressedGuardCFFunctions,
    exportSuppressedGuardCFFunctions,
  };
  parseCHPELoadConfig(r, off, declared, image, budget, mappedFileRangeForRva, mappedFileSpanForRva);
}
