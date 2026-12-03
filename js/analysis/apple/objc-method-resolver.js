/**
 * Stripped Mach-O Objective-C Method Resolver
 *
 * Recovers Objective-C classes, metaclasses, categories, superclasses, selectors,
 * and IMP function VAs from stripped Mach-O binaries (`__objc_classlist`, `__objc_catlist`),
 * supporting both modern relative small method lists (`0x80000000`) and 64-bit large
 * method lists under DYLD_CHAINED_PTR_64_OFFSET, arm64e (formats 1/7/9/10/12), PAC, and raw VAs.
 *
 * Zero external static dependencies (self-contained pure JS).
 */

const U32_MASK = 0xffffffffn;
const U36_MASK = 0xfffffffffn;
const U43_MASK = 0x7ffffffffffn;
const U48_MASK = 0x0000ffffffffffffn;
const U64_MAX = 0xffffffffffffffffn;
const BIT62 = 1n << 62n;
const BIT63 = 1n << 63n;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const TWO_POW_32 = 4294967296;
const MAX_METHODS_PER_LIST = 16384;
const DEFAULT_MAX_CLASSES = 50000;
const DEFAULT_MAX_TOTAL_METHODS = 500000;
const DEFAULT_MAX_TOTAL_IVARS = 250000;
const DEFAULT_MAX_TOTAL_LIST_ENTRIES = 1000000;
const CLASS_NAME_RE = /^[A-Za-z_$.][A-Za-z0-9_$.:+<>-]*$/;
const IVAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

const HAS_NODE_BUFFER = typeof Buffer !== 'undefined' && typeof Buffer.from === 'function';
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function toBigIntSafe(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeSectionList(sections, bytesLen) {
  if (!Array.isArray(sections)) return [];
  const out = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (!s || typeof s !== 'object') continue;
    const va = toBigIntSafe(s.address ?? s.vaddr ?? s.addr ?? s.vmAddr ?? s.va);
    const foffRaw = s.fileOffset ?? s.offset ?? s.fileOff ?? s.foff;
    const foff = typeof foffRaw === 'bigint' ? Number(foffRaw) : Number(foffRaw);
    const sizeRaw = s.size ?? s.byteLength ?? s.fileSize ?? 0;
    const size = typeof sizeRaw === 'bigint' ? Number(sizeRaw) : Number(sizeRaw);
    const fsizeRaw = s.fileSize ?? s.size ?? s.byteLength ?? 0;
    const fsize = typeof fsizeRaw === 'bigint' ? Number(fsizeRaw) : Number(fsizeRaw);
    if (va == null || !Number.isFinite(foff) || foff < 0 || !Number.isSafeInteger(size) || size <= 0) continue;
    const clampedFsize = Math.min(Math.max(0, Number.isFinite(fsize) ? fsize : size), Math.max(0, bytesLen - foff));
    if (clampedFsize <= 0) continue;
    const vaEnd = va + BigInt(size);
    const safeNum = vaEnd <= MAX_SAFE_BIG;
    out.push({
      name: String(s.name || s.sectname || ''),
      segment: String(s.segment || s.segname || ''),
      va,
      vaEnd,
      vaNum: safeNum ? Number(va) : NaN,
      vaEndNum: safeNum ? Number(vaEnd) : NaN,
      foff,
      fsize: clampedFsize,
    });
  }
  out.sort((a, b) => (a.va < b.va ? -1 : a.va > b.va ? 1 : 0));
  return out;
}

function decodeAsciiUnrolled(bytes, off, end) {
  let out = '';
  let i = off;
  const end8 = end - 7;
  for (; i < end8; i += 8) {
    out += String.fromCharCode(
      bytes[i],
      bytes[i + 1],
      bytes[i + 2],
      bytes[i + 3],
      bytes[i + 4],
      bytes[i + 5],
      bytes[i + 6],
      bytes[i + 7],
    );
  }
  for (; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function normalizeVaRanges(sections, totalFileSize = Infinity) {
  if (!Array.isArray(sections)) return [];
  const out = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (!s || typeof s !== 'object') continue;
    const va = toBigIntSafe(s.address ?? s.vaddr ?? s.addr ?? s.vmAddr ?? s.va);
    const foffRaw = s.fileOffset ?? s.offset ?? s.fileOff ?? s.foff;
    const foff = typeof foffRaw === 'bigint' ? Number(foffRaw) : Number(foffRaw);
    const sizeRaw = s.size ?? s.byteLength ?? s.fileSize ?? 0;
    const size = typeof sizeRaw === 'bigint' ? Number(sizeRaw) : Number(sizeRaw);
    const fsizeRaw = s.fileSize ?? s.size ?? s.byteLength ?? 0;
    const fsize = typeof fsizeRaw === 'bigint' ? Number(fsizeRaw) : Number(fsizeRaw);
    if (va == null || !Number.isFinite(foff) || foff < 0 || !Number.isSafeInteger(size) || size <= 0) continue;
    const clampedFsize = Math.min(Math.max(0, Number.isFinite(fsize) ? fsize : size), Math.max(0, totalFileSize - foff));
    if (clampedFsize <= 0) continue;
    const vaEnd = va + BigInt(size);
    const safeNum = vaEnd <= MAX_SAFE_BIG;
    out.push({ va, vaEnd, vaNum: safeNum ? Number(va) : NaN, vaEndNum: safeNum ? Number(vaEnd) : NaN, fsize: clampedFsize });
  }
  out.sort((a, b) => (a.va < b.va ? -1 : a.va > b.va ? 1 : 0));
  return out;
}

function createImageReader(bytes, sections, vaSections = null, totalFileSize = Infinity) {
  const bytesLen = bytes.length;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nodeBuf = HAS_NODE_BUFFER
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : null;
  const aligned4 = IS_LITTLE_ENDIAN && ((bytes.byteOffset & 3) === 0);
  const u32 = aligned4 ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2) : null;
  const i32 = aligned4 ? new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2) : null;
  const aligned8 = IS_LITTLE_ENDIAN && ((bytes.byteOffset & 7) === 0) && typeof BigUint64Array !== 'undefined';
  const u64 = aligned8 ? new BigUint64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 3) : null;

  const secs = normalizeSectionList(sections, bytesLen);
  const n = secs.length;
  const allSafeNum = n > 0 && secs[n - 1].vaEnd <= MAX_SAFE_BIG;

  // 2-entry MRU section cache (classlist / methodlist / selrefs / methname alternate across 2-3 sections)
  let lastSec = null;
  let prevSec = null;

  const findSection = (va) => {
    let s = lastSec;
    if (s !== null && va >= s.va && va < s.vaEnd) return s;
    s = prevSec;
    if (s !== null && va >= s.va && va < s.vaEnd) {
      prevSec = lastSec;
      lastSec = s;
      return s;
    }
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cur = secs[mid];
      if (va < cur.va) hi = mid - 1;
      else if (va >= cur.vaEnd) lo = mid + 1;
      else {
        prevSec = lastSec;
        lastSec = cur;
        return cur;
      }
    }
    return null;
  };

  const vaToOffset = (va) => {
    if (va == null || va <= 0n) return -1;
    let s = lastSec;
    if (s === null || va < s.va || va >= s.vaEnd) {
      s = prevSec;
      if (s !== null && va >= s.va && va < s.vaEnd) {
        prevSec = lastSec;
        lastSec = s;
      } else {
        let lo = 0;
        let hi = n - 1;
        s = null;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const cur = secs[mid];
          if (va < cur.va) hi = mid - 1;
          else if (va >= cur.vaEnd) lo = mid + 1;
          else {
            prevSec = lastSec;
            lastSec = cur;
            s = cur;
            break;
          }
        }
        if (s === null) return -1;
      }
    }
    const delta = Number(va - s.va);
    if (delta < 0 || delta >= s.fsize) return -1;
    return s.foff + delta;
  };

  const vaToOffsetNum = (vaNum) => {
    if (vaNum <= 0) return -1;
    let s = lastSec;
    if (s === null || vaNum < s.vaNum || vaNum >= s.vaEndNum) {
      s = prevSec;
      if (s !== null && vaNum >= s.vaNum && vaNum < s.vaEndNum) {
        prevSec = lastSec;
        lastSec = s;
      } else {
        let lo = 0;
        let hi = n - 1;
        s = null;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const cur = secs[mid];
          if (vaNum < cur.vaNum) hi = mid - 1;
          else if (vaNum >= cur.vaEndNum) lo = mid + 1;
          else {
            prevSec = lastSec;
            lastSec = cur;
            s = cur;
            break;
          }
        }
        if (s === null) return -1;
      }
    }
    const delta = vaNum - s.vaNum;
    if (delta < 0 || delta >= s.fsize) return -1;
    return s.foff + delta;
  };

  const readU32Off = (off) => {
    if (off < 0 || off + 4 > bytesLen) return null;
    if (u32 !== null && (off & 3) === 0) return u32[off >>> 2];
    return dv.getUint32(off, true);
  };

  const readI32Off = (off) => {
    if (off < 0 || off + 4 > bytesLen) return null;
    if (i32 !== null && (off & 3) === 0) return i32[off >>> 2];
    return dv.getInt32(off, true);
  };

  const readU64Off = (off) => {
    if (off < 0 || off + 8 > bytesLen) return null;
    if (u64 !== null && (off & 7) === 0) return u64[off >>> 3];
    return dv.getBigUint64(off, true);
  };

  const readCStringAtOff = (off, maxLen = 256, noSpace = false) => {
    if (off < 0) return null;
    const limit = off + maxLen < bytesLen ? off + maxLen : bytesLen;
    const minByte = noSpace ? 0x21 : 0x20;
    let end = off;
    while (end < limit) {
      const b = bytes[end];
      if (b === 0) break;
      if (b < minByte || b > 0x7e) return null;
      end++;
    }
    if (end === off || end >= bytesLen || bytes[end] !== 0) return null;
    return nodeBuf !== null ? nodeBuf.toString('latin1', off, end) : decodeAsciiUnrolled(bytes, off, end);
  };

  const readCStringAtVa = (va, maxLen = 256) => {
    const off = vaToOffset(va);
    if (off < 0) return null;
    return readCStringAtOff(off, maxLen, false);
  };

  const vaRanges = vaSections ? normalizeVaRanges(vaSections, totalFileSize) : secs;
  const vaCount = vaRanges.length;
  let lastVaRange = null;
  const hasMappedVa = (va) => {
    if (!vaSections) return vaToOffset(va) >= 0;
    if (lastVaRange !== null && va >= lastVaRange.va && va < lastVaRange.vaEnd) return true;
    let lo = 0, hi = vaCount - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cur = vaRanges[mid];
      if (va < cur.va) hi = mid - 1;
      else if (va >= cur.vaEnd) lo = mid + 1;
      else { lastVaRange = cur; return true; }
    }
    return false;
  };
  const hasMappedVaNum = (vaNum) => {
    if (!vaSections) return vaToOffsetNum(vaNum) >= 0;
    if (lastVaRange !== null && vaNum >= lastVaRange.vaNum && vaNum < lastVaRange.vaEndNum) return true;
    let lo = 0, hi = vaCount - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cur = vaRanges[mid];
      if (vaNum < cur.vaNum) hi = mid - 1;
      else if (vaNum >= cur.vaEndNum) lo = mid + 1;
      else { lastVaRange = cur; return true; }
    }
    return false;
  };

  return {
    secs,
    u32,
    i32,
    bytesLen,
    allSafeNum,
    findSection,
    vaToOffset,
    vaToOffsetNum,
    hasMappedVa,
    hasMappedVaNum,
    readU32Off,
    readI32Off,
    readU64Off,
    readCStringAtOff,
    readCStringAtVa,
  };
}

function decodeObjcPointerFast(raw, imageBase, pointerFormat, stripPac, reader) {
  if (raw == null || raw === 0n) return null;

  if (
    pointerFormat === 1
    || pointerFormat === 7
    || pointerFormat === 9
    || pointerFormat === 10
    || pointerFormat === 12
  ) {
    const auth = ((raw >> 63n) & 1n) !== 0n;
    const bind = ((raw >> 62n) & 1n) !== 0n;
    if (bind) return null;
    if (auth) {
      const offset = raw & U32_MASK;
      if (offset === 0n) return null;
      const target = imageBase + offset;
      return target <= U64_MAX ? target : null;
    }
    const target = raw & U43_MASK;
    if (target === 0n) return null;
    if (pointerFormat === 1 || pointerFormat === 10) {
      if (!reader || reader.hasMappedVa(target)) return target;
      if (imageBase > 0n) {
        const rebased = imageBase + target;
        if (rebased <= U64_MAX && reader.hasMappedVa(rebased)) return rebased;
      }
      return target;
    }
    const rebased = imageBase + target;
    if (rebased <= U64_MAX && (!reader || reader.hasMappedVa(rebased))) return rebased;
    if (reader && target >= imageBase && reader.hasMappedVa(target)) return target;
    return rebased <= U64_MAX ? rebased : null;
  }

  // Mach-O DYLD_CHAINED_PTR_64_OFFSET bind bit (bit 63) or arm64e auth/PAC pointer
  if ((raw & BIT63) !== 0n) {
    if (stripPac && imageBase > 0n) {
      if (pointerFormat == null && (raw & BIT62) === 0n) {
        const offset = raw & U32_MASK;
        if (offset > 0n) {
          const authRebase = imageBase + offset;
          if (authRebase <= U64_MAX && (!reader || reader.hasMappedVa(authRebase))) {
            return authRebase;
          }
        }
      }
      const stripped = raw & U48_MASK;
      if (reader && reader.hasMappedVa(stripped)) return stripped;
    }
    return null;
  }

  // Raw VA in known section or code
  if (imageBase > 0n && raw >= imageBase) {
    if (!reader || reader.hasMappedVa(raw)) return raw;
  }

  // Chained offset rebase (low 36 bits relative to imageBase)
  if (imageBase > 0n) {
    const cand = imageBase + (raw & U36_MASK);
    if (cand > imageBase && (!reader || reader.hasMappedVa(cand))) return cand;
  }

  // PAC-stripped VA fallback
  if (stripPac) {
    const stripped = raw & U48_MASK;
    if (stripped > 0n && (!reader || reader.hasMappedVa(stripped))) return stripped;
  }

  return null;
}

/**
 * Zero-BigInt pointer decoder for safe-integer (< 2^53) Mach-O sections when
 * reading 4-byte aligned little-endian 64-bit pointers via Uint32Array.
 * Returns decoded VA as Number, or -1 if invalid/unmapped.
 */
function decodeObjcPointerNum(lo, hi, imageBaseNum, pointerFormat, stripPac, reader) {
  if ((lo | hi) === 0) return -1;

  if (
    pointerFormat === 1
    || pointerFormat === 7
    || pointerFormat === 9
    || pointerFormat === 10
    || pointerFormat === 12
  ) {
    const auth = (hi & 0x80000000) !== 0;
    const bind = (hi & 0x40000000) !== 0;
    if (bind) return -1;
    if (auth) {
      if (lo === 0) return -1;
      return imageBaseNum + lo;
    }
    const target = ((hi & 0x7ff) * TWO_POW_32) + lo;
    if (target === 0) return -1;
    if (pointerFormat === 1 || pointerFormat === 10) {
      if (reader.hasMappedVaNum(target)) return target;
      if (imageBaseNum > 0) {
        const rebased = imageBaseNum + target;
        if (reader.hasMappedVaNum(rebased)) return rebased;
      }
      return target;
    }
    const rebased = imageBaseNum + target;
    if (reader.hasMappedVaNum(rebased)) return rebased;
    if (target >= imageBaseNum && reader.hasMappedVaNum(target)) return target;
    return rebased;
  }

  // Bit 63 set: bind or arm64e auth/PAC
  if ((hi & 0x80000000) !== 0) {
    if (stripPac && imageBaseNum > 0) {
      if (pointerFormat == null && (hi & 0x40000000) === 0 && lo > 0) {
        const authRebase = imageBaseNum + lo;
        if (reader.hasMappedVaNum(authRebase)) return authRebase;
      }
      const stripped = ((hi & 0xffff) * TWO_POW_32) + lo;
      if (reader.hasMappedVaNum(stripped)) return stripped;
    }
    return -1;
  }

  // Raw VA in known section (only representable accurately in Number when hi <= 0x1fffff)
  if (imageBaseNum > 0 && hi <= 0x1fffff) {
    const rawNum = (hi * TWO_POW_32) + lo;
    if (rawNum >= imageBaseNum && reader.hasMappedVaNum(rawNum)) return rawNum;
  }

  // Chained offset rebase (low 36 bits relative to imageBase)
  if (imageBaseNum > 0) {
    const low36 = ((hi & 0xf) * TWO_POW_32) + lo;
    if (low36 > 0) {
      const cand = imageBaseNum + low36;
      if (reader.hasMappedVaNum(cand)) return cand;
    }
  }

  // PAC-stripped VA fallback (low 48 bits)
  if (stripPac) {
    const stripped = ((hi & 0xffff) * TWO_POW_32) + lo;
    if (stripped > 0 && reader.hasMappedVaNum(stripped)) return stripped;
  }

  return -1;
}

function isValidClassName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 256) return false;
  if (name === '__proto__' || name === 'constructor' || name === 'prototype') return false;
  return CLASS_NAME_RE.test(name);
}

/**
 * Resolve Objective-C classes and method IMP VAs from a stripped Mach-O image.
 *
 * @param {object} opts
 * @returns {{
 *   classes: Array<{ className: string, superClass: string|null, methods: Array<{ imp: bigint, selector: string|null }>, classMethods: Array<{ imp: bigint, selector: string|null }> }>,
 *   methodsByIMP: Map<bigint, { imp: bigint, className: string, selector: string|null, classMethod: boolean }>,
 *   completeness: 'complete'|'partial',
 *   truncated: boolean,
 *   stats: { classListCount: number, catListCount: number, classesRecovered: number, methodsRecovered: number, elapsedMs: number }
 * }}
 */
export function resolveStrippedObjcMethods(opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const empty = () => ({
    classes: [],
    methodsByIMP: new Map(),
    classSymbols: new Map(),
    ivarSymbols: new Map(),
    completeness: 'complete',
    truncated: false,
    stats: {
      classListCount: 0,
      catListCount: 0,
      classesRecovered: 0,
      methodsRecovered: 0,
      elapsedMs: 0,
    },
  });

  if (!opts || typeof opts !== 'object') return empty();
  const image = opts.image && typeof opts.image === 'object' ? opts.image : null;
  const rawBytes = (opts.bytes instanceof Uint8Array)
    ? opts.bytes
    : (image?.bytes instanceof Uint8Array ? image.bytes : null);
  if (!(rawBytes instanceof Uint8Array) || rawBytes.length < 16) return empty();

  const sections = Array.isArray(image?.sections) ? image.sections : (Array.isArray(opts.sections) ? opts.sections : []);
  if (sections.length === 0) return empty();

  const ptrSize = opts.ptrSize === 4 ? 4 : 8;
  if (ptrSize !== 8) return empty();

  const imageBase = toBigIntSafe(opts.imageBase ?? image?.imageBase ?? 0n) ?? 0n;
  const textLo = toBigIntSafe(opts.textLo) ?? 0n;
  const textHi = toBigIntSafe(opts.textHi) ?? 0n;
  const pointerFormat = opts.pointerFormat ?? null;
  const stripPac = opts.stripPac !== false;
  const maxClasses = Number.isInteger(opts.maxClasses) && opts.maxClasses > 0 ? opts.maxClasses : DEFAULT_MAX_CLASSES;
  const maxTotalMethods = Number.isInteger(opts.maxTotalMethods) && opts.maxTotalMethods > 0 ? opts.maxTotalMethods : DEFAULT_MAX_TOTAL_METHODS;
  const maxTotalIvars = Number.isInteger(opts.maxTotalIvars) && opts.maxTotalIvars > 0 ? opts.maxTotalIvars : DEFAULT_MAX_TOTAL_IVARS;
  const maxTotalListEntries = Number.isInteger(opts.maxTotalListEntries) && opts.maxTotalListEntries > 0 ? opts.maxTotalListEntries : DEFAULT_MAX_TOTAL_LIST_ENTRIES;

  const reader = createImageReader(rawBytes, sections, opts.vaSections || null, opts.totalFileSize ?? Infinity);
  const bytesLen = reader.bytesLen;
  const u32 = reader.u32;
  const i32 = reader.i32;

  const classListSecs = [];
  const catListSecs = [];
  const classRefsSecs = [];
  let textSec = null;
  for (let i = 0; i < reader.secs.length; i++) {
    const s = reader.secs[i];
    if (s.name === '__objc_classlist') classListSecs.push(s);
    else if (s.name === '__objc_catlist') catListSecs.push(s);
    else if (s.name === '__objc_classrefs') classRefsSecs.push(s);
    else if (s.name === '__text' && (s.segment === '__TEXT' || s.segment === '__TEXT_EXEC') && !textSec) textSec = s;
  }

  if (classListSecs.length === 0 && catListSecs.length === 0) return empty();

  const codeLo = textHi > textLo ? textLo : (textSec ? textSec.va : 0n);
  const codeHi = textHi > textLo ? textHi : (textSec ? textSec.vaEnd : 0n);
  if (codeHi <= codeLo) return empty();

  const fastNumMode = reader.allSafeNum && u32 !== null && imageBase <= MAX_SAFE_BIG && codeHi <= MAX_SAFE_BIG;
  const imageBaseNum = fastNumMode ? Number(imageBase) : NaN;
  const codeLoNum = fastNumMode ? Number(codeLo) : NaN;
  const codeHiNum = fastNumMode ? Number(codeHi) : NaN;

  const isCodeVa = (va) => va != null && va >= codeLo && va < codeHi;

  const resolveIndirectSelectorAtOff = (off) => {
    if (fastNumMode && (off & 3) === 0 && off + 8 <= bytesLen) {
      const idx = off >>> 2;
      const targetNum = decodeObjcPointerNum(u32[idx], u32[idx + 1], imageBaseNum, pointerFormat, stripPac, reader);
      if (targetNum <= 0) return null;
      const strOff = reader.vaToOffsetNum(targetNum);
      return strOff >= 0 ? reader.readCStringAtOff(strOff, 256, true) : null;
    }
    const rawPtr = reader.readU64Off(off);
    if (rawPtr == null) return null;
    const targetVa = decodeObjcPointerFast(rawPtr, imageBase, pointerFormat, stripPac, reader);
    if (targetVa == null) return null;
    const strOff = reader.vaToOffset(targetVa);
    return strOff >= 0 ? reader.readCStringAtOff(strOff, 256, true) : null;
  };

  const resolveSelectorAtOff = (off, isDirectSelector = false) => {
    if (off < 0) return null;
    if (isDirectSelector) {
      const direct = reader.readCStringAtOff(off, 256, true);
      if (direct !== null) return direct;
      return resolveIndirectSelectorAtOff(off);
    }
    // When 0x40000000 is clear, name_rel points to an indirect selref pointer
    // (e.g. __objc_selrefs). Dereference first so chained offsets whose low bytes
    // happen to be printable ASCII are never misread as selector strings.
    const indirect = resolveIndirectSelectorAtOff(off);
    if (indirect !== null) return indirect;
    return reader.readCStringAtOff(off, 256, true);
  };

  const classMap = new Map(); // className -> record
  const classVaToName = new Map(); // classVa -> className
  const methodsByIMP = new Map();
  const classSymbols = new Map();
  const ivarSymbols = new Map();
  let truncated = false;
  let totalMethods = 0;
  let totalIvars = 0;
  let totalListEntries = 0;
  const consumeListEntry = () => {
    if (totalListEntries >= maxTotalListEntries) {
      truncated = true;
      return false;
    }
    totalListEntries++;
    return true;
  };

  const getOrCreateClass = (className, superClass = null) => {
    let rec = classMap.get(className);
    if (!rec) {
      if (classMap.size >= maxClasses) {
        truncated = true;
        return null;
      }
      rec = {
        className,
        superClass,
        methods: [],
        classMethods: [],
        _seenImps: null,
        _lastImp: -1n,
        _seenArr: null,
      };
      classMap.set(className, rec);
    } else if (!rec.superClass && superClass) {
      rec.superClass = superClass;
    }
    return rec;
  };

  const recordMethodOnClass = (rec, targetArr, imp, selector, isClassMethod, categoryName = null) => {
    let isDup = false;
    if (rec._seenImps !== null) {
      if (rec._seenImps.has(imp)) {
        isDup = true;
      } else {
        rec._seenImps.add(imp);
      }
    } else if (imp > rec._lastImp) {
      rec._lastImp = imp;
      if (rec._seenArr === null) rec._seenArr = [imp];
      else rec._seenArr.push(imp);
    } else {
      // Promote to Set on first out-of-order or duplicate IMP for this class.
      const s = new Set(rec._seenArr);
      rec._seenArr = null;
      rec._seenImps = s;
      if (s.has(imp)) {
        isDup = true;
      } else {
        s.add(imp);
      }
    }
    if (!isDup) {
      if (totalMethods >= maxTotalMethods) {
        truncated = true;
        return false;
      }
      totalMethods++;
      targetArr.push({ imp, selector });
    }
    if (!methodsByIMP.has(imp)) {
      methodsByIMP.set(imp, {
        imp,
        className: rec.className,
        selector,
        classMethod: isClassMethod,
        ...(categoryName ? { categoryName } : {}),
      });
    }
    return true;
  };

  const ingestMethodList = (mlistVa, rec, isClassMethod, categoryName = null) => {
    if (mlistVa == null || mlistVa <= 0n || !rec) return;
    const mlistOff = reader.vaToOffset(mlistVa);
    if (mlistOff < 0 || mlistOff + 8 > bytesLen) return;
    const entsizeAndFlags = reader.readU32Off(mlistOff);
    const count = reader.readU32Off(mlistOff + 4);
    if (entsizeAndFlags == null || count == null || count === 0) return;
    const isRelative = (entsizeAndFlags & 0x80000000) !== 0;
    const isDirectSelector = (entsizeAndFlags & 0x40000000) !== 0;
    const entsize = entsizeAndFlags & 0xfffc;
    const safeCount = count < MAX_METHODS_PER_LIST ? count : MAX_METHODS_PER_LIST;
    const targetArr = isClassMethod ? rec.classMethods : rec.methods;

    if (isRelative) {
      if (entsize < 12) return;
      if (fastNumMode && mlistVa <= MAX_SAFE_BIG && (mlistOff & 3) === 0 && (entsize & 3) === 0) {
        let entryNum = Number(mlistVa) + 8;
        let entryOff = mlistOff + 8;
        const stepU32 = entsize >>> 2;
        let idx = entryOff >>> 2;
        for (let i = 0; i < safeCount; i++) {
          if (entryOff + 12 > bytesLen || !consumeListEntry()) break;
          const nameRel = i32[idx];
          const impRel = i32[idx + 2];
          if (impRel !== 0) {
            const impNum = entryNum + 8 + impRel;
            if (impNum >= codeLoNum && impNum < codeHiNum) {
              const selNum = entryNum + nameRel;
              const selOff = selNum > 0 && selNum >= imageBaseNum ? reader.vaToOffsetNum(selNum) : -1;
              const selector = selOff >= 0 ? resolveSelectorAtOff(selOff, isDirectSelector) : null;
              if (!recordMethodOnClass(rec, targetArr, BigInt(impNum), selector, isClassMethod, categoryName)) break;
            }
          }
          entryNum += entsize;
          entryOff += entsize;
          idx += stepU32;
        }
        return;
      }

      const stepBig = BigInt(entsize);
      let entryVa = mlistVa + 8n;
      let entryOff = mlistOff + 8;
      for (let i = 0; i < safeCount; i++) {
        if (entryOff + 12 > bytesLen || !consumeListEntry()) break;
        const nameRel = reader.readI32Off(entryOff);
        const impRel = reader.readI32Off(entryOff + 8);
        if (nameRel !== null && impRel !== null && impRel !== 0) {
          const impVa = entryVa + 8n + BigInt(impRel);
          if (impVa >= codeLo && impVa < codeHi) {
            const selVa = entryVa + BigInt(nameRel);
            const selOff = selVa > 0n && selVa >= imageBase ? reader.vaToOffset(selVa) : -1;
            const selector = selOff >= 0 ? resolveSelectorAtOff(selOff, isDirectSelector) : null;
            if (!recordMethodOnClass(rec, targetArr, impVa, selector, isClassMethod, categoryName)) break;
          }
        }
        entryVa += stepBig;
        entryOff += entsize;
      }
      return;
    }

    if (entsize < 24) return;
    if (fastNumMode && (mlistOff & 3) === 0 && (entsize & 3) === 0) {
      let entryOff = mlistOff + 8;
      const stepU32 = entsize >>> 2;
      let idx = entryOff >>> 2;
      for (let i = 0; i < safeCount; i++) {
        if (entryOff + 24 > bytesLen || !consumeListEntry()) break;
        const impLo = u32[idx + 4];
        const impHi = u32[idx + 5];
        let impNum = decodeObjcPointerNum(impLo, impHi, imageBaseNum, pointerFormat, stripPac, reader);
        if (impNum < 0 && impHi <= 0x1fffff) {
          const rawImpNum = (impHi * TWO_POW_32) + impLo;
          if (rawImpNum >= codeLoNum && rawImpNum < codeHiNum) impNum = rawImpNum;
        }
        if (impNum >= codeLoNum && impNum < codeHiNum) {
          const nameNum = decodeObjcPointerNum(u32[idx], u32[idx + 1], imageBaseNum, pointerFormat, stripPac, reader);
          let selector = null;
          if (nameNum > 0) {
            const strOff = reader.vaToOffsetNum(nameNum);
            if (strOff >= 0) selector = reader.readCStringAtOff(strOff, 256, false);
          }
          if (!recordMethodOnClass(rec, targetArr, BigInt(impNum), selector, isClassMethod, categoryName)) break;
        }
        entryOff += entsize;
        idx += stepU32;
      }
      return;
    }

    let entryOff = mlistOff + 8;
    for (let i = 0; i < safeCount; i++) {
      if (entryOff + 24 > bytesLen || !consumeListEntry()) break;
      const rawName = reader.readU64Off(entryOff);
      const rawImp = reader.readU64Off(entryOff + 16);
      if (rawName != null && rawImp != null) {
        let impVa = decodeObjcPointerFast(rawImp, imageBase, pointerFormat, stripPac, reader);
        if (impVa == null && rawImp >= codeLo && rawImp < codeHi) impVa = rawImp;
        if (isCodeVa(impVa)) {
          const nameVa = decodeObjcPointerFast(rawName, imageBase, pointerFormat, stripPac, reader);
          const selector = nameVa ? reader.readCStringAtVa(nameVa, 256) : null;
          if (!recordMethodOnClass(rec, targetArr, impVa, selector, isClassMethod, categoryName)) break;
        }
      }
      entryOff += entsize;
    }
  };

  const readClassNameFromClassVa = (clsVa) => {
    if (clsVa == null) return null;
    const cached = classVaToName.get(clsVa);
    if (cached !== undefined) return cached;
    const clsOff = reader.vaToOffset(clsVa);
    if (clsOff < 0 || clsOff + 40 > bytesLen) return null;
    const rawRo = reader.readU64Off(clsOff + 32);
    if (rawRo == null) return null;
    const roVa = decodeObjcPointerFast(rawRo & ~7n, imageBase, pointerFormat, stripPac, reader);
    if (roVa == null) return null;
    const roOff = reader.vaToOffset(roVa);
    if (roOff < 0 || roOff + 40 > bytesLen) return null;
    const rawName = reader.readU64Off(roOff + 24);
    const nameVa = decodeObjcPointerFast(rawName, imageBase, pointerFormat, stripPac, reader);
    const className = nameVa ? reader.readCStringAtVa(nameVa, 256) : null;
    if (!isValidClassName(className)) return null;
    classVaToName.set(clsVa, className);
    return className;
  };

  const ingestIvarList = (ivarsVa, className) => {
    if (ivarsVa == null || ivarsVa <= 0n || !className) return;
    const ivarOff = reader.vaToOffset(ivarsVa);
    if (ivarOff < 0 || ivarOff + 8 > bytesLen) return;
    const entsize = reader.readU32Off(ivarOff);
    const count = reader.readU32Off(ivarOff + 4);
    if (entsize == null || count == null || entsize < 32 || count === 0) return;
    const safeCount = count < MAX_METHODS_PER_LIST ? count : MAX_METHODS_PER_LIST;
    let entryOff = ivarOff + 8;
    for (let i = 0; i < safeCount; i++) {
      if (entryOff + 32 > bytesLen || !consumeListEntry()) break;
      const rawOffsetPtr = reader.readU64Off(entryOff);
      const rawNamePtr = reader.readU64Off(entryOff + 8);
      if (rawOffsetPtr != null && rawNamePtr != null) {
        const offsetVa = decodeObjcPointerFast(rawOffsetPtr, imageBase, pointerFormat, stripPac, reader);
        const nameVa = decodeObjcPointerFast(rawNamePtr, imageBase, pointerFormat, stripPac, reader);
        if (offsetVa != null && nameVa != null && reader.vaToOffset(offsetVa) >= 0) {
          const ivarName = reader.readCStringAtVa(nameVa, 256);
          if (ivarName && IVAR_NAME_RE.test(ivarName) && !ivarSymbols.has(offsetVa)) {
            if (totalIvars >= maxTotalIvars) {
              truncated = true;
              break;
            }
            totalIvars++;
            ivarSymbols.set(offsetVa, `_OBJC_IVAR_$_${className}.${ivarName}`);
          }
        }
      }
      entryOff += entsize;
    }
  };

  // 1. Parse __objc_classlist
  let classListCount = 0;
  for (let si = 0; si < classListSecs.length; si++) {
    const classListSec = classListSecs[si];
    const secCount = Math.floor(classListSec.fsize / 8);
    classListCount += secCount;
    const baseFoff = classListSec.foff;
    for (let i = 0; i < secCount; i++) {
      if (!consumeListEntry()) break;
      const rawPtr = reader.readU64Off(baseFoff + i * 8);
      if (rawPtr == null) continue;
      const clsVa = decodeObjcPointerFast(rawPtr, imageBase, pointerFormat, stripPac, reader);
      if (clsVa == null) continue;
      const clsOff = reader.vaToOffset(clsVa);
      if (clsOff < 0 || clsOff + 40 > bytesLen) continue;

      const rawMeta = reader.readU64Off(clsOff);
      const rawSuper = reader.readU64Off(clsOff + 8);
      const rawRo = reader.readU64Off(clsOff + 32);
      if (rawRo == null) continue;
      const roVa = decodeObjcPointerFast(rawRo & ~7n, imageBase, pointerFormat, stripPac, reader);
      if (roVa == null) continue;
      const roOff = reader.vaToOffset(roVa);
      if (roOff < 0 || roOff + 40 > bytesLen) continue;

      const nameVa = decodeObjcPointerFast(reader.readU64Off(roOff + 24), imageBase, pointerFormat, stripPac, reader);
      const className = nameVa ? reader.readCStringAtVa(nameVa, 256) : null;
      if (!isValidClassName(className)) continue;
      classVaToName.set(clsVa, className);
      if (!classSymbols.has(clsVa)) classSymbols.set(clsVa, `_OBJC_CLASS_$_${className}`);

      const superVa = decodeObjcPointerFast(rawSuper, imageBase, pointerFormat, stripPac, reader);
      const superClass = superVa ? readClassNameFromClassVa(superVa) : null;
      const rec = getOrCreateClass(className, superClass);
      if (!rec) break;

      const mlistVa = decodeObjcPointerFast(reader.readU64Off(roOff + 32), imageBase, pointerFormat, stripPac, reader);
      if (mlistVa) {
        ingestMethodList(mlistVa, rec, false);
      }

      if (roOff + 56 <= bytesLen) {
        const ivarsVa = decodeObjcPointerFast(reader.readU64Off(roOff + 48), imageBase, pointerFormat, stripPac, reader);
        if (ivarsVa) ingestIvarList(ivarsVa, className);
      }

      // MetaClass -> class methods (+[Class selector])
      const metaVa = decodeObjcPointerFast(rawMeta, imageBase, pointerFormat, stripPac, reader);
      if (metaVa != null) {
        const metaOff = reader.vaToOffset(metaVa);
        if (metaOff >= 0 && metaOff + 40 <= bytesLen) {
          const rawMetaRo = reader.readU64Off(metaOff + 32);
          if (rawMetaRo != null) {
            const metaRoVa = decodeObjcPointerFast(rawMetaRo & ~7n, imageBase, pointerFormat, stripPac, reader);
            const metaRoOff = metaRoVa != null ? reader.vaToOffset(metaRoVa) : -1;
            if (metaRoOff >= 0 && metaRoOff + 40 <= bytesLen) {
              const metaMlistVa = decodeObjcPointerFast(reader.readU64Off(metaRoOff + 32), imageBase, pointerFormat, stripPac, reader);
              if (metaMlistVa) {
                ingestMethodList(metaMlistVa, rec, true);
              }
            }
          }
        }
      }
    }
  }

  // 2. Parse __objc_catlist (categories on local classes)
  let catListCount = 0;
  for (let si = 0; si < catListSecs.length; si++) {
    const catListSec = catListSecs[si];
    const secCount = Math.floor(catListSec.fsize / 8);
    catListCount += secCount;
    const baseFoff = catListSec.foff;
    for (let i = 0; i < secCount; i++) {
      if (!consumeListEntry()) break;
      const rawPtr = reader.readU64Off(baseFoff + i * 8);
      if (rawPtr == null) continue;
      const catVa = decodeObjcPointerFast(rawPtr, imageBase, pointerFormat, stripPac, reader);
      if (catVa == null) continue;
      const catOff = reader.vaToOffset(catVa);
      if (catOff < 0 || catOff + 32 > bytesLen) continue;

      const catNameVa = decodeObjcPointerFast(reader.readU64Off(catOff), imageBase, pointerFormat, stripPac, reader);
      const rawCatName = catNameVa ? reader.readCStringAtVa(catNameVa, 256) : null;
      const categoryName = isValidClassName(rawCatName) ? rawCatName : null;

      const clsVa = decodeObjcPointerFast(reader.readU64Off(catOff + 8), imageBase, pointerFormat, stripPac, reader);
      if (clsVa == null) continue;
      const className = readClassNameFromClassVa(clsVa);
      if (!className) continue;
      if (!classSymbols.has(clsVa)) classSymbols.set(clsVa, `_OBJC_CLASS_$_${className}`);

      const rec = getOrCreateClass(className, null);
      if (!rec) break;

      const instMlistVa = decodeObjcPointerFast(reader.readU64Off(catOff + 16), imageBase, pointerFormat, stripPac, reader);
      if (instMlistVa) ingestMethodList(instMlistVa, rec, false, categoryName);

      const clsMlistVa = decodeObjcPointerFast(reader.readU64Off(catOff + 24), imageBase, pointerFormat, stripPac, reader);
      if (clsMlistVa) ingestMethodList(clsMlistVa, rec, true, categoryName);
    }
  }

  // 3. Parse local __objc_classrefs for _OBJC_CLASS_$_<ClassName>
  for (let si = 0; si < classRefsSecs.length; si++) {
    const classRefsSec = classRefsSecs[si];
    const refCount = Math.floor(classRefsSec.fsize / 8);
    const baseFoff = classRefsSec.foff;
    for (let i = 0; i < refCount; i++) {
      if (!consumeListEntry()) break;
      const rawPtr = reader.readU64Off(baseFoff + i * 8);
      if (rawPtr == null) continue;
      const clsVa = decodeObjcPointerFast(rawPtr, imageBase, pointerFormat, stripPac, reader);
      if (clsVa == null || classSymbols.has(clsVa)) continue;
      const className = readClassNameFromClassVa(clsVa);
      if (className) classSymbols.set(clsVa, `_OBJC_CLASS_$_${className}`);
    }
  }

  const classes = new Array(classMap.size);
  let idx = 0;
  for (const rec of classMap.values()) {
    classes[idx++] = {
      className: rec.className,
      superClass: rec.superClass,
      methods: rec.methods,
      classMethods: rec.classMethods,
    };
  }

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    classes,
    methodsByIMP,
    classSymbols,
    ivarSymbols,
    completeness: truncated ? 'partial' : 'complete',
    truncated,
    stats: {
      classListCount,
      catListCount,
      classesRecovered: classes.length,
      methodsRecovered: methodsByIMP.size,
      elapsedMs: Number((t1 - t0).toFixed(2)),
    },
  };
}

import { RangeReader } from '../../bytesource/range-reader.js';
import { recordFallback } from '../../core/wasm-telemetry.js';

const OBJC_DEFAULT_MAX_PACKED_BYTES = 64 * 1024 * 1024;

function objcSectionPriority(name, segname, sec) {
  if (sec && sec.zerofill) return -1;
  const n = String(name || '');
  if (n.startsWith('__objc_')) return 0;
  if (n === '__text' || (sec && sec.exec && n === '__text')) return -1;
  if (n === '__stubs' || n === '__stub_helper' || n === '__unwind_info' || n === '__eh_frame' || n === '__gcc_except_tab') return -1;
  if (sec && sec.exec) return -1;
  if (n === '__cstring' || n === '__objc_methname' || n === '__objc_classname' || n === '__objc_methtype') return 1;
  if (n === '__const' || n === '__data_const' || n === '__auth_const' || n === '__cfstring') return 2;
  if (n === '__data' || n === '__got' || n === '__auth_got' || n === '__la_symbol_ptr' || n === '__nl_symbol_ptr') return 3;
  // Include all remaining non-executable data/metadata sections (e.g., __swift5_*, __constg_swiftt)
  return 4;
}

/**
 * WO-5 L3: Resolve stripped ObjC methods via RangeReader without whole-file arrayBuffer().
 * Reads only ObjC/const/cstring/data sections and packs them into a compact buffer so
 * binaries of any size (including 170+ MiB) work with byte-identical results to whole-file mode.
 */
export async function resolveStrippedObjcMethodsFromReader(opts = {}) {
  const {
    reader: rawReader,
    file,
    sections,
    imageBase,
    textLo,
    textHi,
    pointerFormat,
    stripPac = true,
    maxClasses,
    maxTotalMethods,
    maxTotalIvars,
    maxTotalListEntries,
    signal,
    budget,
    maxPackedBytes = OBJC_DEFAULT_MAX_PACKED_BYTES,
  } = opts;

  const ownsReader = !(rawReader instanceof RangeReader);
  const reader = rawReader instanceof RangeReader
    ? rawReader
    : RangeReader.fromAny(rawReader || file);

  const reasons = [];
  let sizeTruncated = false;
  try {
    const fileSize = reader.size;
    if (!Array.isArray(sections) || sections.length === 0 || fileSize <= 0) {
      return {
        classes: [],
        methodsByIMP: new Map(),
        classSymbols: new Map(),
        ivarSymbols: new Map(),
        completeness: 'complete',
        truncated: false,
        reasons,
        stats: { classListCount: 0, catListCount: 0, classesRecovered: 0, methodsRecovered: 0, elapsedMs: 0, packedBytes: 0 },
      };
    }

    const candidates = [];
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (!s || typeof s !== 'object') continue;
      const name = String(s.name || s.sectname || '');
      const segname = String(s.segment || s.segname || '');
      const prio = objcSectionPriority(name, segname, s);
      if (prio < 0) continue;
      const foffRaw = s.fileOffset ?? s.offset ?? s.fileOff ?? s.foff;
      const foff = typeof foffRaw === 'bigint' ? Number(foffRaw) : Number(foffRaw);
      const fsizeRaw = s.fileSize ?? s.size ?? s.byteLength ?? 0;
      const fsize = typeof fsizeRaw === 'bigint' ? Number(fsizeRaw) : Number(fsizeRaw);
      if (!Number.isSafeInteger(foff) || foff < 0 || !Number.isSafeInteger(fsize) || fsize <= 0) continue;
      if (foff >= fileSize) continue;
      const clamped = Math.min(fsize, fileSize - foff);
      if (clamped <= 0) continue;
      candidates.push({ sec: s, prio, foff, clamped });
    }

    // Select sections in priority order within maxPackedBytes, then lay out in file-offset order
    // preserving relative spacing for adjacent sections (when total span <= maxPackedBytes)
    // so reads match whole-file layout byte-for-byte without reading __text.
    candidates.sort((a, b) => a.prio - b.prio || a.foff - b.foff);
    const selected = [];
    let selectedSum = 0;
    for (const c of candidates) {
      if (selectedSum + c.clamped > maxPackedBytes) {
        sizeTruncated = true;
        continue;
      }
      selected.push(c);
      selectedSum += c.clamped;
    }
    selected.sort((a, b) => a.foff - b.foff);

    const minFoff = selected.length ? selected[0].foff : 0;
    let maxEnd = 0;
    for (let i = 0; i < selected.length; i++) {
      const end = selected[i].foff + selected[i].clamped;
      if (end > maxEnd) maxEnd = end;
    }
    const span = maxEnd - minFoff;
    const useContiguousSpan = selected.length > 0 && span <= maxPackedBytes && (minFoff & 7) === 0;

    const chosen = [];
    let totalPacked = 0;
    if (useContiguousSpan) {
      totalPacked = span;
      // Include every non-zerofill section whose file extent lies inside [minFoff, maxEnd)
      // so vaToOffset matches whole-file resolution 100% identically without reading __text.
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        if (!s || typeof s !== 'object' || s.zerofill) continue;
        const foffRaw = s.fileOffset ?? s.offset ?? s.fileOff ?? s.foff;
        const foff = typeof foffRaw === 'bigint' ? Number(foffRaw) : Number(foffRaw);
        const fsizeRaw = s.fileSize ?? s.size ?? s.byteLength ?? 0;
        const fsize = typeof fsizeRaw === 'bigint' ? Number(fsizeRaw) : Number(fsizeRaw);
        if (!Number.isSafeInteger(foff) || foff < minFoff || !Number.isSafeInteger(fsize) || fsize <= 0) continue;
        const clamped = Math.min(fsize, fileSize - foff);
        if (clamped > 0 && foff + clamped <= maxEnd) {
          chosen.push({ sec: s, foff, clamped, packedOff: foff - minFoff });
        }
      }
    } else {
      for (const c of selected) {
        const alignedOff = Math.ceil(totalPacked / 8) * 8;
        if (alignedOff + c.clamped > maxPackedBytes) {
          sizeTruncated = true;
          continue;
        }
        chosen.push({ ...c, packedOff: alignedOff });
        totalPacked = alignedOff + c.clamped;
      }
    }

    if (sizeTruncated) {
      recordFallback('objc_method_recovery:size-limit');
      reasons.push('objc_method_recovery:size-limit');
    }

    const packed = new Uint8Array(totalPacked);
    if (useContiguousSpan) {
      // Stream contiguous metadata span in <= 2 MiB chunks via RangeReader
      const CHUNK = 2 * 1024 * 1024;
      for (let off = 0; off < span; off += CHUNK) {
        const take = Math.min(CHUNK, span - off);
        const slice = await reader.read(minFoff + off, take, { signal, budget });
        packed.set(slice, off);
      }
    } else {
      // Keep the transient read allocation bounded even for a very large section.
      const CHUNK = 2 * 1024 * 1024;
      for (const item of chosen) {
        for (let off = 0; off < item.clamped; off += CHUNK) {
          const take = Math.min(CHUNK, item.clamped - off);
          const slice = await reader.read(item.foff + off, take, { signal, budget });
          packed.set(slice, item.packedOff + off);
        }
      }
    }

    const packedSections = chosen.map((item) => ({
      ...item.sec,
      offset: item.packedOff,
      fileOffset: item.packedOff,
      fileSize: item.clamped,
    }));

    const result = resolveStrippedObjcMethods({
      bytes: packed,
      sections: packedSections,
      vaSections: sections,
      totalFileSize: fileSize,
      imageBase,
      textLo,
      textHi,
      pointerFormat,
      stripPac,
      maxClasses,
      maxTotalMethods,
      maxTotalIvars,
      maxTotalListEntries,
    });
    if (sizeTruncated) {
      result.truncated = true;
      result.completeness = 'partial';
    }
    result.reasons = reasons;
    if (result.stats) {
      result.stats.packedBytes = totalPacked;
      result.stats.readerBytesRead = reader.stats().bytesRead;
    }
    return result;
  } finally {
    if (ownsReader) reader.clear();
  }
}
