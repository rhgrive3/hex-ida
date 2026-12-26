/**
 * High-speed batch Itanium ABI C++ RTTI and vtable slot resolver for stripped
 * binaries (Mach-O chained fixups / arm64e / PAC / absolute / relative32).
 *
 * Reuses only the public `demangleCxx` export from `../../rtti.js` with an
 * unbounded per-run local Map cache to avoid thrashing the 4096-entry global
 * cache on 10,000+ class binaries.
 */

import { orderSections, planSlots, typeReader, packedSlotWriter, slotReader, indexSlots, projectSlots, reindexSlots, compactOwners, generalOwners } from './auto-rtti-wasm.js';
import { demangleCxx } from '../../rtti.js';

const DEFAULT_MAX_CLASSES = 50000;
const DEFAULT_MAX_SLOTS_PER_VTABLE = 512;
const MAX_ZTS_LENGTH = 256;
const MAX_INHERITANCE_DEPTH = 64;
const MAX_NAMESPACE_DEPTH = 32;
const MAX_VMI_BASES = 32;
const PAC_MASK_48 = 0x0000ffffffffffffn;
const TARGET_MASK_36 = 0xfffffffffn;
const TARGET_MASK_43 = 0x7ffffffffffn;
const U32_MASK = 0xffffffffn;
const OFFSET_LIMIT = 0x100000n;
const OFFSET_LIMIT_NUM = 0x100000;
const MAX_SAFE_BASE = 0x1fff0000000000n;
const MAX_SAFE_BASE_NUM = Number(MAX_SAFE_BASE);
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const EMPTY_ANC_ARR = Object.freeze([]);
const EMPTY_SHARED_OWNERS = Object.freeze([]);

const HEX_VA_RE = /^0[xX][0-9a-fA-F]+$/;
const HAS_NODE_BUFFER = typeof Buffer !== 'undefined' && typeof Buffer.from === 'function';
const asciiDecoder = new TextDecoder('ascii');
const DEC_VA_RE = /^[0-9]+$/;

function decodeAsciiFast(bytes, buf, start, len) {
  if (buf !== null) {
    return buf.toString('latin1', start, start + len);
  }
  if (len <= 256) {
    let out = '';
    let i = start;
    const end = start + len;
    const end8 = end - 7;
    while (i < end8) {
      out += String.fromCharCode(
        bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3],
        bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7],
      );
      i += 8;
    }
    while (i < end) {
      out += String.fromCharCode(bytes[i++]);
    }
    return out;
  }
  return asciiDecoder.decode(bytes.subarray(start, start + len));
}

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (!HEX_VA_RE.test(s) && !DEC_VA_RE.test(s)) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function toSafeNonNegInt(value) {
  if (typeof value === 'bigint') {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) {
    return Math.floor(value);
  }
  return null;
}

function normalizePositiveInt(value, fallback, min = 1) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= min) {
    return Math.floor(value);
  }
  return fallback;
}

function compareLex(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function skipOperatorAngles(str, idx) {
  if (str.charCodeAt(idx) !== 111) return 0;
  if (str.slice(idx, idx + 8) !== 'operator') return 0;
  if (idx > 0 && /[\w$]/.test(str[idx - 1])) return 0;
  let j = idx + 8;
  while (j < str.length && str.charCodeAt(j) === 32) j++;
  const rest = str.slice(j);
  const m = /^(?:->\*|->|<=>|<<=|>>=|<<|>>|<=|>=|<|>)/.exec(rest);
  return m ? (j + m[0].length - idx) : 0;
}

/**
 * Split a C++ qualified class name by top-level `::`, tracking `<>` template
 * bracket depth and capping depth at `maxDepth`.
 */
export function splitCppClassPath(name, maxDepth = MAX_NAMESPACE_DEPTH) {
  if (typeof name !== 'string') return [];
  const trimmed = name.trim();
  const tLen = trimmed.length;
  if (tLen === 0) return [];

  const limit = normalizePositiveInt(maxDepth, MAX_NAMESPACE_DEPTH, 1);
  const hasOperator = trimmed.indexOf('operator') >= 0;
  if (trimmed.indexOf('<') < 0 && !hasOperator) {
    const firstSep = trimmed.indexOf('::');
    if (firstSep < 0) return [trimmed];
    const parts = [];
    let pos = 0;
    let sep = firstSep;
    while (sep >= 0) {
      if (sep > pos) parts.push(trimmed.slice(pos, sep));
      pos = sep + 2;
      sep = trimmed.indexOf('::', pos);
    }
    if (pos < tLen) parts.push(trimmed.slice(pos));
    if (parts.length > limit) {
      const head = parts.slice(0, limit - 1);
      head.push(parts.slice(limit - 1).join('::'));
      return head;
    }
    return parts;
  }

  const segments = [];
  let depth = 0;
  let start = 0;
  let i = 0;

  while (i < tLen) {
    if (hasOperator) {
      const opSkip = skipOperatorAngles(trimmed, i);
      if (opSkip > 0) {
        i += opSkip;
        continue;
      }
    }
    const ch = trimmed.charCodeAt(i);
    if (ch === 60 /* < */) {
      depth++;
      i++;
      continue;
    }
    if (ch === 62 /* > */) {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && ch === 58 /* : */ && i + 1 < tLen && trimmed.charCodeAt(i + 1) === 58) {
      const seg = trimmed.slice(start, i).trim();
      if (seg) segments.push(seg);
      i += 2;
      start = i;
      continue;
    }
    i++;
  }

  const tail = trimmed.slice(start).trim();
  if (tail) segments.push(tail);

  if (segments.length > limit) {
    const head = segments.slice(0, limit - 1);
    head.push(segments.slice(limit - 1).join('::'));
    return head;
  }
  return segments;
}

function makeDemangledRecord(className, directParts, hasSpecial, shared) {
  if (directParts !== null && !hasSpecial && directParts.length > 0 && directParts.length <= MAX_NAMESPACE_DEPTH) {
    const firstCode = className.charCodeAt(0);
    const lastCode = className.charCodeAt(className.length - 1);
    if (firstCode > 32 && lastCode > 32) {
      const shortClassName = directParts.pop();
      return {
        className,
        shortClassName,
        namespacePath: directParts.length > 0 ? directParts : [],
        shared,
      };
    }
  }
  const segs = splitCppClassPath(className, MAX_NAMESPACE_DEPTH);
  const shortClassName = segs.length > 0 ? segs.pop() : className;
  return {
    className,
    shortClassName,
    namespacePath: segs.length > 0 ? segs : [],
    shared,
  };
}

function fastDemangleSimpleZts(clean) {
  const len = clean.length;
  if (len < 2) return null;
  const c0 = clean.charCodeAt(0);
  if (c0 === 78 /* N */) {
    if (clean.charCodeAt(len - 1) !== 69 /* E */) return null;
    const end = len - 1;
    // Zero-allocation validation pass so non-simple N...E names (e.g. templates/lambdas)
    // bail out in nanoseconds without allocating parts[] or slicing substrings.
    let vi = 1;
    let count = 0;
    while (vi < end) {
      const ch = clean.charCodeAt(vi);
      if (ch < 49 || ch > 57) return null;
      let n = 0;
      while (vi < end) {
        const d = clean.charCodeAt(vi);
        if (d < 48 || d > 57) break;
        n = n * 10 + (d - 48);
        if (n > end - vi) return null;
        vi++;
      }
      if (n <= 0 || vi + n > end) return null;
      vi += n;
      count++;
    }
    if (count === 0) return null;
    const parts = new Array(count);
    let i = 1;
    let pi = 0;
    let hasSpecial = false;
    while (i < end) {
      let n = 0;
      while (i < end) {
        const d = clean.charCodeAt(i);
        if (d < 48 || d > 57) break;
        n = n * 10 + (d - 48);
        i++;
      }
      const w = clean.slice(i, i + n);
      if (!hasSpecial && (w.indexOf('<') >= 0 || w.indexOf('::') >= 0 || w.indexOf('operator') >= 0)) {
        hasSpecial = true;
      }
      parts[pi++] = w;
      i += n;
    }
    return makeDemangledRecord(parts.join('::'), parts, hasSpecial, false);
  }
  if (c0 >= 49 && c0 <= 57) {
    let i = 0;
    let n = 0;
    while (i < len) {
      const d = clean.charCodeAt(i);
      if (d < 48 || d > 57) break;
      n = n * 10 + (d - 48);
      if (n > len) return null;
      i++;
    }
    if (n > 0 && i + n === len) {
      const word = clean.slice(i, i + n);
      if (word.indexOf('<') < 0 && word.indexOf('::') < 0 && word.indexOf('operator') < 0
        && word.charCodeAt(0) > 32 && word.charCodeAt(word.length - 1) > 32) {
        return { className: word, shortClassName: word, namespacePath: [], shared: false };
      }
      return makeDemangledRecord(word, null, true, false);
    }
  }
  return null;
}

function fallbackExtractItaniumZts(clean) {
  const len = clean.length;
  if (len === 0) return null;
  const c0 = clean.charCodeAt(0);
  const isSt = c0 === 83 /* S */ && len > 2 && clean.charCodeAt(1) === 116 /* t */;
  const startsItanium = c0 === 78 /* N */
    || c0 === 90 /* Z */
    || (c0 >= 49 && c0 <= 57) /* 1-9 */
    || isSt;
  if (!startsItanium) return null;

  const parts = [];
  let i = 0;
  if (c0 === 78 || c0 === 90) i = 1;
  else if (isSt) {
    parts.push('std');
    i = 2;
  }

  let steps = 0;
  let hasSpecial = false;
  while (i < len && steps++ < 128 && parts.length < 12) {
    const ch = clean.charCodeAt(i);
    if (ch >= 49 && ch <= 57) {
      let n = 0;
      const numStart = i;
      while (i < len) {
        const d = clean.charCodeAt(i);
        if (d < 48 || d > 57) break;
        n = n * 10 + (d - 48);
        if (n > len) break;
        i++;
      }
      if (n > 0 && i + n <= len) {
        const word = clean.slice(i, i + n);
        i += n;
        if (word.length > 0 && !(word.length >= 2 && word.charCodeAt(0) === 95 && word.charCodeAt(1) === 95)) {
          if (!hasSpecial && (word.indexOf('<') >= 0 || word.indexOf('::') >= 0 || word.indexOf('operator') >= 0)) {
            hasSpecial = true;
          }
          parts.push(word);
        }
        continue;
      }
      i = numStart + 1;
      continue;
    }
    if (ch === 85 /* U */ && i + 1 < len && clean.charCodeAt(i + 1) === 108 /* l */) {
      parts.push('lambda');
      i += 2;
      continue;
    }
    i++;
  }

  if (parts.length === 0) return null;
  return makeDemangledRecord(parts.join('::'), parts, hasSpecial, false);
}

function buildSectionReader({ image = null, sections = null, dataBytes = null, dataVa = null, autoWasm = false }) {
  const entries = [];
  const sectionVaByName = new Map();
  const dvCache = new WeakMap();
  const u32Cache = IS_LITTLE_ENDIAN ? new WeakMap() : null;
  const bufCache = HAS_NODE_BUFFER ? new WeakMap() : null;

  const getDataView = (u8) => {
    let dv = dvCache.get(u8);
    if (!dv) {
      dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      dvCache.set(u8, dv);
    }
    return dv;
  };

  const getUint32View = (u8) => {
    if (!u32Cache || (u8.byteOffset & 3) !== 0) return null;
    let u32 = u32Cache.get(u8);
    if (u32 === undefined) {
      u32 = new Uint32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2);
      u32Cache.set(u8, u32);
    }
    return u32;
  };

  const getBuffer = (u8) => {
    if (!bufCache) return null;
    let buf = bufCache.get(u8);
    if (!buf) {
      buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
      bufCache.set(u8, buf);
    }
    return buf;
  };

  const addEntry = (name, seg, va, bytes, fileOffset, fileSize) => {
    if (va == null || !(bytes instanceof Uint8Array)) return;
    if (fileOffset == null || fileOffset < 0 || fileOffset >= bytes.length) return;
    const avail = bytes.length - fileOffset;
    const effectiveSize = fileSize != null ? Math.min(fileSize, avail) : avail;
    if (effectiveSize <= 0) return;

    const vaEnd = va + BigInt(effectiveSize);
    const dv = getDataView(bytes);
    const u32 = getUint32View(bytes);
    const buf = getBuffer(bytes);
    entries.push({
      name: name || '',
      seg: seg || '',
      va,
      vaEnd,
      vaNum: va <= MAX_SAFE_BASE ? Number(va) : -1,
      vaEndNum: vaEnd <= MAX_SAFE_BASE ? Number(vaEnd) : -1,
      bytes,
      buf,
      dv,
      u32,
      fileOffset,
      fileSize: effectiveSize,
    });

    if (name && !sectionVaByName.has(name)) sectionVaByName.set(name, va);
    if (seg && name) {
      const qualified = `${seg}.${name}`;
      if (!sectionVaByName.has(qualified)) sectionVaByName.set(qualified, va);
      const commaQualified = `${seg},${name}`;
      if (!sectionVaByName.has(commaQualified)) sectionVaByName.set(commaQualified, va);
    }
  };

  if (image && typeof image === 'object' && image.bytes instanceof Uint8Array && Array.isArray(image.sections)) {
    const imgBytes = image.bytes;
    for (let i = 0; i < image.sections.length; i++) {
      const s = image.sections[i];
      if (!s || typeof s !== 'object') continue;
      const va = toBigIntOrNull(s.address ?? s.vaddr ?? s.addr ?? s.vmAddr ?? s.va);
      const foff = toSafeNonNegInt(s.fileOffset ?? s.offset ?? s.fileOff ?? s.foff);
      const rawSize = toSafeNonNegInt(s.size ?? s.byteLength);
      const fsize = s.fileSize != null ? toSafeNonNegInt(s.fileSize) : rawSize;
      const seg = typeof (s.segment ?? s.segname) === 'string' ? (s.segment ?? s.segname) : '';
      const name = typeof s.name === 'string' ? s.name : '';
      addEntry(name, seg, va, imgBytes, foff, fsize);
    }
  }

  if (Array.isArray(sections)) {
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (!s || typeof s !== 'object' || !(s.bytes instanceof Uint8Array)) continue;
      const va = toBigIntOrNull(s.address ?? s.vaddr ?? s.addr ?? s.vmAddr ?? s.va);
      const fsize = s.fileSize != null
        ? toSafeNonNegInt(s.fileSize)
        : toSafeNonNegInt(s.size ?? s.byteLength ?? s.bytes.length);
      const seg = typeof (s.segment ?? s.segname) === 'string' ? (s.segment ?? s.segname) : '';
      const name = typeof s.name === 'string' ? s.name : '';
      addEntry(name, seg, va, s.bytes, 0, fsize);
    }
  }

  if (entries.length === 0 && dataBytes instanceof Uint8Array && dataBytes.length > 0) {
    const va = toBigIntOrNull(dataVa);
    if (va != null) {
      addEntry('data', '', va, dataBytes, 0, dataBytes.length);
    }
  }

  if (autoWasm) orderSections(entries);
  else entries.sort((a, b) => (a.va < b.va ? -1 : (a.va > b.va ? 1 : 0)));

  const findSection = (va) => {
    if (va == null || va < 0n || entries.length === 0) return null;
    let lo = 0;
    let hi = entries.length - 1;
    let cand = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (entries[mid].va <= va) {
        cand = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (cand < 0) return null;
    const sec = entries[cand];
    return va < sec.vaEnd ? sec : null;
  };

  const readCStringAscii = (va, maxLen = MAX_ZTS_LENGTH) => {
    const sec = findSection(va);
    if (!sec) return null;
    const delta = Number(va - sec.va);
    if (delta < 0 || delta >= sec.fileSize) return null;
    const start = sec.fileOffset + delta;
    const maxAvail = Math.min(maxLen + 1, sec.fileSize - delta);
    const bytes = sec.bytes;
    let p = start;
    const end = start + maxAvail;
    let foundNul = false;
    while (p < end) {
      const b = bytes[p];
      if (b === 0) {
        foundNul = true;
        break;
      }
      if (b < 0x20 || b > 0x7e) return null;
      p++;
    }
    const len = p - start;
    if (!foundNul || len === 0 || len > maxLen) return null;
    return decodeAsciiFast(bytes, sec.buf, start, len);
  };

  // 2-entry MRU cache (data section + rodata/cstring section) eliminates ~99% of binary searches.
  let lastSec0 = null;
  let lastSec1 = null;
  const findSectionNum = (vaNum) => {
    if (vaNum < 0) return null;
    if (lastSec0 !== null && vaNum >= lastSec0.vaNum && vaNum < lastSec0.vaEndNum) return lastSec0;
    if (lastSec1 !== null && vaNum >= lastSec1.vaNum && vaNum < lastSec1.vaEndNum) {
      const tmp = lastSec0;
      lastSec0 = lastSec1;
      lastSec1 = tmp;
      return lastSec0;
    }
    const n = entries.length;
    if (n === 0) return null;
    let lo = 0;
    let hi = n - 1;
    let cand = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const eVa = entries[mid].vaNum;
      if (eVa >= 0 && eVa <= vaNum) {
        cand = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (cand < 0) return null;
    const sec = entries[cand];
    if (vaNum < sec.vaEndNum) {
      lastSec1 = lastSec0;
      lastSec0 = sec;
      return sec;
    }
    return null;
  };

  const hasVa = (va) => findSection(va) !== null;

  return {
    entries,
    sectionVaByName,
    findSection,
    findSectionNum,
    hasVa,
    readCStringAscii,
  };
}

/**
 * Decode a raw pointer word (vtable slot or typeinfo field) per Contract 1.
 * Self-contained implementation (does not import private helpers from js/rtti.js).
 */
export function decodeStrippedPointer(raw, slotVa, opts = {}) {
  if (raw == null) return { va: null, isBind: false, ordinal: null };
  if (raw === 0n) return { va: 0n, isBind: false, ordinal: null };

  const ptrSize = opts.ptrSize === 4 ? 4 : 8;
  const encoding = opts.encoding || 'absolute';
  const pointerFormat = opts.pointerFormat ?? null;
  const imageBase = opts.imageBase ?? 0n;
  const stripPac = opts.stripPac !== false;
  const isKnownVa = typeof opts.isKnownVa === 'function' ? opts.isKnownVa : null;

  if (encoding === 'relative32') {
    const disp = BigInt.asIntN(32, raw & U32_MASK);
    if (disp === 0n || slotVa == null) return { va: null, isBind: false, ordinal: null };
    const va = slotVa + disp;
    return va >= 0n
      ? { va, isBind: false, ordinal: null }
      : { va: null, isBind: false, ordinal: null };
  }

  if (ptrSize === 4) {
    return { va: raw & U32_MASK, isBind: false, ordinal: null };
  }

  // arm64e chained pointer formats: 1, 7, 9, 10, 12
  if (
    pointerFormat === 1
    || pointerFormat === 7
    || pointerFormat === 9
    || pointerFormat === 10
    || pointerFormat === 12
  ) {
    const auth = ((raw >> 63n) & 1n) !== 0n;
    const bind = ((raw >> 62n) & 1n) !== 0n;
    if (bind) {
      const ordinalMask = pointerFormat === 12 ? 0xffffffn : 0xffffn;
      return {
        va: null,
        isBind: true,
        ordinal: Number(raw & ordinalMask),
        authenticated: auth,
      };
    }
    if (auth) {
      return {
        va: imageBase + (raw & U32_MASK),
        isBind: false,
        ordinal: null,
        authenticated: true,
      };
    }
    const target = raw & TARGET_MASK_43;
    const high8 = (raw >> 43n) & 0xffn;
    const isVmOffset = pointerFormat === 7 || pointerFormat === 9 || pointerFormat === 12;
    const baseAddr = isVmOffset ? (imageBase + target) : target;
    const va = high8 !== 0n && !stripPac
      ? BigInt.asUintN(64, baseAddr | (high8 << 56n))
      : BigInt.asUintN(64, baseAddr);
    return {
      va,
      isBind: false,
      ordinal: null,
      authenticated: false,
    };
  }

  // DYLD_CHAINED_PTR_64_OFFSET (format 6) or chained_offset vtable encoding
  if (encoding === 'chained_offset' || pointerFormat === 6) {
    const bind = ((raw >> 63n) & 1n) !== 0n;
    if (bind) {
      return {
        va: null,
        isBind: true,
        ordinal: Number(raw & 0xffffffn),
      };
    }
    const target = raw & TARGET_MASK_36;
    if (target === 0n) return { va: null, isBind: false, ordinal: null };
    const high8 = (raw >> 36n) & 0xffn;
    const va = high8 !== 0n && !stripPac
      ? BigInt.asUintN(64, (imageBase + target) | (high8 << 56n))
      : BigInt.asUintN(64, imageBase + target);
    return { va, isBind: false, ordinal: null };
  }

  // DYLD_CHAINED_PTR_64 (format 2)
  if (pointerFormat === 2) {
    const bind = ((raw >> 63n) & 1n) !== 0n;
    if (bind) {
      return {
        va: null,
        isBind: true,
        ordinal: Number(raw & 0xffffffn),
      };
    }
    const target = raw & TARGET_MASK_36;
    if (target === 0n) return { va: null, isBind: false, ordinal: null };
    const high8 = (raw >> 36n) & 0xffn;
    const va = high8 !== 0n && !stripPac
      ? BigInt.asUintN(64, target | (high8 << 56n))
      : target;
    return { va, isBind: false, ordinal: null };
  }

  // Absolute encoding (with optional PAC strip + Mach-O chained offset fallback)
  const cand = stripPac ? (raw & PAC_MASK_48) : raw;
  if (!isKnownVa || isKnownVa(cand)) {
    return { va: cand, isBind: false, ordinal: null };
  }

  if (imageBase > 0n) {
    if ((raw >> 63n) !== 0n) {
      return {
        va: null,
        isBind: true,
        ordinal: Number(raw & 0xffffffn),
      };
    }
    const target = raw & TARGET_MASK_36;
    if (target !== 0n) {
      const chainedVa = imageBase + target;
      if (isKnownVa(chainedVa)) {
        return { va: chainedVa, isBind: false, ordinal: null };
      }
    }
  }

  return { va: null, isBind: false, ordinal: null };
}

function demangleZtsRecord(rawZts, localCache) {
  if (typeof rawZts !== 'string' || !rawZts) return null;

  const clean = rawZts.charCodeAt(0) === 42 /* * */ ? rawZts.slice(1) : rawZts;
  if (!clean) return null;

  // Fast path: simple non-template N...E or <len><name> (zero Map hashing/insertion).
  let result = fastDemangleSimpleZts(clean);
  if (result !== null) return result;

  const likelyUnsupported = clean.indexOf('IF') >= 0
    || clean.indexOf('IZN') >= 0
    || clean.indexOf('$_') >= 0
    || clean.indexOf('Ul') >= 0;

  const cached = localCache.get(rawZts);
  if (cached !== undefined) return cached;

  if (!likelyUnsupported) {
    const demangled = (clean.startsWith('_Z') || clean.startsWith('__Z'))
      ? demangleCxx(clean)
      : demangleCxx(`_Z${clean}`);
    if (typeof demangled === 'string' && demangled.length > 0) {
      result = makeDemangledRecord(demangled, null, true, true);
      localCache.set(rawZts, result);
      return result;
    }
  }

  result = fallbackExtractItaniumZts(clean);
  if (result === null && /^[A-Za-z_][A-Za-z0-9_:<>, ]*$/.test(clean)) {
    result = makeDemangledRecord(clean, null, true, false);
  }
  if (result !== null) result.shared = true;
  localCache.set(rawZts, result);
  return result;
}

function classifyTypeinfoSymbol(symName) {
  if (typeof symName !== 'string' || !symName) return null;
  if (symName.includes('__vmi_class_type_info')) return 'vmi';
  if (symName.includes('__si_class_type_info')) return 'si';
  if (symName.includes('__class_type_info')) return 'base';
  return null;
}

function materializeOwnersFromHead(headPos, ctx) {
  const out = [];
  const tiById = ctx.tiById;
  const vtTiIdArr = ctx.vtTiIdArr;
  const vtVaNumArr = ctx.vtVaNumArr;
  const vtOffArr = ctx.vtOffArr;
  const slotPack = ctx.slotPack;
  if (slotPack !== null) {
    for (let p = headPos; p >= 0;) {
      const p2 = p << 1;
      const meta = slotPack[p2 + 1];
      const vtId = meta >>> 16;
      const sIdx = meta & 0xffff;
      const ti = tiById[vtTiIdArr[vtId]];
      out.push({
        className: ti.className,
        rttiVa: ti.rttiVa,
        vtableVa: BigInt(vtVaNumArr[vtId]),
        slotIndex: sIdx,
        offsetToTop: vtOffArr[vtId],
      });
      p = slotPack[p2];
    }
  } else {
    const slotNext = ctx.slotNext;
    const slotVtIdArr = ctx.slotVtIdArr;
    const slotIdxArr = ctx.slotIdxArr;
    for (let p = headPos; p >= 0; p = slotNext[p]) {
      const vtId = slotVtIdArr[p];
      const ti = tiById[vtTiIdArr[vtId]];
      out.push({
        className: ti.className,
        rttiVa: ti.rttiVa,
        vtableVa: BigInt(vtVaNumArr[vtId]),
        slotIndex: slotIdxArr[p],
        offsetToTop: vtOffArr[vtId],
      });
    }
  }
  out.reverse();
  return out;
}

class FastClassRecord {
  #ctx;
  constructor(ti, ctx) {
    this._tiId = ti._id;
    this.className = ti.className;
    this.mangledName = ti.mangledName;
    this.namespacePath = ti.namespacePath;
    this.shortClassName = ti.shortClassName;
    this.rttiVa = ti.rttiVa;
    this.vtableVas = [];
    this.baseRttiVas = ti.baseRttiVas;
    this.baseClassNames = ti.baseClassNames;
    this.methodCount = 0;
    this._slotRanges = null;
    this._eagerMethods = null;
    this._methodsCache = null;
    this.#ctx = ctx;
  }
  get methods() {
    if (this._methodsCache !== null) return this._methodsCache;
    const out = this._eagerMethods ? this._eagerMethods.slice() : [];
    const ranges = this._slotRanges;
    if (ranges) {
      const ctx = this.#ctx;
      const slotFnOff = ctx.slotFnOff;
      const slotPack = ctx.slotPack;
      const slotVtIdArr = ctx.slotVtIdArr;
      const vtVaNumArr = ctx.vtVaNumArr;
      const slotIdxArr = ctx.slotIdxArr;
      const imageBase = ctx.imageBase;
      const probeFastIdxOffRef = ctx.probeFastIdxOff;
      const htPrimaryTiRef = ctx.htPrimaryTi;
      const byFunctionRef = ctx.byFunction;
      const clsRttiVa = this.rttiVa;
      for (let r = 0; r < ranges.length; r += 2) {
        const rStart = ranges[r];
        const rEnd = ranges[r + 1];
        for (let p = rStart; p < rEnd; p++) {
          const fOff = slotFnOff[p];
          let vtId;
          let sIdx;
          if (slotPack !== null) {
            const meta = slotPack[(p << 1) | 1];
            vtId = meta >>> 16;
            sIdx = meta & 0xffff;
          } else {
            vtId = slotVtIdArr[p];
            sIdx = slotIdxArr[p];
          }
          const vtVa = BigInt(vtVaNumArr[vtId]);
          if (fOff < 0) {
            out.push({
              fnVa: null,
              slotIndex: sIdx,
              vtableVa: vtVa,
              isPrimaryOwner: false,
              isPureVirtualBind: true,
            });
          } else {
            const fnVa = imageBase + BigInt(fOff);
            let isPrimaryOwner = false;
            const hIdx = ctx.projected ? ctx.probeFastIdx(fnVa) : probeFastIdxOffRef ? probeFastIdxOffRef(fOff) : -1;
            if (hIdx >= 0) {
              isPrimaryOwner = htPrimaryTiRef[hIdx] === this._tiId;
            } else if (byFunctionRef) {
              const link = byFunctionRef.get(fnVa);
              isPrimaryOwner = Boolean(link && link.primaryRttiVa === clsRttiVa);
            }
            out.push({
              fnVa,
              slotIndex: sIdx,
              vtableVa: vtVa,
              isPrimaryOwner,
            });
          }
        }
      }
    }
    this._methodsCache = out;
    return out;
  }
  pushEagerMethod(m) {
    if (this._eagerMethods === null) this._eagerMethods = [];
    this._eagerMethods.push(m);
    this.methodCount++;
  }
}

class FastFuncLink {
  #headPos;
  #allOwnersCache = null;
  #ctx;
  constructor(fnVa, primaryOwner, primaryRttiVa, slotIndex, isShared, sharedOwners, headPos, ctx) {
    this.fnVa = fnVa;
    this.primaryOwner = primaryOwner;
    this.primaryRttiVa = primaryRttiVa;
    this.slotIndex = slotIndex;
    this.isShared = isShared;
    this.sharedOwners = sharedOwners;
    this.#headPos = headPos;
    this.#ctx = ctx;
  }
  get allOwners() {
    if (this.#allOwnersCache === null) {
      this.#allOwnersCache = materializeOwnersFromHead(this.#headPos, this.#ctx);
    }
    return this.#allOwnersCache;
  }
}

function buildLinkAtCtx(ctx, hIdx, fnVa) {
  const tiId = ctx.htPrimaryTi[hIdx];
  const sIdx = ctx.htPrimarySlot[hIdx];
  const headPos = ctx.htHead[hIdx];
  if (tiId >= 0) {
    const ti = ctx.tiById[tiId];
    return new FastFuncLink(fnVa, ti.className, ti.rttiVa, sIdx, false, EMPTY_SHARED_OWNERS, headPos, ctx);
  }
  const sharedOwners = ctx.sharedByHIdx.get(hIdx) || EMPTY_SHARED_OWNERS;
  return new FastFuncLink(fnVa, null, null, sIdx, true, sharedOwners, headPos, ctx);
}

class LazyRttiFunctionMap extends Map {
  #ctx;
  constructor(ctx) {
    super();
    this.#ctx = ctx;
  }
  get size() {
    return super.size + this.#ctx.htCount;
  }
  has(key) {
    if (super.has(key)) return true;
    return this.#ctx.probeFastIdx(key) >= 0;
  }
  get(key) {
    const v = super.get(key);
    if (v !== undefined) return v;
    const ctx = this.#ctx;
    const hIdx = ctx.probeFastIdx(key);
    if (hIdx < 0) return undefined;
    return buildLinkAtCtx(ctx, hIdx, key);
  }
  set(key, value) {
    const ctx = this.#ctx;
    const hIdx = ctx.probeFastIdx(key);
    if (hIdx >= 0) {
      ctx.projected?.delete(key);
      ctx.htKey[hIdx] = -1;
      ctx.htCount--;
    }
    return super.set(key, value);
  }
  delete(key) {
    const deletedSuper = super.delete(key);
    const ctx = this.#ctx;
    const hIdx = ctx.probeFastIdx(key);
    if (hIdx >= 0) {
      ctx.projected?.delete(key);
      ctx.htKey[hIdx] = -1;
      ctx.htCount--;
      return true;
    }
    return deletedSuper;
  }
  clear() {
    super.clear();
    const ctx = this.#ctx;
    if (ctx.htCount > 0 && ctx.htKey) {
      ctx.projected?.clear();
      ctx.htKey.fill(0);
      ctx.htCount = 0;
    }
  }
  *#indexed() {
    const ctx = this.#ctx;
    if (!ctx.htCount) return;
    if (ctx.projected) {
      yield* ctx.projected;
      return;
    }
    for (let i=0;i<ctx.htSize;++i) {
      const off=ctx.htKey[i];
      if (off>0) yield [ctx.imageBase+BigInt(off),i];
    }
  }
  *keys() {
    yield* super.keys();
    for (const [va] of this.#indexed()) yield va;
  }
  *values() {
    yield* super.values();
    for (const [va,i] of this.#indexed()) yield buildLinkAtCtx(this.#ctx,i,va);
  }
  /** @returns {MapIterator<[any, any]>} */
  *entries() {
    yield* super.entries();
    for (const [va,i] of this.#indexed()) yield [va,buildLinkAtCtx(this.#ctx,i,va)];
  }
  /** @returns {MapIterator<[any, any]>} */
  [Symbol.iterator]() {
    return this.entries();
  }
  _forEachPrimary(cb) {
    for (const [va, link] of super.entries()) {
      cb(va, link.primaryOwner, Boolean(link.isShared), link.sharedOwners);
    }
    const ctx = this.#ctx;
    if (ctx.htCount > 0) {
      const htPrimaryTi = ctx.htPrimaryTi;
      const tiById = ctx.tiById;
      const sharedByHIdx = ctx.sharedByHIdx;
      for (const [va,i] of this.#indexed()) {
        const tiId = htPrimaryTi[i];
        if (tiId >= 0) {
          cb(va, tiById[tiId].className, false, EMPTY_SHARED_OWNERS);
        } else {
          cb(va, null, true, sharedByHIdx.get(i) || EMPTY_SHARED_OWNERS);
        }
      }
    }
  }
  _forEachPrimaryDetailed(cb) {
    for (const [va, link] of super.entries()) {
      if (!link || typeof link !== 'object') continue;
      cb(
        va,
        link.primaryOwner ?? null,
        link.primaryRttiVa ?? null,
        link.slotIndex ?? null,
        Boolean(link.isShared),
        link.sharedOwners || EMPTY_SHARED_OWNERS,
        Boolean(link.isVtableRef),
        Array.isArray(link.baseClassNames) ? link.baseClassNames : null,
      );
    }
    const ctx = this.#ctx;
    if (ctx.htCount > 0) {
      const htPrimaryTi = ctx.htPrimaryTi;
      const htPrimarySlot = ctx.htPrimarySlot;
      const tiById = ctx.tiById;
      const sharedByHIdx = ctx.sharedByHIdx;
      for (const [va,i] of this.#indexed()) {
        const tiId = htPrimaryTi[i];
        const sIdx = htPrimarySlot[i];
        if (tiId >= 0) {
          const ti = tiById[tiId];
          cb(va, ti.className, ti.rttiVa, sIdx, false, EMPTY_SHARED_OWNERS, false, ti.baseClassNames);
        } else {
          cb(va, null, null, sIdx, true, sharedByHIdx.get(i) || EMPTY_SHARED_OWNERS, false, null);
        }
      }
    }
  }
  forEach(cb, thisArg) {
    super.forEach(cb, thisArg);
    const ctx = this.#ctx;
    for (const [va,i] of this.#indexed()) cb.call(thisArg,buildLinkAtCtx(ctx,i,va),va,this);
  }
}

function scanChained64VtableSlots(
  dv,
  u32,
  baseOff,
  maxByteEnd,
  vtableVaNum,
  vtId,
  minSlotCount,
  maxSlotsPerVtable,
  textLoOffNum,
  textHiOffNum,
  knownVtableHeadersNum,
  knownRttiVasNum,
  state,
) {
  let slotCount = state.slotCount;
  let totalSlots = state.totalSlots;
  const slotFnOff = state.slotFnOff;
  const slotPack = state.slotPack;
  const slotIdxArr = state.slotIdxArr;
  const slotVtIdArr = state.slotVtIdArr;
  const slotNext = state.slotNext;
  let htKey = state.htKey;
  let htHead = state.htHead;
  let htMask = state.htMask;
  let htCount = state.htCount;
  let htLimit = state.htLimit;

  const availSlots = (maxByteEnd - baseOff) >>> 3;
  const maxSlots = availSlots < maxSlotsPerVtable ? availSlots : maxSlotsPerVtable;
  const guaranteedSlots = minSlotCount < maxSlots ? minSlotCount : maxSlots;
  const vtIdHi = vtId << 16;

  // Fast path: LE host + 4B-aligned section + packed 8B slot records (99.9% of cases).
  if (u32 !== null && (baseOff & 3) === 0 && slotPack !== null) {
    let u32Idx = baseOff >>> 2;

    // Phase 1: guaranteed slots [0, guaranteedSlots) — no boundary/header Set checks.
    for (let s = 0; s < guaranteedSlots; s++) {
      const lo = u32[u32Idx];
      const hi = u32[u32Idx + 1];
      u32Idx += 2;
      if (lo === 0 && hi === 0) continue;
      if ((hi & 0x80000000) !== 0) {
        const pos = slotCount++;
        const p2 = pos << 1;
        slotFnOff[pos] = -1;
        slotPack[p2] = -1;
        slotPack[p2 + 1] = vtIdHi | s;
        totalSlots++;
        continue;
      }
      if ((hi & 0xfff) !== 0) continue;
      if (lo < textLoOffNum || lo >= textHiOffNum) continue;

      const pos = slotCount++;
      const p2 = pos << 1;
      slotFnOff[pos] = lo;
      slotPack[p2 + 1] = vtIdHi | s;
      if (htCount >= htLimit) {
        state.htCount = htCount;
        state.rehash();
        htKey = state.htKey;
        htHead = state.htHead;
        htMask = state.htMask;
        htLimit = state.htLimit;
      }
      let hIdx = Math.imul(lo >>> 2, 2654435761) & htMask;
      while (true) {
        const k = htKey[hIdx];
        if (k === 0) {
          htKey[hIdx] = lo;
          htHead[hIdx] = pos;
          slotPack[p2] = -1;
          htCount++;
          break;
        }
        if (k === lo) {
          slotPack[p2] = htHead[hIdx];
          htHead[hIdx] = pos;
          break;
        }
        hIdx = (hIdx + 1) & htMask;
      }
      totalSlots++;
    }

    // Phase 2: extension slots [guaranteedSlots, maxSlots) — break on boundary or invalid slot.
    for (let s = guaranteedSlots; s < maxSlots; s++) {
      const slotVaNum = vtableVaNum + (s * 8);
      if (knownVtableHeadersNum.has(slotVaNum) || knownRttiVasNum.has(slotVaNum)) break;
      const lo = u32[u32Idx];
      const hi = u32[u32Idx + 1];
      u32Idx += 2;
      if (lo === 0 && hi === 0) break;
      if ((hi & 0x80000000) !== 0) {
        const pos = slotCount++;
        const p2 = pos << 1;
        slotFnOff[pos] = -1;
        slotPack[p2] = -1;
        slotPack[p2 + 1] = vtIdHi | s;
        totalSlots++;
        continue;
      }
      if ((hi & 0xfff) !== 0) break;
      if (lo < textLoOffNum || lo >= textHiOffNum) break;

      const pos = slotCount++;
      const p2 = pos << 1;
      slotFnOff[pos] = lo;
      slotPack[p2 + 1] = vtIdHi | s;
      if (htCount >= htLimit) {
        state.htCount = htCount;
        state.rehash();
        htKey = state.htKey;
        htHead = state.htHead;
        htMask = state.htMask;
        htLimit = state.htLimit;
      }
      let hIdx = Math.imul(lo >>> 2, 2654435761) & htMask;
      while (true) {
        const k = htKey[hIdx];
        if (k === 0) {
          htKey[hIdx] = lo;
          htHead[hIdx] = pos;
          slotPack[p2] = -1;
          htCount++;
          break;
        }
        if (k === lo) {
          slotPack[p2] = htHead[hIdx];
          htHead[hIdx] = pos;
          break;
        }
        hIdx = (hIdx + 1) & htMask;
      }
      totalSlots++;
    }

    state.slotCount = slotCount;
    state.totalSlots = totalSlots;
    state.htCount = htCount;
    return;
  }

  // General fallback: BE host, unaligned section, or >65535 vtables/slots.
  const useU32 = u32 !== null && (baseOff & 3) === 0;
  let u32Idx = useU32 ? (baseOff >>> 2) : 0;

  for (let s = 0; s < maxSlots; s++) {
    if (s >= minSlotCount) {
      const slotVaNum = vtableVaNum + (s * 8);
      if (knownVtableHeadersNum.has(slotVaNum) || knownRttiVasNum.has(slotVaNum)) break;
    }
    let lo;
    let hi;
    if (useU32) {
      lo = u32[u32Idx];
      hi = u32[u32Idx + 1];
      u32Idx += 2;
    } else {
      const bytePos = baseOff + (s * 8);
      lo = dv.getUint32(bytePos, true);
      hi = dv.getUint32(bytePos + 4, true);
    }
    if (lo === 0 && hi === 0) {
      if (s >= minSlotCount) break;
      continue;
    }
    if ((hi & 0x80000000) !== 0) {
      const pos = slotCount++;
      slotFnOff[pos] = -1;
      if (slotPack !== null) {
        const p2 = pos << 1;
        slotPack[p2] = -1;
        slotPack[p2 + 1] = vtIdHi | s;
      } else {
        slotIdxArr[pos] = s;
        slotVtIdArr[pos] = vtId;
        slotNext[pos] = -1;
      }
      totalSlots++;
      continue;
    }
    if ((hi & 0xfff) !== 0) {
      if (s >= minSlotCount) break;
      continue;
    }
    const targetOff = lo;
    if (targetOff < textLoOffNum || targetOff >= textHiOffNum) {
      if (s >= minSlotCount) break;
      continue;
    }
    const pos = slotCount++;
    slotFnOff[pos] = targetOff;
    if (slotPack !== null) {
      slotPack[(pos << 1) | 1] = vtIdHi | s;
    } else {
      slotIdxArr[pos] = s;
      slotVtIdArr[pos] = vtId;
    }
    if (htCount >= htLimit) {
      state.htCount = htCount;
      state.rehash();
      htKey = state.htKey;
      htHead = state.htHead;
      htMask = state.htMask;
      htLimit = state.htLimit;
    }
    let hIdx = Math.imul(targetOff >>> 2, 2654435761) & htMask;
    while (true) {
      const k = htKey[hIdx];
      if (k === 0) {
        htKey[hIdx] = targetOff;
        htHead[hIdx] = pos;
        if (slotPack !== null) slotPack[pos << 1] = -1;
        else slotNext[pos] = -1;
        htCount++;
        break;
      }
      if (k === targetOff) {
        if (slotPack !== null) slotPack[pos << 1] = htHead[hIdx];
        else slotNext[pos] = htHead[hIdx];
        htHead[hIdx] = pos;
        break;
      }
      hIdx = (hIdx + 1) & htMask;
    }
    totalSlots++;
  }

  state.slotCount = slotCount;
  state.totalSlots = totalSlots;
  state.htCount = htCount;
}

function getAncestorIdsFast(tiId, tiById, ancCacheById, ancVisitStamp, stampBox) {
  const cached = ancCacheById[tiId];
  if (cached !== undefined) return cached;
  const ti0 = tiById[tiId];
  if (!ti0 || ti0.baseIds.length === 0) {
    ancCacheById[tiId] = EMPTY_ANC_ARR;
    return EMPTY_ANC_ARR;
  }
  const bases0 = ti0.baseIds;
  if (bases0.length === 1) {
    const bId = bases0[0];
    if (bId !== tiId) {
      const bCached = ancCacheById[bId];
      if (bCached !== undefined && bCached.length < MAX_INHERITANCE_DEPTH) {
        if (bCached.length === 0) {
          const out = [bId];
          ancCacheById[tiId] = out;
          return out;
        }
        let hasSelf = false;
        for (let j = 0; j < bCached.length; j++) {
          if (bCached[j] === tiId) { hasSelf = true; break; }
        }
        if (!hasSelf) {
          const out = new Array(bCached.length + 1);
          out[0] = bId;
          for (let j = 0; j < bCached.length; j++) out[j + 1] = bCached[j];
          ancCacheById[tiId] = out;
          return out;
        }
      }
    }
  }
  const mark = ++stampBox.ancStampSeq;
  ancVisitStamp[tiId] = mark;
  const out = [];
  const stack = [tiId];
  const depths = [0];
  while (stack.length > 0) {
    const curId = stack.pop();
    const curDepth = depths.pop();
    if (curDepth >= MAX_INHERITANCE_DEPTH) continue;
    const bases = tiById[curId].baseIds;
    for (let i = 0; i < bases.length; i++) {
      const bId = bases[i];
      if (ancVisitStamp[bId] === mark) continue;
      ancVisitStamp[bId] = mark;
      out.push(bId);
      const bCached = ancCacheById[bId];
      if (bCached !== undefined) {
        for (let j = 0; j < bCached.length; j++) {
          const aId = bCached[j];
          if (ancVisitStamp[aId] !== mark) {
            ancVisitStamp[aId] = mark;
            out.push(aId);
          }
        }
      } else {
        stack.push(bId);
        depths.push(curDepth + 1);
      }
    }
  }
  ancCacheById[tiId] = out;
  return out;
}

function resolveFastHashTable(
  htSize,
  htKey,
  htHead,
  slotPack,
  slotNext,
  slotVtIdArr,
  slotIdxArr,
  vtTiIdArr,
  vtOffArr,
  htPrimaryTi,
  htPrimarySlot,
  sharedByHIdx,
  tiById,
  ancCacheById,
  ancVisitStamp,
  poolStamp,
  poolBestSlot,
  uniqueOwnersScratch,
  stampBox,
  sawCycleOrDepthCap,
) {
  let sharedFunctions = 0;
  let poolStampSeq = stampBox.poolStampSeq;
  const isPacked = slotPack !== null;

  for (let hIdx = 0; hIdx < htSize; hIdx++) {
    const fnOff = htKey[hIdx];
    if (fnOff === 0) continue;
    const headPos = htHead[hIdx];
    if (isPacked) {
      const h2 = headPos << 1;
      const nextPos = slotPack[h2];
      if (nextPos < 0) {
        const meta = slotPack[h2 + 1];
        htPrimaryTi[hIdx] = vtTiIdArr[meta >>> 16];
        htPrimarySlot[hIdx] = meta & 0xffff;
        continue;
      }
    } else if (slotNext[headPos] < 0) {
      htPrimaryTi[hIdx] = vtTiIdArr[slotVtIdArr[headPos]];
      htPrimarySlot[hIdx] = slotIdxArr[headPos];
      continue;
    }

    // Single-pass optimistic scan for primary vtable slots (offsetToTop === 0).
    // Only falls back to a second pass when ALL slots have offsetToTop !== 0.
    poolStampSeq++;
    const mark = poolStampSeq;
    let uLen = 0;
    if (isPacked) {
      for (let p = headPos; p >= 0;) {
        const p2 = p << 1;
        const meta = slotPack[p2 + 1];
        p = slotPack[p2];
        const vtId = meta >>> 16;
        if (vtOffArr[vtId] !== 0) continue;
        const id = vtTiIdArr[vtId];
        const sIdx = meta & 0xffff;
        if (poolStamp[id] !== mark) {
          poolStamp[id] = mark;
          poolBestSlot[id] = sIdx;
          uniqueOwnersScratch[uLen++] = id;
        } else if (sIdx < poolBestSlot[id]) {
          poolBestSlot[id] = sIdx;
        }
      }
      for (let p = headPos; p >= 0;) {
        const p2 = p << 1;
        const meta = slotPack[p2 + 1];
        p = slotPack[p2];
        const vtId = meta >>> 16;
        if (vtOffArr[vtId] === 0) continue;
        const id = vtTiIdArr[vtId];
        const sIdx = meta & 0xffff;
        if (poolStamp[id] !== mark) {
          poolStamp[id] = mark;
          poolBestSlot[id] = sIdx;
          uniqueOwnersScratch[uLen++] = id;
        }
      }
    } else {
      for (let p = headPos; p >= 0; p = slotNext[p]) {
        const vtId = slotVtIdArr[p];
        if (vtOffArr[vtId] !== 0) continue;
        const id = vtTiIdArr[vtId];
        const sIdx = slotIdxArr[p];
        if (poolStamp[id] !== mark) {
          poolStamp[id] = mark;
          poolBestSlot[id] = sIdx;
          uniqueOwnersScratch[uLen++] = id;
        } else if (sIdx < poolBestSlot[id]) {
          poolBestSlot[id] = sIdx;
        }
      }
      for (let p = headPos; p >= 0; p = slotNext[p]) {
        const vtId = slotVtIdArr[p];
        if (vtOffArr[vtId] === 0) continue;
        const id = vtTiIdArr[vtId];
        const sIdx = slotIdxArr[p];
        if (poolStamp[id] !== mark) {
          poolStamp[id] = mark;
          poolBestSlot[id] = sIdx;
          uniqueOwnersScratch[uLen++] = id;
        }
      }
    }

    if (uLen === 1) {
      const onlyId = uniqueOwnersScratch[0];
      htPrimaryTi[hIdx] = onlyId;
      htPrimarySlot[hIdx] = poolBestSlot[onlyId];
      continue;
    }

    let minimalId = -1;
    let minimalCount = 0;
    for (let i = 0; i < uLen; i++) {
      const candId = uniqueOwnersScratch[i];
      let anc = ancCacheById[candId];
      if (anc === undefined) {
        anc = getAncestorIdsFast(candId, tiById, ancCacheById, ancVisitStamp, stampBox);
      }
      let hasAncestorInPool = false;
      const aLen = anc.length;
      for (let j = 0; j < aLen; j++) {
        if (poolStamp[anc[j]] === mark) {
          hasAncestorInPool = true;
          break;
        }
      }
      if (!hasAncestorInPool) {
        minimalId = candId;
        minimalCount++;
        if (minimalCount > 1) break;
      }
    }

    let dominatorId = -1;
    if (minimalCount === 1) {
      let dominatesAll = true;
      for (let i = 0; i < uLen; i++) {
        const otherId = uniqueOwnersScratch[i];
        if (otherId === minimalId) continue;
        let anc = ancCacheById[otherId];
        if (anc === undefined) {
          anc = getAncestorIdsFast(otherId, tiById, ancCacheById, ancVisitStamp, stampBox);
        }
        let found = false;
        for (let j = anc.length - 1; j >= 0; j--) {
          if (anc[j] === minimalId) {
            found = true;
            break;
          }
        }
        if (!found) {
          dominatesAll = false;
          break;
        }
      }
      if (dominatesAll) dominatorId = minimalId;
    }

    if (dominatorId >= 0) {
      htPrimaryTi[hIdx] = dominatorId;
      htPrimarySlot[hIdx] = poolBestSlot[dominatorId];
    } else {
      const sharedSet = new Set();
      for (let i = 0; i < uLen; i++) sharedSet.add(tiById[uniqueOwnersScratch[i]].className);
      const sharedOwners = Array.from(sharedSet).sort(compareLex);
      sharedFunctions++;
      htPrimaryTi[hIdx] = -1;
      htPrimarySlot[hIdx] = poolBestSlot[uniqueOwnersScratch[0]];
      sharedByHIdx.set(hIdx, sharedOwners);
    }
  }

  stampBox.poolStampSeq = poolStampSeq;
  return sharedFunctions;
}

/**
 * Resolve stripped C++ Itanium ABI RTTI, inheritance graph, all vtable slots,
 * and `primaryOwner` / `sharedOwners` links for all virtual methods.
 *
 * @param {{ vtables?: Array<unknown> | { vtables?: Array<unknown> }, maxClasses?: number, maxSlotsPerVtable?: number, ptrSize?: number, pointerFormat?: number | string | null, stripPac?: boolean, resolveBindSymbol?: Function | null, symbols?: { nameAt?: Function, addrs?: ArrayLike<unknown>, renames?: Map<string, string> } | null, imageBase?: bigint | number | string | null, image?: { imageBase?: bigint | number | string | null } | null, textLo?: bigint | number | string | null, textHi?: bigint | number | string | null, sections?: Array<unknown> | null, dataBytes?: Uint8Array | null, dataVa?: bigint | number | string | null }} [opts]
 * @returns {object}
 */
/** @param {any} opts */
export function resolveStrippedCxxRtti(opts = {}) {
  const t0 = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

  const o = opts && typeof opts === 'object' ? opts : {};
  const vtableList = Array.isArray(o.vtables)
    ? o.vtables
    : (Array.isArray(o.vtables?.vtables) ? o.vtables.vtables : []);

  const maxClasses = normalizePositiveInt(o.maxClasses, DEFAULT_MAX_CLASSES, 1);
  const maxSlotsPerVtable = normalizePositiveInt(o.maxSlotsPerVtable, DEFAULT_MAX_SLOTS_PER_VTABLE, 1);
  const ptrSize = o.ptrSize === 4 ? 4 : 8;
  const ptrBig = BigInt(ptrSize);
  const pointerFormat = o.pointerFormat ?? null;
  const stripPac = o.stripPac !== false;
  const resolveBindSymbol = typeof o.resolveBindSymbol === 'function' ? o.resolveBindSymbol : null;
  const symbols = o.symbols && typeof o.symbols === 'object' ? o.symbols : null;
  const hasUsefulSymbols = Boolean(
    symbols
    && typeof symbols.nameAt === 'function'
    && !(symbols.addrs != null && symbols.addrs.length === 0 && !(symbols.renames?.size > 0))
  );

  const imageBase = toBigIntOrNull(o.imageBase ?? o.image?.imageBase) ?? 0n;
  const textLo = toBigIntOrNull(o.textLo) ?? 0n;
  const textHi = toBigIntOrNull(o.textHi) ?? 0n;
  const hasTextRange = textHi > textLo;

  const reader = buildSectionReader({
    image: o.image ?? null,
    sections: o.sections ?? null,
    dataBytes: o.dataBytes ?? null,
    dataVa: o.dataVa ?? null,
    autoWasm: !!o.autoWasm,
  });

  if (vtableList.length === 0 || reader.entries.length === 0) {
    const t1 = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
    return {
      classes: [],
      byFunction: new Map(),
      byRttiVa: new Map(),
      completeness: 'complete',
      truncated: false,
      stats: {
        vtablesInput: vtableList.length,
        namedVtables: 0,
        uniqueClasses: 0,
        totalSlots: 0,
        linkedFunctions: 0,
        sharedFunctions: 0,
        elapsedMs: Math.max(0, Number((t1 - t0).toFixed(2))),
      },
    };
  }

  const isCodeVa = (va) => {
    if (va == null || va <= 0n) return false;
    if (hasTextRange) return va >= textLo && va < textHi;
    return reader.hasVa(va);
  };

  const isKnownVa = (va) => reader.hasVa(va) || (hasTextRange && va >= textLo && va < textHi);

  const decodeOptsBase = {
    ptrSize,
    encoding: 'absolute',
    pointerFormat,
    imageBase,
    stripPac,
    isKnownVa,
  };
  const decodePtr = (raw, slotVa, encoding) => {
    decodeOptsBase.encoding = encoding;
    // relative32 slots are PC-relative offsets (never chained pointers), and format 6
    // (DYLD_CHAINED_PTR_64_OFFSET) is only valid for chained-fixup slots, not raw
    // absolute VA pointers. All other arm64e pointerFormats are preserved.
    decodeOptsBase.pointerFormat = (encoding === 'relative32' || (encoding === 'absolute' && pointerFormat === 6)) ? null : pointerFormat;
    return decodeStrippedPointer(raw, slotVa, decodeOptsBase);
  };

  const resolveVtableVa = (v) => {
    const direct = toBigIntOrNull(v.va);
    if (direct != null) return direct;
    const off = toSafeNonNegInt(v.vtableOff);
    if (off == null) return null;
    if (typeof v.section === 'string' && reader.sectionVaByName.has(v.section)) {
      return reader.sectionVaByName.get(v.section) + BigInt(off);
    }
    const fallbackDataVa = toBigIntOrNull(o.dataVa);
    if (fallbackDataVa != null) return fallbackDataVa + BigInt(off);
    return null;
  };

  const canUseFastChained64 = ptrSize === 8
    && (pointerFormat == null || pointerFormat === 6)
    && hasTextRange
    && imageBase > 0n
    && imageBase <= MAX_SAFE_BASE
    && textLo > imageBase
    && textHi <= MAX_SAFE_BASE
    && (textHi - imageBase) <= 0x3fffffffn;

  const knownRttiVas = new Set();
  const knownVtableHeaders = new Set();
  const knownRttiVasNum = canUseFastChained64 ? new Set() : null;
  const knownVtableHeadersNum = canUseFastChained64 ? new Set() : null;
  const plan = o.autoWasm ? planSlots(reader.entries,vtableList,resolveVtableVa,
    toBigIntOrNull,toSafeNonNegInt,ptrSize,pointerFormat,maxSlotsPerVtable,
    canUseFastChained64,MAX_SAFE_BASE,knownRttiVas) : null;
  if (!plan && canUseFastChained64) {
    for (let i = 0; i < vtableList.length; i++) {
      const v = vtableList[i];
      if (!v || typeof v !== 'object') continue;
      const rva = v.rttiVa;
      if (typeof rva === 'bigint') {
        const rNum = Number(rva);
        if (rNum > 0 && rNum <= MAX_SAFE_BASE_NUM) {
          knownRttiVasNum.add(rNum);
        } else if (rva > 0n) {
          knownRttiVas.add(rva);
        }
      } else {
        const rb = toBigIntOrNull(rva);
        if (rb != null && rb > 0n) {
          knownRttiVas.add(rb);
          const rNum = Number(rb);
          if (rNum <= MAX_SAFE_BASE_NUM) knownRttiVasNum.add(rNum);
        }
      }
      if (v.hasRtti) {
        const vva = typeof v.va === 'bigint' ? v.va : resolveVtableVa(v);
        if (vva != null) {
          const vNum = Number(vva);
          if (vNum >= 16 && vNum <= MAX_SAFE_BASE_NUM) {
            knownVtableHeadersNum.add(vNum - 16);
          } else if (vva >= 16n) {
            knownVtableHeaders.add(vva - 16n);
          }
        }
      }
    }
  } else if (!plan) {
    for (let i = 0; i < vtableList.length; i++) {
      const v = vtableList[i];
      if (!v || typeof v !== 'object') continue;
      const rva = toBigIntOrNull(v.rttiVa);
      if (rva != null && rva > 0n) knownRttiVas.add(rva);
      if (v.hasRtti) {
        const vva = resolveVtableVa(v);
        if (vva != null && vva >= 2n * ptrBig) {
          knownVtableHeaders.add(vva - (2n * ptrBig));
        }
      }
    }
  }

  const readSlots = o.autoWasm ? slotReader(reader.entries,knownVtableHeaders,knownRttiVas,
    knownVtableHeadersNum,knownRttiVasNum,imageBase,textLo,textHi,pointerFormat,stripPac,maxSlotsPerVtable) : null;
  const localDemangleCache = new Map();
  const typeinfoHeaderCache = new Map();
  const typeinfoHeaderCacheNum = canUseFastChained64 ? new Map() : null;
  const parsedTypeinfo = new Map();
  const parsedTypeinfoNum = canUseFastChained64 ? new Map() : null;
  const tiById = [];
  let sawCycleOrDepthCap = false;
  const nativeType = o.autoWasm ? typeReader(reader,tiById,knownRttiVas,knownRttiVasNum,{
    image:imageBase,lo:textLo,hi:textHi,format:pointerFormat,pac:stripPac,stride:ptrSize,
    plan,symbols,bind:resolveBindSymbol,fast:canUseFastChained64,maxDepth:MAX_INHERITANCE_DEPTH,
  },() => { sawCycleOrDepthCap=true; }) : null;

  const readCStringAsciiNum = (vaNum, maxLen = MAX_ZTS_LENGTH) => {
    const sec = reader.findSectionNum(vaNum);
    if (!sec) return null;
    const delta = vaNum - sec.vaNum;
    if (delta < 0 || delta >= sec.fileSize) return null;
    const start = sec.fileOffset + delta;
    const maxAvail = Math.min(maxLen + 1, sec.fileSize - delta);
    const bytes = sec.bytes;
    let p = start;
    const end = start + maxAvail;
    let foundNul = false;
    while (p < end) {
      const b = bytes[p];
      if (b === 0) {
        foundNul = true;
        break;
      }
      if (b < 0x20 || b > 0x7e) return null;
      p++;
    }
    const len = p - start;
    if (!foundNul || len === 0 || len > maxLen) return null;
    return decodeAsciiFast(bytes, sec.buf, start, len);
  };

  const canFastChainedHeader = ptrSize === 8
    && (pointerFormat == null || pointerFormat === 6)
    && imageBase > 0n
    && imageBase <= MAX_SAFE_BASE;
  const headerImageBaseNum = canFastChainedHeader ? Number(imageBase) : 0;

  const headerScratch = {
    rawZts: '',
    className: '',
    shortClassName: '',
    namespacePath: EMPTY_ANC_ARR,
    sharedNs: false,
    sec: null,
    baseDelta: 0,
  };

  const readTypeinfoHeaderNum = (rttiVaNum, cacheResult = true) => {
    if (typeinfoHeaderCacheNum.size > 0) {
      const cached = typeinfoHeaderCacheNum.get(rttiVaNum);
      if (cached !== undefined) return cached;
    }
    const sec = reader.findSectionNum(rttiVaNum);
    if (!sec) {
      if (cacheResult) typeinfoHeaderCacheNum.set(rttiVaNum, null);
      return null;
    }
    const delta = rttiVaNum - sec.vaNum;
    if (delta + 16 > sec.fileSize) {
      if (cacheResult) typeinfoHeaderCacheNum.set(rttiVaNum, null);
      return null;
    }
    const off = sec.fileOffset + delta + 8;
    let lo;
    let hi;
    if (sec.u32 !== null && (off & 3) === 0) {
      const idx = off >>> 2;
      lo = sec.u32[idx];
      hi = sec.u32[idx + 1];
    } else {
      lo = sec.dv.getUint32(off, true);
      hi = sec.dv.getUint32(off + 4, true);
    }
    if ((lo === 0 && hi === 0) || (hi & 0x80000000) !== 0) {
      if (cacheResult) typeinfoHeaderCacheNum.set(rttiVaNum, null);
      return null;
    }
    const targetOff = ((hi & 0xf) * 4294967296) + lo;
    if (targetOff === 0) {
      if (cacheResult) typeinfoHeaderCacheNum.set(rttiVaNum, null);
      return null;
    }
    const rawZts = readCStringAsciiNum(headerImageBaseNum + targetOff, MAX_ZTS_LENGTH);
    if (!rawZts) {
      if (cacheResult) typeinfoHeaderCacheNum.set(rttiVaNum, null);
      return null;
    }
    const dm = demangleZtsRecord(rawZts, localDemangleCache);
    if (!dm) {
      if (cacheResult) typeinfoHeaderCacheNum.set(rttiVaNum, null);
      return null;
    }
    if (!cacheResult) {
      headerScratch.rawZts = rawZts;
      headerScratch.className = dm.className;
      headerScratch.shortClassName = dm.shortClassName;
      headerScratch.namespacePath = dm.namespacePath;
      headerScratch.sharedNs = dm.shared;
      headerScratch.sec = sec;
      headerScratch.baseDelta = delta;
      return headerScratch;
    }
    const header = {
      rawZts,
      className: dm.className,
      shortClassName: dm.shortClassName,
      namespacePath: dm.namespacePath,
      sharedNs: true,
      sec,
      baseDelta: delta,
    };
    typeinfoHeaderCacheNum.set(rttiVaNum, header);
    return header;
  };

  const readTypeinfoHeader = (rttiVa, encoding) => {
    if (rttiVa == null || rttiVa <= 0n) return null;
    if (typeinfoHeaderCacheNum !== null && encoding === 'chained_offset' && rttiVa <= MAX_SAFE_BASE) {
      return readTypeinfoHeaderNum(Number(rttiVa), true);
    }
    const cachedHeader = typeinfoHeaderCache.get(rttiVa);
    if (cachedHeader !== undefined) return cachedHeader;

    const sec = reader.findSection(rttiVa);
    if (!sec) {
      typeinfoHeaderCache.set(rttiVa, null);
      return null;
    }
    const delta = Number(rttiVa - sec.va);
    if (delta + (2 * ptrSize) > sec.fileSize) {
      typeinfoHeaderCache.set(rttiVa, null);
      return null;
    }

    const namePtrVa = rttiVa + ptrBig;
    const namePtrRaw = ptrSize === 4
      ? BigInt(sec.dv.getUint32(sec.fileOffset + delta + 4, true))
      : sec.dv.getBigUint64(sec.fileOffset + delta + 8, true);
    if (namePtrRaw === 0n) {
      typeinfoHeaderCache.set(rttiVa, null);
      return null;
    }

    const namePtr = decodePtr(namePtrRaw, namePtrVa, encoding);
    if (!namePtr.va || namePtr.isBind || namePtr.va === 0n) {
      typeinfoHeaderCache.set(rttiVa, null);
      return null;
    }

    const rawZts = reader.readCStringAscii(namePtr.va, MAX_ZTS_LENGTH);
    if (!rawZts) {
      typeinfoHeaderCache.set(rttiVa, null);
      return null;
    }

    const dm = demangleZtsRecord(rawZts, localDemangleCache);
    if (!dm) {
      typeinfoHeaderCache.set(rttiVa, null);
      return null;
    }

    const header = {
      rawZts,
      className: dm.className,
      shortClassName: dm.shortClassName,
      namespacePath: dm.namespacePath,
    };
    typeinfoHeaderCache.set(rttiVa, header);
    return header;
  };

  const readWordAt = (sec, baseDelta, offBytes) => {
    if (!sec || baseDelta < 0 || baseDelta + offBytes + ptrSize > sec.fileSize) return null;
    return ptrSize === 4
      ? BigInt(sec.dv.getUint32(sec.fileOffset + baseDelta + offBytes, true))
      : sec.dv.getBigUint64(sec.fileOffset + baseDelta + offBytes, true);
  };
  const readSignedWordAt = (sec, baseDelta, offBytes) => {
    if (!sec || baseDelta < 0 || baseDelta + offBytes + ptrSize > sec.fileSize) return null;
    return ptrSize === 4
      ? BigInt(sec.dv.getInt32(sec.fileOffset + baseDelta + offBytes, true))
      : sec.dv.getBigInt64(sec.fileOffset + baseDelta + offBytes, true);
  };

  const activeVisited = new Set();
  const activeVisitedNum = canUseFastChained64 ? new Set() : null;

  const resolveTypeinfoFastNum = (rttiVaNum, rttiVaOrNull, depth = 0) => {
    const cached = parsedTypeinfoNum.get(rttiVaNum);
    if (activeVisitedNum.has(rttiVaNum)) {
      sawCycleOrDepthCap = true;
      return cached !== undefined ? cached : null;
    }
    if (cached !== undefined) return cached;
    if (depth >= MAX_INHERITANCE_DEPTH) sawCycleOrDepthCap = true;
    if (depth > MAX_INHERITANCE_DEPTH) {
      sawCycleOrDepthCap = true;
      return null;
    }

    // Pass cacheResult=false: once parsed below, parsedTypeinfoNum caches the full record permanently.
    const header = readTypeinfoHeaderNum(rttiVaNum, false);
    if (!header) {
      parsedTypeinfoNum.set(rttiVaNum, null);
      return null;
    }

    // Copy header fields before any nested readTypeinfoHeaderNum calls (which may reuse headerScratch).
    const rawZts = header.rawZts;
    const className = header.className;
    const shortClassName = header.shortClassName;
    const namespacePath = header.sharedNs
      ? (header.namespacePath.length > 0 ? header.namespacePath.slice() : [])
      : header.namespacePath;
    const sec = header.sec;
    const baseDelta = header.baseDelta;

    const rttiVa = rttiVaOrNull !== null ? rttiVaOrNull : BigInt(rttiVaNum);
    const baseFileOff = sec.fileOffset + baseDelta;
    const useU32 = sec.u32 !== null && (baseFileOff & 3) === 0;
    const u32 = useU32 ? sec.u32 : null;
    const dv = sec.dv;

    let kind = null;
    if ((resolveBindSymbol || hasUsefulSymbols) && baseDelta >= 0 && baseDelta + 8 <= sec.fileSize) {
      let vLo;
      let vHi;
      if (useU32) {
        const vIdx = baseFileOff >>> 2;
        vLo = u32[vIdx];
        vHi = u32[vIdx + 1];
      } else {
        vLo = dv.getUint32(baseFileOff, true);
        vHi = dv.getUint32(baseFileOff + 4, true);
      }
      if (vLo !== 0 || vHi !== 0) {
        let symName = null;
        if ((vHi & 0x80000000) !== 0) {
          if (resolveBindSymbol) {
            try { symName = resolveBindSymbol(vLo & 0xffffff); } catch { symName = null; }
          }
        } else if (hasUsefulSymbols) {
          const targetOff = ((vHi & 0xf) * 4294967296) + vLo;
          if (targetOff !== 0) {
            const high8 = (vHi >>> 4) & 0xff;
            const vptrVa = (high8 !== 0 && !stripPac)
              ? BigInt.asUintN(64, (imageBase + BigInt(targetOff)) | (BigInt(high8) << 56n))
              : (imageBase + BigInt(targetOff));
            try { symName = symbols.nameAt(vptrVa); } catch { symName = null; }
          }
        }
        if (symName) kind = classifyTypeinfoSymbol(symName);
      }
    }

    let siBaseNum = -1;
    let vmiBaseNums = null;
    if (kind !== 'vmi' && kind !== 'base' && baseDelta >= 0 && baseDelta + 24 <= sec.fileSize) {
      let lo;
      let hi;
      if (useU32) {
        const idx = (baseFileOff + 16) >>> 2;
        lo = u32[idx];
        hi = u32[idx + 1];
      } else {
        const off = baseFileOff + 16;
        lo = dv.getUint32(off, true);
        hi = dv.getUint32(off + 4, true);
      }
      if ((lo !== 0 || hi !== 0) && (hi & 0x80000000) === 0) {
        const targetOff = ((hi & 0xf) * 4294967296) + lo;
        if (targetOff !== 0) {
          const baseVaNum = headerImageBaseNum + targetOff;
          if (baseVaNum !== rttiVaNum && (knownRttiVasNum.has(baseVaNum) || readTypeinfoHeaderNum(baseVaNum, true) !== null)) {
            siBaseNum = baseVaNum;
          }
        }
      }
    }

    if (siBaseNum < 0 && kind !== 'si' && kind !== 'base' && baseDelta >= 0 && baseDelta + 24 <= sec.fileSize) {
      const fOff = baseFileOff + 16;
      let flags;
      let baseCount;
      if (useU32) {
        const fIdx = fOff >>> 2;
        flags = u32[fIdx];
        baseCount = u32[fIdx + 1];
      } else {
        flags = dv.getUint32(fOff, true);
        baseCount = dv.getUint32(fOff + 4, true);
      }
      if ((flags & ~0x3) === 0 && baseCount >= 1 && baseCount <= MAX_VMI_BASES && baseDelta + 24 + (baseCount * 16) <= sec.fileSize) {
        const foundNums = [];
        let ok = true;
        for (let i = 0; i < baseCount; i++) {
          const eOff = fOff + 8 + (i * 16);
          let lo;
          let hi;
          let offFlagsLo;
          let offFlagsHi;
          if (useU32) {
            const eIdx = eOff >>> 2;
            lo = u32[eIdx];
            hi = u32[eIdx + 1];
            offFlagsLo = u32[eIdx + 2];
            offFlagsHi = u32[eIdx + 3] | 0;
          } else {
            lo = dv.getUint32(eOff, true);
            hi = dv.getUint32(eOff + 4, true);
            offFlagsLo = dv.getUint32(eOff + 8, true);
            offFlagsHi = dv.getInt32(eOff + 12, true);
          }
          if ((lo === 0 && hi === 0) || (hi & 0x80000000) !== 0) { ok = false; break; }
          const targetOff = ((hi & 0xf) * 4294967296) + lo;
          if (targetOff === 0) { ok = false; break; }
          const bVaNum = headerImageBaseNum + targetOff;
          if (bVaNum === rttiVaNum) { ok = false; break; }
          if (!knownRttiVasNum.has(bVaNum) && readTypeinfoHeaderNum(bVaNum, true) === null) { ok = false; break; }
          if ((offFlagsLo & 0xff) > 0x03) { ok = false; break; }
          const shiftedLo = offFlagsLo >>> 8;
          if (offFlagsHi === 0) {
            if (shiftedLo > OFFSET_LIMIT_NUM) { ok = false; break; }
          } else if (offFlagsHi === -1) {
            if (shiftedLo < (0x1000000 - OFFSET_LIMIT_NUM)) { ok = false; break; }
          } else {
            ok = false;
            break;
          }
          foundNums.push(bVaNum);
        }
        if (ok) {
          vmiBaseNums = foundNums;
        }
      }
    }

    const baseRttiVas = [];
    const baseIds = [];
    const baseClassNames = [];

    const record = {
      _id: tiById.length,
      rttiVa,
      className,
      mangledName: rawZts,
      namespacePath,
      shortClassName,
      baseRttiVas,
      baseIds,
      baseClassNames,
    };
    tiById.push(record);
    parsedTypeinfoNum.set(rttiVaNum, record);

    if (siBaseNum >= 0) {
      if (siBaseNum === rttiVaNum || activeVisitedNum.has(siBaseNum)) {
        sawCycleOrDepthCap = true;
      }
      let baseRec = parsedTypeinfoNum.get(siBaseNum);
      if (baseRec !== undefined) {
        if (baseRec !== null) {
          baseRttiVas.push(baseRec.rttiVa);
          if (baseRec.className) {
            baseIds.push(baseRec._id);
            baseClassNames.push(baseRec.className);
          }
        } else {
          baseRttiVas.push(BigInt(siBaseNum));
        }
      } else {
        const baseVa = BigInt(siBaseNum);
        baseRttiVas.push(baseVa);
        activeVisitedNum.add(rttiVaNum);
        try {
          baseRec = resolveTypeinfoFastNum(siBaseNum, baseVa, depth + 1);
          if (baseRec && baseRec.className) {
            baseIds.push(baseRec._id);
            baseClassNames.push(baseRec.className);
          }
        } finally {
          activeVisitedNum.delete(rttiVaNum);
        }
      }
    } else if (vmiBaseNums !== null) {
      activeVisitedNum.add(rttiVaNum);
      try {
        for (let i = 0; i < vmiBaseNums.length; i++) {
          const bNum = vmiBaseNums[i];
          if (bNum === rttiVaNum || activeVisitedNum.has(bNum)) {
            sawCycleOrDepthCap = true;
          }
          let baseRec = parsedTypeinfoNum.get(bNum);
          if (baseRec !== undefined) {
            if (baseRec !== null) {
              baseRttiVas.push(baseRec.rttiVa);
              if (baseRec.className) {
                baseIds.push(baseRec._id);
                baseClassNames.push(baseRec.className);
              }
            } else {
              baseRttiVas.push(BigInt(bNum));
            }
          } else {
            const baseVa = BigInt(bNum);
            baseRttiVas.push(baseVa);
            baseRec = resolveTypeinfoFastNum(bNum, baseVa, depth + 1);
            if (baseRec && baseRec.className) {
              baseIds.push(baseRec._id);
              baseClassNames.push(baseRec.className);
            }
          }
        }
      } finally {
        activeVisitedNum.delete(rttiVaNum);
      }
    }
    return record;
  };

  const resolveTypeinfo = (rttiVa, encoding, depth = 0) => {
    if (rttiVa == null || rttiVa <= 0n) return null;
    if (parsedTypeinfoNum !== null && encoding === 'chained_offset' && rttiVa <= MAX_SAFE_BASE) {
      return resolveTypeinfoFastNum(Number(rttiVa), rttiVa, depth);
    }
    const cachedTi = parsedTypeinfo.get(rttiVa);
    if (activeVisited.has(rttiVa)) {
      sawCycleOrDepthCap = true;
      return cachedTi !== undefined ? cachedTi : null;
    }
    if (cachedTi !== undefined) return cachedTi;
    if (depth >= MAX_INHERITANCE_DEPTH) sawCycleOrDepthCap = true;
    if (depth > MAX_INHERITANCE_DEPTH) {
      sawCycleOrDepthCap = true;
      return null;
    }

    const header = readTypeinfoHeader(rttiVa, encoding);
    if (!header) {
      parsedTypeinfo.set(rttiVa, null);
      return null;
    }

    activeVisited.add(rttiVa);
    try {
      const fastChained = canFastChainedHeader && encoding === 'chained_offset' && rttiVa <= MAX_SAFE_BASE;
      const rttiVaNum = fastChained ? Number(rttiVa) : -1;
      const sec = fastChained ? reader.findSectionNum(rttiVaNum) : reader.findSection(rttiVa);
      const baseDelta = sec ? (fastChained ? (rttiVaNum - sec.vaNum) : Number(rttiVa - sec.va)) : -1;

      let kind = null;
      if (resolveBindSymbol || symbols) {
        const vptrRaw = readWordAt(sec, baseDelta, 0);
        if (vptrRaw != null && vptrRaw !== 0n) {
          const vptrDec = decodePtr(vptrRaw, rttiVa, encoding);
          let symName = null;
          if (vptrDec.isBind && resolveBindSymbol && vptrDec.ordinal != null) {
            try { symName = resolveBindSymbol(vptrDec.ordinal); } catch { symName = null; }
          } else if (!vptrDec.isBind && vptrDec.va && symbols && typeof symbols.nameAt === 'function') {
            try { symName = symbols.nameAt(vptrDec.va); } catch { symName = null; }
          }
          kind = classifyTypeinfoSymbol(symName);
        }
      }

      const baseRttiVas = [];
      const field2Off = 2 * ptrSize;

      const parseSiBase = () => {
        if (fastChained) {
          if (!sec || baseDelta < 0 || baseDelta + 24 > sec.fileSize) return false;
          const off = sec.fileOffset + baseDelta + 16;
          const lo = sec.dv.getUint32(off, true);
          const hi = sec.dv.getUint32(off + 4, true);
          if ((lo === 0 && hi === 0) || (hi & 0x80000000) !== 0) return false;
          const targetOff = ((hi & 0xf) * 4294967296) + lo;
          if (targetOff === 0) return false;
          const baseVaNum = headerImageBaseNum + targetOff;
          if (baseVaNum === rttiVaNum) return false;
          const isKnown = knownRttiVasNum !== null && knownRttiVasNum.has(baseVaNum);
          const baseVa = BigInt(baseVaNum);
          if (!isKnown && !knownRttiVas.has(baseVa) && !readTypeinfoHeader(baseVa, encoding)) return false;
          baseRttiVas.push(baseVa);
          return true;
        }
        const baseRaw = readWordAt(sec, baseDelta, field2Off);
        if (baseRaw == null || baseRaw === 0n) return false;
        const baseDec = decodePtr(baseRaw, rttiVa + BigInt(field2Off), encoding);
        if (!baseDec.va || baseDec.isBind || baseDec.va === rttiVa) return false;
        if (!knownRttiVas.has(baseDec.va) && !readTypeinfoHeader(baseDec.va, encoding)) return false;
        baseRttiVas.push(baseDec.va);
        return true;
      };

      const parseVmiBases = () => {
        if (!sec || baseDelta < 0 || baseDelta + field2Off + 8 > sec.fileSize) return false;
        const dv = sec.dv;
        const fOff = sec.fileOffset + baseDelta + field2Off;
        const flags = dv.getUint32(fOff, true);
        const baseCount = dv.getUint32(fOff + 4, true);
        if ((flags & ~0x3) !== 0) return false;
        if (baseCount < 1 || baseCount > MAX_VMI_BASES) return false;

        const found = [];
        const stride = 2 * ptrSize;
        const tableOff = field2Off + 8;
        for (let i = 0; i < baseCount; i++) {
          const entryOff = tableOff + (i * stride);
          const bTypeRaw = readWordAt(sec, baseDelta, entryOff);
          const offFlagsRaw = readSignedWordAt(sec, baseDelta, entryOff + ptrSize);
          if (bTypeRaw == null || offFlagsRaw == null) return false;
          const bType = decodePtr(bTypeRaw, rttiVa + BigInt(entryOff), encoding);
          if (!bType.va || bType.isBind || bType.va === rttiVa) return false;
          if (!knownRttiVas.has(bType.va) && !readTypeinfoHeader(bType.va, encoding)) return false;
          const lowByte = offFlagsRaw & 0xffn;
          if (lowByte > 0x03n) return false;
          const offset = offFlagsRaw >> 8n;
          if (offset < -OFFSET_LIMIT || offset > OFFSET_LIMIT) return false;
          found.push(bType.va);
        }
        for (let i = 0; i < found.length; i++) baseRttiVas.push(found[i]);
        return true;
      };

      if (kind === 'si') {
        parseSiBase();
      } else if (kind === 'vmi') {
        parseVmiBases();
      } else if (kind !== 'base') {
        if (!parseSiBase()) {
          parseVmiBases();
        }
      }

      const namespacePath = header.namespacePath.length > 0 ? header.namespacePath.slice() : [];

      const record = {
        _id: tiById.length,
        rttiVa,
        className: header.className,
        mangledName: header.rawZts,
        namespacePath,
        shortClassName: header.shortClassName,
        baseRttiVas,
        baseIds: [],
        baseClassNames: [],
      };
      tiById.push(record);
      parsedTypeinfo.set(rttiVa, record);

      for (let i = 0; i < baseRttiVas.length; i++) {
        const baseRec = resolveTypeinfo(baseRttiVas[i], encoding, depth + 1);
        if (baseRec && baseRec.className) {
          record.baseIds.push(baseRec._id);
          record.baseClassNames.push(baseRec.className);
        }
      }

      return record;
    } finally {
      activeVisited.delete(rttiVa);
    }
  };

  let truncated = false;
  let namedVtables = 0;
  let totalSlots = 0;

  const byRttiVa = new Map();
  const fnCandidates = new Map();

  const textLoOffNum = canUseFastChained64 ? Number(textLo - imageBase) : 0;
  const textHiOffNum = canUseFastChained64 ? Number(textHi - imageBase) : 0;
  const textLoNum = canUseFastChained64 ? Number(textLo) : 0;
  const textHiNum = canUseFastChained64 ? Number(textHi) : 0;
  const imageBaseNum = canUseFastChained64 ? Number(imageBase) : 0;

  // Compact per-vtable metadata arrays (12k entries instead of duplicating across 400k slots).
  const vtCap = canUseFastChained64 ? Math.max(1, vtableList.length) : 0;
  const vtVaNumArr = canUseFastChained64 ? new Float64Array(vtCap) : null;
  const vtTiIdArr = canUseFastChained64 ? new Int32Array(vtCap) : null;
  const vtOffArr = canUseFastChained64 ? new Int32Array(vtCap) : null;
  let vtCount = 0;

  // Cache-friendly packed slot storage: slotPack[p*2]=nextPos, slotPack[p*2+1]=(vtId<<16)|slotIdx
  // (single cache-line load per linked-list hop, 12B/slot total instead of 28B/slot).
  const usePackedSlots = canUseFastChained64 && maxSlotsPerVtable <= 65535 && vtCap <= 65535;
  let slotCap = canUseFastChained64 ? Math.max(4096, Math.min(524288, vtableList.length * 32)) : 0;
  let slotFnOff = canUseFastChained64 ? new Int32Array(slotCap) : null;
  let slotPack = usePackedSlots ? new Int32Array(slotCap * 2) : null;
  let slotIdxArr = (canUseFastChained64 && !usePackedSlots) ? new Int32Array(slotCap) : null;
  let slotVtIdArr = (canUseFastChained64 && !usePackedSlots) ? new Int32Array(slotCap) : null;
  let slotNext = (canUseFastChained64 && !usePackedSlots) ? new Int32Array(slotCap) : null;
  let slotCount = 0;

  const growSlotBuffers = (needed) => {
    let nextCap = slotCap;
    while (nextCap < needed) nextCap *= 2;
    const growI32 = (old, cap) => { const a = new Int32Array(cap); a.set(old); return a; };
    slotFnOff = growI32(slotFnOff, nextCap);
    if (usePackedSlots) {
      slotPack = growI32(slotPack, nextCap * 2);
    } else {
      slotIdxArr = growI32(slotIdxArr, nextCap);
      slotVtIdArr = growI32(slotVtIdArr, nextCap);
      slotNext = growI32(slotNext, nextCap);
    }
    slotCap = nextCap;
  };

  // Open-addressing Int32Array hash table: targetOff (SMI > 0) -> head slotPos.
  let htSize = canUseFastChained64 ? 131072 : 0;
  let htMask = htSize - 1;
  let htKey = canUseFastChained64 ? new Int32Array(htSize) : null;
  let htHead = canUseFastChained64 ? new Int32Array(htSize) : null;
  let htCount = 0;
  let htLimit = (htSize * 3) >>> 2;

  const sharedCtx = {
    imageBase,
    tiById,
    slotFnOff,
    slotPack,
    slotIdxArr,
    slotVtIdArr,
    vtVaNumArr,
    vtTiIdArr,
    vtOffArr,
    slotNext,
    htSize,
    htKey,
    htHead,
    htCount: 0,
    htPrimaryTi: null,
    htPrimarySlot: null,
    sharedByHIdx: null,
    projected: null,
    probeFastIdxOff: null,
    probeFastIdx: null,
    byFunction: null,
  };

  const clsByTiId = [];
  const getOrCreateClassRecord = (ti) => {
    let cls = clsByTiId[ti._id];
    if (cls !== undefined) return cls;
    if (parsedTypeinfo.size > 0) {
      const existingByVa = byRttiVa.get(ti.rttiVa);
      if (existingByVa !== undefined) {
        clsByTiId[ti._id] = existingByVa;
        return existingByVa;
      }
    }
    if (byRttiVa.size >= maxClasses) {
      truncated = true;
      return null;
    }
    cls = new FastClassRecord(ti, sharedCtx);
    clsByTiId[ti._id] = cls;
    byRttiVa.set(ti.rttiVa, cls);
    return cls;
  };

  const fastState = canUseFastChained64 ? {
    slotCount: 0,
    totalSlots: 0,
    slotFnOff,
    slotPack,
    slotIdxArr,
    slotVtIdArr,
    slotNext,
    htKey,
    htHead,
    htMask,
    htCount: 0,
    htLimit,
    rehash() {
      const oldKey = htKey;
      const oldHead = htHead;
      const oldSize = htSize;
      htSize *= 2;
      htMask = htSize - 1;
      htLimit = (htSize * 3) >>> 2;
      htKey = new Int32Array(htSize);
      htHead = new Int32Array(htSize);
      if (readSlots) reindexSlots(oldKey,oldHead,htKey,htHead,this.htCount);
      else for (let i = 0; i < oldSize; i++) {
        const k = oldKey[i];
        if (k === 0) continue;
        let idx = Math.imul(k >>> 2, 2654435761) & htMask;
        while (htKey[idx] !== 0) idx = (idx + 1) & htMask;
        htKey[idx] = k;
        htHead[idx] = oldHead[i];
      }
      this.htKey = htKey;
      this.htHead = htHead;
      this.htMask = htMask;
      this.htLimit = htLimit;
    },
  } : null;

  const packed = readSlots && usePackedSlots
    ? packedSlotWriter(fastState,imageBase,textLo,textHi,needed => {
      if(needed<=slotCap) return;
      growSlotBuffers(needed);
      fastState.slotFnOff=slotFnOff;
      fastState.slotPack=slotPack;
    }) : null;

  for (let i = 0; i < vtableList.length; i++) {
    const v = vtableList[i];
    const planned = plan?.[i];
    if (plan ? !planned : !v || typeof v !== 'object' || !v.hasRtti) continue;
    const rawRtti = planned ? planned.type : v.rttiVa;
    const rttiVa = (typeof rawRtti === 'bigint' && rawRtti > 0n) ? rawRtti : toBigIntOrNull(rawRtti);
    if (rttiVa == null || rttiVa === 0n) continue;

    const encoding = planned?.encoding || v.encoding || (pointerFormat === 6 ? 'chained_offset' : 'absolute');
    let ti;
    if (nativeType) ti = nativeType(rttiVa,encoding,planned.typeSection,0,i);
    else if (parsedTypeinfoNum !== null && encoding === 'chained_offset') {
      const rttiVaNum = Number(rttiVa);
      if (rttiVaNum <= MAX_SAFE_BASE_NUM) {
        ti = parsedTypeinfoNum.get(rttiVaNum);
        if (ti === undefined) {
          ti = resolveTypeinfoFastNum(rttiVaNum, rttiVa, 0);
        }
      } else {
        ti = resolveTypeinfo(rttiVa, encoding);
      }
    } else {
      ti = resolveTypeinfo(rttiVa, encoding);
    }
    if (!ti) continue;

    const cls = getOrCreateClassRecord(ti);
    if (!cls) continue;

    namedVtables++;
    const vtableVa = planned ? planned.table : (typeof v.va === 'bigint' && v.va >= 0n) ? v.va : resolveVtableVa(v);
    const offsetToTop = typeof v.offsetToTop === 'number' && Number.isFinite(v.offsetToTop)
      ? v.offsetToTop
      : 0;

    if (vtableVa != null) {
      cls.vtableVas.push({ va: vtableVa, offsetToTop });
    }

    const rawEntryCount = planned ? 0 : (toSafeNonNegInt(v.entryCount) ?? 0);
    if (planned ? planned.truncated : rawEntryCount > maxSlotsPerVtable) truncated = true;
    const minSlotCount = planned ? planned.minimum : Math.min(rawEntryCount,maxSlotsPerVtable);
    const slotStride = planned ? planned.stride : encoding === 'relative32' ? 4 : ptrSize;

    if (vtableVa != null && minSlotCount > 0) {
      const vtableVaNum = canUseFastChained64 ? Number(vtableVa) : -1;
      const useFastVtNum = canUseFastChained64 && vtableVaNum <= MAX_SAFE_BASE_NUM;
      const vtSec = planned ? planned.section : useFastVtNum
        ? reader.findSectionNum(vtableVaNum)
        : reader.findSection(vtableVa);
      if (!vtSec) continue;
      const vtDelta = (useFastVtNum && vtSec.vaNum >= 0)
        ? (vtableVaNum - vtSec.vaNum)
        : Number(vtableVa - vtSec.va);
      const dv = vtSec.dv;
      const baseOff = vtSec.fileOffset + vtDelta;
      const maxByteEnd = vtSec.fileOffset + vtSec.fileSize;

      if (planned ? planned.fast : useFastVtNum && encoding === 'chained_offset') {
        const vtId = vtCount++;
        vtVaNumArr[vtId] = vtableVaNum;
        vtTiIdArr[vtId] = cls._tiId;
        vtOffArr[vtId] = offsetToTop;
        if (packed) {
          packed.add(cls,vtId,vtSec,baseOff,maxByteEnd,planned);
          continue;
        }
        const rangeStart = fastState.slotCount;
        const maxPossible = rangeStart + maxSlotsPerVtable;
        if (maxPossible > slotCap) {
          growSlotBuffers(maxPossible);
          fastState.slotFnOff = slotFnOff;
          fastState.slotPack = slotPack;
          fastState.slotIdxArr = slotIdxArr;
          fastState.slotVtIdArr = slotVtIdArr;
          fastState.slotNext = slotNext;
        }
        fastState.totalSlots = totalSlots;
        if (readSlots) {
          const slots = readSlots(vtSec,baseOff,maxByteEnd,vtableVa,minSlotCount,slotStride,encoding,true,planned.limit);
          for (let j=0;j<slots.length;j+=4) {
            const pos = fastState.slotCount++;
            slotFnOff[pos] = slots[j+3] ? -1 : slots[j];
            if (slotPack) slotPack[2*pos+1] = (vtId<<16) | slots[j+2];
            else {
              slotVtIdArr[pos]=vtId;
              slotIdxArr[pos]=slots[j+2];
            }
          }
          fastState.totalSlots += slots.length/4;
        } else scanChained64VtableSlots(
          dv,
          vtSec.u32,
          baseOff,
          maxByteEnd,
          vtableVaNum,
          vtId,
          minSlotCount,
          maxSlotsPerVtable,
          textLoOffNum,
          textHiOffNum,
          knownVtableHeadersNum,
          knownRttiVasNum,
          fastState,
        );
        slotCount = fastState.slotCount;
        totalSlots = fastState.totalSlots;
        htCount = fastState.htCount;
        const added = slotCount - rangeStart;
        if (added > 0) {
          if (!cls._slotRanges) cls._slotRanges = [];
          cls._slotRanges.push(rangeStart, slotCount);
          cls.methodCount = (cls.methodCount || 0) + added;
        }
      } else {
        const decoded = readSlots?.(vtSec,baseOff,maxByteEnd,vtableVa,minSlotCount,slotStride,encoding,false,planned.limit);
        const targets = decoded ? new BigUint64Array(decoded.buffer) : null;
        const slotStrideBig = BigInt(slotStride);
        for (let pos=0;pos<(decoded ? decoded.length/4 : maxSlotsPerVtable);++pos) {
          const s = decoded ? decoded[pos*4+2] : pos;
          let dec;
          if (decoded) dec={isBind:!!decoded[pos*4+3],va:targets[pos*2]};
          else {
            const bytePos = baseOff + (s * slotStride);
            if (bytePos + slotStride > maxByteEnd) break;
            const slotVa = vtableVa + (BigInt(s) * slotStrideBig);

            if (s >= minSlotCount) {
              if (
                knownVtableHeaders.has(slotVa)
                || knownRttiVas.has(slotVa)
                || (slotVa <= MAX_SAFE_BASE && (
                  knownVtableHeadersNum?.has(Number(slotVa))
                  || knownRttiVasNum?.has(Number(slotVa))
                ))
              ) break;
            }

            const raw = slotStride === 4
              ? BigInt(dv.getUint32(bytePos, true))
              : dv.getBigUint64(bytePos, true);

            if (raw === 0n) {
              if (s >= minSlotCount) break;
              continue;
            }

            dec = decodePtr(raw, slotVa, encoding);
          }
          if (dec.isBind) {
            totalSlots++;
            cls.pushEagerMethod({
              fnVa: null,
              slotIndex: s,
              vtableVa,
              isPrimaryOwner: false,
              isPureVirtualBind: true,
            });
            continue;
          }

          if (!decoded && (!dec.va || !isCodeVa(dec.va))) {
            if (s >= minSlotCount) break;
            continue;
          }

          totalSlots++;
          cls.pushEagerMethod({
            fnVa: dec.va,
            slotIndex: s,
            vtableVa,
            isPrimaryOwner: false,
          });

          let list = fnCandidates.get(dec.va);
          if (!list) {
            list = [];
            fnCandidates.set(dec.va, list);
          }
          list.push({
            _tiId: cls._tiId,
            className: cls.className,
            rttiVa: cls.rttiVa,
            vtableVa,
            slotIndex: s,
            offsetToTop,
          });
        }
      }
    }
  }

  if (packed) {
    packed.flush();
    slotCount = fastState.slotCount;
    totalSlots += slotCount;
  }

  // Dense integer-indexed ancestor lists + Int32Array stamp tables (zero Map/Set allocations per function).
  const numTi = tiById.length;
  const ancCacheById = new Array(numTi);
  const ancVisitStamp = new Int32Array(numTi);
  const poolStamp = new Int32Array(numTi);
  const poolBestSlot = new Int32Array(numTi);
  const poolBestObj = fnCandidates.size > 0 ? new Array(numTi) : null;
  const stampBox = { ancStampSeq: 0, poolStampSeq: 0 };
  const uniqueOwnersScratch = new Int32Array(numTi);

  let sharedFunctions = 0;

  if (readSlots && fastState && slotCount) {
    indexSlots(fastState);
    htCount = fastState.htCount;
  }

  // Parallel TypedArrays storing resolved primary owner TiId & slotIndex for O(1) zero-GC Map lookup.
  const htPrimaryTi = htCount > 0 ? new Int32Array(htSize) : null;
  const htPrimarySlot = htCount > 0 ? new Int32Array(htSize) : null;
  const sharedByHIdx = htCount > 0 ? new Map() : null;

  // 1) Resolve fast chained_offset functions directly into TypedArrays (zero 50k BigInt/FastFuncLink allocs!).
  if (htCount > 0) {
    sharedFunctions += readSlots ? compactOwners(fastState,tiById,vtTiIdArr,vtOffArr,
      htPrimaryTi,htPrimarySlot,sharedByHIdx) : resolveFastHashTable(
      htSize,
      htKey,
      htHead,
      slotPack,
      slotNext,
      slotVtIdArr,
      slotIdxArr,
      vtTiIdArr,
      vtOffArr,
      htPrimaryTi,
      htPrimarySlot,
      sharedByHIdx,
      tiById,
      ancCacheById,
      ancVisitStamp,
      poolStamp,
      poolBestSlot,
      uniqueOwnersScratch,
      stampBox,
      sawCycleOrDepthCap,
    );
  }

  // Sync sharedCtx after potential buffer growth / rehash.
  sharedCtx.slotFnOff = slotFnOff;
  sharedCtx.slotPack = slotPack;
  sharedCtx.slotIdxArr = slotIdxArr;
  sharedCtx.slotVtIdArr = slotVtIdArr;
  sharedCtx.slotNext = slotNext;
  sharedCtx.htSize = htSize;
  sharedCtx.htKey = htKey;
  sharedCtx.htHead = htHead;
  sharedCtx.htCount = htCount;
  sharedCtx.htPrimaryTi = htPrimaryTi;
  sharedCtx.htPrimarySlot = htPrimarySlot;
  sharedCtx.sharedByHIdx = sharedByHIdx;

  // Tombstone value -1 in htKey distinguishes deleted/migrated slots from empty slot 0.
  const probeFastIdxOff = (off) => {
    if (sharedCtx.htCount === 0 || off <= 0) return -1;
    let hIdx = Math.imul(off >>> 2, 2654435761) & htMask;
    while (true) {
      const k = htKey[hIdx];
      if (k === off) return hIdx;
      if (k === 0) return -1;
      hIdx = (hIdx + 1) & htMask;
    }
  };
  const projected = readSlots && htCount ? projectSlots(htKey,imageBase,textLo,textHi) : null;
  sharedCtx.projected = projected;
  const probeFastIdx = projected ? key => projected.get(key) ?? -1 : (key) => {
    if (sharedCtx.htCount === 0 || typeof key !== 'bigint') return -1;
    // Zero-allocation exact 53-bit range check & offset (textHi <= MAX_SAFE_BASE < 2^53).
    const keyNum = Number(key);
    if (keyNum < textLoNum || keyNum >= textHiNum) return -1;
    return probeFastIdxOff(keyNum - imageBaseNum);
  };
  sharedCtx.probeFastIdxOff = probeFastIdxOff;
  sharedCtx.probeFastIdx = probeFastIdx;

  // Merge any fnVa present in BOTH fast (chained_offset) and slow (absolute/relative32) paths into fnCandidates.
  if (sharedCtx.htCount > 0 && fnCandidates.size > 0) {
    for (const [fnVa, slowOwners] of fnCandidates.entries()) {
      const hIdx = probeFastIdx(fnVa);
      if (hIdx < 0) continue;
      if (htPrimaryTi[hIdx] < 0) sharedFunctions = Math.max(0, sharedFunctions - 1);
      if (slotPack !== null) {
        for (let p = htHead[hIdx]; p >= 0;) {
          const p2 = p << 1;
          const meta = slotPack[p2 + 1];
          p = slotPack[p2];
          const vtId = meta >>> 16;
          const tiId = vtTiIdArr[vtId];
          const ti = tiById[tiId];
          slowOwners.push({
            _tiId: tiId,
            className: ti.className,
            rttiVa: ti.rttiVa,
            vtableVa: BigInt(vtVaNumArr[vtId]),
            slotIndex: meta & 0xffff,
            offsetToTop: vtOffArr[vtId],
          });
        }
      } else {
        for (let p = htHead[hIdx]; p >= 0; p = slotNext[p]) {
          const vtId = slotVtIdArr[p];
          const tiId = vtTiIdArr[vtId];
          const ti = tiById[tiId];
          slowOwners.push({
            _tiId: tiId,
            className: ti.className,
            rttiVa: ti.rttiVa,
            vtableVa: BigInt(vtVaNumArr[vtId]),
            slotIndex: slotIdxArr[p],
            offsetToTop: vtOffArr[vtId],
          });
        }
      }
      projected?.delete(fnVa);
      htKey[hIdx] = -1;
      sharedCtx.htCount--;
    }
  }

  const byFunction = sharedCtx.htCount > 0 ? new LazyRttiFunctionMap(sharedCtx) : new Map();
  sharedCtx.byFunction = byFunction;

  // 2) Resolve slow-path (non-chained_offset) functions.
  if (readSlots && fnCandidates.size) sharedFunctions += generalOwners(fnCandidates,tiById,byFunction,EMPTY_SHARED_OWNERS);
  else for (const [fnVa, rawOwners] of fnCandidates.entries()) {
    if (rawOwners.length === 1) {
      const only = rawOwners[0];
      byFunction.set(fnVa, {
        fnVa,
        primaryOwner: only.className,
        primaryRttiVa: only.rttiVa,
        slotIndex: only.slotIndex,
        isShared: false,
        sharedOwners: EMPTY_SHARED_OWNERS,
        allOwners: rawOwners,
      });
      continue;
    }

    let hasPrimaryVtable = false;
    for (let i = 0; i < rawOwners.length; i++) {
      if (rawOwners[i].offsetToTop === 0) {
        hasPrimaryVtable = true;
        break;
      }
    }

    const mark = ++stampBox.poolStampSeq;
    let uLen = 0;
    for (let i = 0; i < rawOwners.length; i++) {
      const item = rawOwners[i];
      if (hasPrimaryVtable && item.offsetToTop !== 0) continue;
      const id = item._tiId;
      if (poolStamp[id] !== mark) {
        poolStamp[id] = mark;
        poolBestObj[id] = item;
        uniqueOwnersScratch[uLen++] = id;
      } else if (item.slotIndex < poolBestObj[id].slotIndex) {
        poolBestObj[id] = item;
      }
    }

    if (uLen === 1) {
      const only = poolBestObj[uniqueOwnersScratch[0]];
      byFunction.set(fnVa, {
        fnVa,
        primaryOwner: only.className,
        primaryRttiVa: only.rttiVa,
        slotIndex: only.slotIndex,
        isShared: false,
        sharedOwners: EMPTY_SHARED_OWNERS,
        allOwners: rawOwners,
      });
      continue;
    }

    let minimalId = -1;
    let minimalCount = 0;
    for (let i = 0; i < uLen; i++) {
      const candId = uniqueOwnersScratch[i];
      let anc = ancCacheById[candId];
      if (anc === undefined) {
        anc = getAncestorIdsFast(candId, tiById, ancCacheById, ancVisitStamp, stampBox);
      }
      let hasAncestorInPool = false;
      for (let j = 0; j < anc.length; j++) {
        if (poolStamp[anc[j]] === mark) {
          hasAncestorInPool = true;
          break;
        }
      }
      if (!hasAncestorInPool) {
        minimalId = candId;
        minimalCount++;
        if (minimalCount > 1) break;
      }
    }

    let uniqueDominator = null;
    if (minimalCount === 1) {
      let dominatesAll = true;
      for (let i = 0; i < uLen; i++) {
        const otherId = uniqueOwnersScratch[i];
        if (otherId === minimalId) continue;
        let anc = ancCacheById[otherId];
        if (anc === undefined) {
          anc = getAncestorIdsFast(otherId, tiById, ancCacheById, ancVisitStamp, stampBox);
        }
        let found = false;
        for (let j = anc.length - 1; j >= 0; j--) {
          if (anc[j] === minimalId) {
            found = true;
            break;
          }
        }
        if (!found) {
          dominatesAll = false;
          break;
        }
      }
      if (dominatesAll) uniqueDominator = poolBestObj[minimalId];
    }

    if (uniqueDominator) {
      byFunction.set(fnVa, {
        fnVa,
        primaryOwner: uniqueDominator.className,
        primaryRttiVa: uniqueDominator.rttiVa,
        slotIndex: uniqueDominator.slotIndex,
        isShared: false,
        sharedOwners: EMPTY_SHARED_OWNERS,
        allOwners: rawOwners,
      });
    } else {
      const sharedSet = new Set();
      for (let i = 0; i < uLen; i++) sharedSet.add(poolBestObj[uniqueOwnersScratch[i]].className);
      const sharedOwners = Array.from(sharedSet).sort(compareLex);
      sharedFunctions++;
      byFunction.set(fnVa, {
        fnVa,
        primaryOwner: null,
        primaryRttiVa: null,
        slotIndex: poolBestObj[uniqueOwnersScratch[0]].slotIndex,
        isShared: true,
        sharedOwners,
        allOwners: rawOwners,
      });
    }
  }

  const classes = Array.from(byRttiVa.values());
  if (fnCandidates.size > 0) {
    for (let i = 0; i < classes.length; i++) {
      const cls = classes[i];
      const eager = cls._eagerMethods;
      if (!eager || eager.length === 0) continue;
      for (let j = 0; j < eager.length; j++) {
        const m = eager[j];
        if (m.fnVa == null) continue;
        const link = byFunction.get(m.fnVa);
        if (link && link.primaryRttiVa === cls.rttiVa) {
          m.isPrimaryOwner = true;
        }
      }
    }
  }

  const t1 = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

  return {
    classes,
    byFunction,
    byRttiVa,
    completeness: truncated ? 'partial' : 'complete',
    truncated,
    stats: {
      vtablesInput: vtableList.length,
      namedVtables,
      uniqueClasses: classes.length,
      totalSlots,
      linkedFunctions: byFunction.size,
      sharedFunctions,
      elapsedMs: Math.max(0, Number((t1 - t0).toFixed(2))),
    },
  };
}
