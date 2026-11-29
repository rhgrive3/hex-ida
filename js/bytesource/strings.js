import { asByteSource } from '../binary/source.js';

const TEXT_DECODERS = {
  utf8: new TextDecoder('utf-8', { ignoreBOM: true }),
  utf16le: new TextDecoder('utf-16le', { ignoreBOM: true }),
  utf16be: new TextDecoder('utf-16be', { ignoreBOM: true }),
};

const EMPTY_BYTES = new Uint8Array(0);
const HAS_NODE_BUFFER = typeof Buffer === 'function' && typeof Buffer.from === 'function';
// Max fileOffset such that fileOffset * 4 + 3 <= Number.MAX_SAFE_INTEGER.
const MAX_SAFE_OFFSET = 2251799813685247n;
const ENC_ID = { utf8: 0, utf16le: 1, utf16be: 2 };

// 256-byte LUT for UTF-8 byte classification:
// 0 = non-printable ASCII, 1 = printable ASCII (0x09 or 0x20..0x7e), 2 = non-ASCII (>= 0x80)
const UTF8_CLASS = new Uint8Array(256);
UTF8_CLASS[9] = 1;
for (let c = 0x20; c <= 0x7e; c++) UTF8_CLASS[c] = 1;
for (let c = 0x80; c <= 0xff; c++) UTF8_CLASS[c] = 2;

function printableCodePoint(cp) {
  if (cp === 9) return true;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return false;
  if (cp >= 0xd800 && cp <= 0xdfff) return false;
  return cp <= 0x10ffff;
}

function utf8AtPacked(bytes, p, end = bytes.length) {
  const b0 = bytes[p];
  if (b0 < 0x80) return (b0 << 3) | 1;
  let n;
  let min;
  let cp;
  if (b0 >= 0xc2 && b0 <= 0xdf) { n = 2; min = 0x80; cp = b0 & 0x1f; }
  else if (b0 >= 0xe0 && b0 <= 0xef) { n = 3; min = 0x800; cp = b0 & 0x0f; }
  else if (b0 >= 0xf0 && b0 <= 0xf4) { n = 4; min = 0x10000; cp = b0 & 0x07; }
  else return -1;
  if (p + n > end) return -1;
  for (let i = 1; i < n; i++) {
    const b = bytes[p + i];
    if ((b & 0xc0) !== 0x80) return -1;
    cp = (cp << 6) | (b & 0x3f);
  }
  if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return -1;
  return (cp << 3) | n;
}

function incompleteUtf8Prefix(bytes, p, end = bytes.length) {
  const b0 = bytes[p];
  let n = 0;
  if (b0 >= 0xc2 && b0 <= 0xdf) n = 2;
  else if (b0 >= 0xe0 && b0 <= 0xef) n = 3;
  else if (b0 >= 0xf0 && b0 <= 0xf4) n = 4;
  if (!n || p + n <= end) return false;
  for (let i = p + 1; i < end; i++) {
    if ((bytes[i] & 0xc0) !== 0x80) return false;
  }
  return true;
}

function incompleteUtf16Prefix(bytes, p, end = bytes.length, be = false) {
  if (p >= end) return false;
  if (p + 2 > end) return true;
  const unit = be ? (bytes[p] << 8) | bytes[p + 1] : bytes[p] | (bytes[p + 1] << 8);
  return unit >= 0xd800 && unit <= 0xdbff && p + 4 > end;
}

function finiteNumberOption(value, fallback, { zeroUsesDefault = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (zeroUsesDefault && value === 0) return fallback;
  return value;
}

function createOffsetToAddressResolver(image) {
  let runLo = 0n;
  let runHi = -1n;
  let vaDelta = 0n;
  const hasLookups = typeof image?._virtualMappingAt === 'function';
  return (fileOffset) => {
    if (fileOffset >= runLo && fileOffset < runHi) {
      return fileOffset + vaDelta;
    }
    const addr = image.offsetToAddress(fileOffset);
    if (addr == null || !hasLookups) return addr;
    const lookups = image._mappingLookups;
    const offLookup = lookups?.offsets;
    const vRuns = lookups?.virtual?.runs;
    if (offLookup && vRuns && vRuns.starts.length >= 2) {
      const starts = offLookup.starts;
      const items = offLookup.items;
      const prefixEnds = offLookup.prefixEnds;
      let lo = 0;
      let hi = starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (starts[mid] <= fileOffset) lo = mid + 1;
        else hi = mid;
      }
      const candHi = lo;
      if (candHi > 0) {
        let wLo = 0;
        let wHi = candHi;
        while (wLo < wHi) {
          const mid = (wLo + wHi) >>> 1;
          if (prefixEnds[mid] <= fileOffset) wLo = mid + 1;
          else wHi = mid;
        }
        if (wLo === candHi - 1) {
          const cand = items[wLo];
          if (cand && fileOffset >= cand.start && fileOffset < cand.end) {
            const m = cand.mapping;
            if (m.address + (fileOffset - m.fileOffset) === addr) {
              const vStarts = vRuns.starts;
              let vlo = 0;
              let vhi = vStarts.length;
              while (vlo < vhi) {
                const mid = (vlo + vhi) >>> 1;
                if (vStarts[mid] <= addr) vlo = mid + 1;
                else vhi = mid;
              }
              if (vlo > 0 && vlo < vStarts.length) {
                const vRunStart = vStarts[vlo - 1];
                const vRunEnd = vStarts[vlo];
                const owner = vRuns.owners[vlo - 1];
                if (owner) {
                  const ownerDelta = addr - owner.address;
                  const ownerFileSize = owner.fileSize ?? 0n;
                  if (ownerDelta < ownerFileSize && owner.fileOffset + ownerDelta === fileOffset) {
                    let safeEnd = cand.end;
                    if (candHi < starts.length && starts[candHi] < safeEnd) safeEnd = starts[candHi];
                    const vRunFileEnd = fileOffset + (vRunEnd - addr);
                    if (vRunFileEnd < safeEnd) safeEnd = vRunFileEnd;
                    const ownerFileEnd = fileOffset + (ownerFileSize - ownerDelta);
                    if (ownerFileEnd < safeEnd) safeEnd = ownerFileEnd;

                    let safeStart = fileOffset;
                    if (wLo === 0 || prefixEnds[wLo - 1] <= cand.start) {
                      const vRunFileStart = fileOffset - (addr - vRunStart);
                      safeStart = cand.start > vRunFileStart ? cand.start : vRunFileStart;
                    }
                    if (safeStart < safeEnd) {
                      runLo = safeStart;
                      runHi = safeEnd;
                      vaDelta = addr - fileOffset;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    return addr;
  };
}

export async function scanSourceStrings(image, input, opts = {}) {
  const source = asByteSource(input);
  const min = Math.max(2, finiteNumberOption(opts.minLength, 4, { zeroUsesDefault: true }));
  const max = Math.max(min, Math.min(64 * 1024, finiteNumberOption(opts.maxLength, 4096, { zeroUsesDefault: true })));
  const rawLimit = finiteNumberOption(opts.limit, 200_000);
  const limit = Math.max(1, Math.min(1_000_000, Math.floor(rawLimit)));
  const utf16Encodings = chooseUtf16Encodings(image, opts.utf16);
  const includeExecutable = opts.includeExecutable === true;
  const chunkSize = Math.floor(Math.min(source.maxReadLength, Math.max(64 * 1024, finiteNumberOption(opts.chunkSize, 256 * 1024, { zeroUsesDefault: true }))));
  const ranges = mappedRanges(image, source.size, includeExecutable);
  const out = [];
  const seen = new Set();
  const resolveAddr = createOffsetToAddressResolver(image);
  let capped = false;
  let workBuf = EMPTY_BYTES;
  const combineWithCarry = (carry, block) => {
    if (!carry.length) return block;
    const needed = carry.length + block.length;
    if (workBuf.length < needed) {
      workBuf = new Uint8Array((needed + 3) & ~3);
    }
    workBuf.set(carry, 0);
    workBuf.set(block, carry.length);
    return workBuf.subarray(0, needed);
  };

  for (const range of ranges) {
    let offset = range.start;
    let utf8Carry = EMPTY_BYTES;
    const utf16Carries = new Map(utf16Encodings.map((enc) => [enc, EMPTY_BYTES]));

    while (offset < range.end && !capped) {
      if (opts.signal?.aborted) return { results: out, cancelled: true, capped: false };
      const remaining = range.end - offset;
      const length = Number(remaining < BigInt(chunkSize) ? remaining : BigInt(chunkSize));
      let block;
      try { block = await source.readExactly(offset, length, { signal: opts.signal }); }
      catch (error) {
        if (opts.signal?.aborted || error?.name === 'AbortError' || error?.code === 'BYTE_SOURCE_CANCELLED') return { results: out, cancelled: true, capped: false };
        throw error;
      }
      const isFinalBlock = offset + BigInt(block.length) >= range.end || !block.length;

      const utf8Bytes = combineWithCarry(utf8Carry, block);
      const utf8Base = offset - BigInt(utf8Carry.length);
      const utf8Res = scanUtf8(resolveAddr, utf8Bytes, utf8Base, range, min, max, out, seen, limit, isFinalBlock);
      if (utf8Res.capped) {
        capped = true;
        break;
      }
      utf8Carry = utf8Res.unfinishedStart < utf8Bytes.length ? utf8Bytes.slice(utf8Res.unfinishedStart) : EMPTY_BYTES;

      for (const encoding of utf16Encodings) {
        const carry = utf16Carries.get(encoding);
        const utf16Bytes = combineWithCarry(carry, block);
        const utf16Base = offset - BigInt(carry.length);
        const utf16Res = scanUtf16(resolveAddr, utf16Bytes, utf16Base, range, min, max, out, seen, limit, encoding, isFinalBlock);
        if (utf16Res.capped) {
          capped = true;
          break;
        }
        utf16Carries.set(encoding, utf16Res.unfinishedStart < utf16Bytes.length ? utf16Bytes.slice(utf16Res.unfinishedStart) : EMPTY_BYTES);
      }
      if (capped) break;

      offset += BigInt(block.length);
      if (typeof opts.onProgress === 'function') opts.onProgress({ done: offset - range.start, total: range.end - range.start, strings: out.length, section: range.section });
      if (!block.length) break;
    }
    if (capped) break;
  }
  return { results: out, cancelled: false, capped };
}

function normalizeRange(item, sourceSize) {
  const size = BigInt(item.fileSize ?? 0);
  const start = BigInt(item.fileOffset ?? 0);
  if (size <= 0n || start < 0n || start >= sourceSize) return null;
  const bounded = size > sourceSize - start ? sourceSize - start : size;
  return bounded > 0n ? { start, end: start + bounded } : null;
}

function mergeCoverage(ranges) {
  const sorted = ranges.map((range) => ({ ...range })).sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0);
  const out = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (!last || range.start > last.end) out.push(range);
    else if (range.end > last.end) last.end = range.end;
  }
  return out;
}

function subtractCoverage(range, coverage) {
  const out = [];
  let cursor = range.start;
  for (const covered of coverage) {
    if (covered.end <= cursor) continue;
    if (covered.start >= range.end) break;
    if (covered.start > cursor) out.push({ start: cursor, end: covered.start < range.end ? covered.start : range.end });
    if (covered.end > cursor) cursor = covered.end < range.end ? covered.end : range.end;
    if (cursor >= range.end) break;
  }
  if (cursor < range.end) out.push({ start: cursor, end: range.end });
  return out;
}

// #8736: one scan range per eligible mapping made N sections aliasing the same bytes
// issue N independent chunked reads over one physical range, so a counting ByteSource
// observed O(sections) traffic (gigabytes of logical reads for a megabyte file) while the
// result cap could never be reached because `seen` only suppressed duplicate results after
// the work was done. The eligible domain is a union now: each byte is claimed by the first
// mapping that covers it in the previous scan order (start, then end, then enumeration
// rank), so attribution stays deterministic and every eligible byte is read at most once.
function unionizeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => (
    a.start < b.start ? -1 : a.start > b.start ? 1
      : (a.end - a.start) < (b.end - b.start) ? -1 : (a.end - a.start) > (b.end - b.start) ? 1
        : a.rank - b.rank
  ));
  const out = [];
  const claimed = [];
  let cursor = 0;
  for (const range of sorted) {
    let pos = range.start;
    while (cursor < claimed.length && claimed[cursor].end <= pos) cursor++;
    for (let i = cursor; i < claimed.length && claimed[i].start < range.end; i++) {
      const covered = claimed[i];
      if (covered.start > pos) out.push({ start: pos, end: covered.start, section: range.section });
      if (covered.end > pos) pos = covered.end;
    }
    if (pos < range.end) out.push({ start: pos, end: range.end, section: range.section });
    const last = claimed[claimed.length - 1];
    if (last && range.start <= last.end) { if (range.end > last.end) last.end = range.end; }
    else claimed.push({ start: range.start, end: range.end });
  }
  return out;
}

function mappedRanges(image, sourceSize, includeExecutable) {
  const sections = Array.isArray(image.sections) ? image.sections : [];
  const segments = Array.isArray(image.segments) ? image.segments : [];
  if (!sections.length && !segments.length) return [{ start: 0n, end: sourceSize, section: null }];

  const sectionRanges = sections.map((item) => ({ item, range: normalizeRange(item, sourceSize) })).filter(({ range }) => range);
  const sectionCoverage = mergeCoverage(sectionRanges.map(({ range }) => range));
  const candidates = [];
  let rank = 0;

  for (const { item, range } of sectionRanges) {
    if (!includeExecutable && item.perms?.execute) continue;
    candidates.push({ start: range.start, end: range.end, section: item.name || null, rank: rank++ });
  }
  for (const item of segments) {
    if (!includeExecutable && item.perms?.execute) continue;
    const range = normalizeRange(item, sourceSize);
    if (!range) continue;
    // #3766: a segment only contributes the file bytes no section already covers.
    for (const gap of subtractCoverage(range, sectionCoverage)) {
      candidates.push({ start: gap.start, end: gap.end, section: null, rank: rank++ });
    }
  }

  const ranges = unionizeRanges(candidates);
  ranges.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0);
  return ranges;
}

function scanUtf8(resolveAddr, bytes, base, range, min, max, out, seen, limit, isFinalBlock) {
  const len = bytes.length;
  const hasMoreInRange = !isFinalBlock && (base + BigInt(len) < range.end);
  const useNumKey = base >= 0n && base + BigInt(len) <= MAX_SAFE_OFFSET;
  const baseNum = useNumKey ? Number(base) : 0;
  const u32 = (bytes.byteOffset & 3) === 0 && len >= 4
    ? new Uint32Array(bytes.buffer, bytes.byteOffset, len >>> 2)
    : null;
  const nodeBuf = HAS_NODE_BUFFER ? Buffer.from(bytes.buffer, bytes.byteOffset, len) : null;
  let unfinishedStart = len;
  for (let p = 0; p < len;) {
    let cls = UTF8_CLASS[bytes[p]];
    if (cls === 0) {
      p++;
      if (u32 !== null) {
        while (p < len && (p & 3) !== 0 && UTF8_CLASS[bytes[p]] === 0) p++;
        while (p + 4 <= len && u32[p >>> 2] === 0) p += 4;
      }
      while (p + 4 <= len) {
        if (UTF8_CLASS[bytes[p]] !== 0) break;
        if (UTF8_CLASS[bytes[p + 1]] !== 0) { p += 1; break; }
        if (UTF8_CLASS[bytes[p + 2]] !== 0) { p += 2; break; }
        if (UTF8_CLASS[bytes[p + 3]] !== 0) { p += 3; break; }
        p += 4;
      }
      while (p < len && UTF8_CLASS[bytes[p]] === 0) p++;
      if (p >= len) break;
      cls = UTF8_CLASS[bytes[p]];
    }
    let isAscii = true;
    const start = p;
    let q = p;
    let chars = 0;
    if (cls === 2) {
      const first = utf8AtPacked(bytes, p, len);
      if (first < 0 || !printableCodePoint(first >>> 3)) {
        if (hasMoreInRange && first < 0 && incompleteUtf8Prefix(bytes, p, len)) {
          unfinishedStart = p;
          break;
        }
        p++;
        continue;
      }
      isAscii = false;
      q = p + (first & 7);
      chars = 1;
    } else {
      q = p + 1;
      chars = 1;
    }
    while (q < len && chars < max) {
      const c = UTF8_CLASS[bytes[q]];
      if (c === 1) {
        q++;
        chars++;
      } else if (c === 0) {
        break;
      } else {
        const x = utf8AtPacked(bytes, q, len);
        if (x < 0 || !printableCodePoint(x >>> 3)) break;
        isAscii = false;
        q += x & 7;
        chars++;
      }
    }
    if (hasMoreInRange && chars < max && (q === len || incompleteUtf8Prefix(bytes, q, len))) {
      unfinishedStart = start;
      break;
    }
    if (chars >= min) {
      const res = tryEmit(resolveAddr, bytes, nodeBuf, base, baseNum, useNumKey, start, q - start, 'utf8', 0, isAscii, range, out, seen, limit);
      if (res === -1) return { unfinishedStart: len, capped: true };
    }
    p = chars >= max ? q : Math.max(q + (q < len ? 1 : 0), p + 1);
  }
  return { unfinishedStart, capped: false };
}

function chooseUtf16Encodings(image, option) {
  if (option === false) return [];
  if (option === 'be' || option === 'utf16be' || option === 'utf-16be') return ['utf16be'];
  if (option === 'le' || option === 'utf16le' || option === 'utf-16le') return ['utf16le'];
  if (option === 'both') return ['utf16le', 'utf16be'];
  return [image?.endian === 'big' ? 'utf16be' : 'utf16le'];
}

function scanUtf16(resolveAddr, bytes, base, range, min, max, out, seen, limit, encoding, isFinalBlock) {
  const be = encoding === 'utf16be';
  const encId = ENC_ID[encoding] ?? 1;
  const len = bytes.length;
  const hasMoreInRange = !isFinalBlock && (base + BigInt(len) < range.end);
  const useNumKey = base >= 0n && base + BigInt(len) <= MAX_SAFE_OFFSET;
  const baseNum = useNumKey ? Number(base) : 0;
  const rangeStartNum = useNumKey ? Number(range.start) : 0;
  const rangeEndNum = useNumKey ? Number(range.end) : 0;
  const maxCollect = Number.isFinite(limit) ? Math.max(0, limit - out.length + 1) : Infinity;
  const u32 = (bytes.byteOffset & 3) === 0 && len >= 4
    ? new Uint32Array(bytes.buffer, bytes.byteOffset, len >>> 2)
    : null;

  const scanParity = (parity, skipSpans) => {
    const candidates = [];
    const spans = [];
    let unfinishedStart = len;
    let eligibleCount = 0;
    let spanIdx = 0;

    for (let p = parity; p < len;) {
      if (skipSpans && skipSpans.length) {
        while (spanIdx < skipSpans.length && skipSpans[spanIdx].end <= p) spanIdx++;
        if (spanIdx < skipSpans.length && p >= skipSpans[spanIdx].start && p < skipSpans[spanIdx].end) {
          const spanEnd = skipSpans[spanIdx].end;
          p = (spanEnd & 1) === parity ? spanEnd : spanEnd + 1;
          continue;
        }
      }

      // Fast zero skip for both parities
      if (parity === 0) {
        if (u32 !== null && (p & 3) === 0 && p + 4 <= len && u32[p >>> 2] === 0) {
          p += 4;
          continue;
        }
      } else if (p + 4 <= len && bytes[p] === 0 && bytes[p + 1] === 0 && bytes[p + 2] === 0 && bytes[p + 3] === 0) {
        p += 4;
        continue;
      }

      if (p + 2 > len) {
        if (hasMoreInRange) unfinishedStart = p;
        break;
      }
      const unit0 = be ? (bytes[p] << 8) | bytes[p + 1] : bytes[p] | (bytes[p + 1] << 8);
      let step0 = 2;
      let ascii0 = 0;
      if (unit0 <= 0x7e) {
        if (unit0 < 0x20 && unit0 !== 9) { p += 2; continue; }
        ascii0 = 1;
      } else if (unit0 <= 0x9f) {
        p += 2;
        continue;
      } else if (unit0 >= 0xd800 && unit0 <= 0xdfff) {
        if (unit0 <= 0xdbff) {
          if (p + 4 > len) {
            if (hasMoreInRange) unfinishedStart = p;
            break;
          }
          const lo0 = be ? (bytes[p + 2] << 8) | bytes[p + 3] : bytes[p + 2] | (bytes[p + 3] << 8);
          if (lo0 < 0xdc00 || lo0 > 0xdfff) { p += 2; continue; }
          step0 = 4;
        } else {
          p += 2;
          continue;
        }
      }

      const start = p;
      let q = p + step0;
      let chars = 1;
      let asciiCount = ascii0;
      while (q < len && chars < max) {
        if (q + 2 > len) break;
        const unit = be ? (bytes[q] << 8) | bytes[q + 1] : bytes[q] | (bytes[q + 1] << 8);
        if (unit <= 0x7e) {
          if (unit < 0x20 && unit !== 9) break;
          asciiCount++;
          q += 2;
          chars++;
        } else if (unit <= 0x9f) {
          break;
        } else if (unit >= 0xd800 && unit <= 0xdfff) {
          if (unit > 0xdbff || q + 4 > len) break;
          const lo = be ? (bytes[q + 2] << 8) | bytes[q + 3] : bytes[q + 2] | (bytes[q + 3] << 8);
          if (lo < 0xdc00 || lo > 0xdfff) break;
          q += 4;
          chars++;
        } else {
          q += 2;
          chars++;
        }
      }
      if (hasMoreInRange && chars < max && (q === len || incompleteUtf16Prefix(bytes, q, len, be))) {
        unfinishedStart = start;
        break;
      }
      if (chars >= min) {
        candidates.push({ start, end: q, asciiCount });
        let inRange;
        let seenKey;
        if (useNumKey) {
          const foNum = baseNum + start;
          inRange = foNum >= rangeStartNum && foNum < rangeEndNum;
          seenKey = foNum * 4 + encId;
        } else {
          const fileOffset = base + BigInt(start);
          inRange = fileOffset >= range.start && fileOffset < range.end;
          seenKey = `${fileOffset}:${encoding}`;
        }
        if (inRange) {
          if (!skipSpans && asciiCount > 0) spans.push({ start, end: q });
          if (!seen.has(seenKey)) {
            eligibleCount++;
            if (eligibleCount >= maxCollect) break;
          }
        }
      }
      p = chars >= max ? q : Math.max(q + (q < len ? 2 : 0), p + 2);
      if ((p & 1) !== parity) p += 1;
    }

    return { candidates, spans, unfinishedStart };
  };

  const p0 = scanParity(0, null);
  const p1 = scanParity(1, p0.spans);

  const merged = p0.candidates.length === 0 ? p1.candidates
    : p1.candidates.length === 0 ? p0.candidates
      : p0.candidates.concat(p1.candidates).sort((a, b) => a.start - b.start || b.end - a.end);

  const emitCutoff = Math.min(p0.unfinishedStart, p1.unfinishedStart);
  let lastEmittedEnd = 0;
  let deferredStart = len;
  for (let i = 0; i < merged.length; i++) {
    const cand = merged[i];
    if (cand.start >= emitCutoff) {
      if (cand.start < deferredStart) deferredStart = cand.start;
      break;
    }
    if (cand.end > emitCutoff) {
      if (cand.start < deferredStart) deferredStart = cand.start;
      continue;
    }
    if (cand.start < lastEmittedEnd) continue;
    // Avoid letting a 1-byte-shifted NUL-prefixed non-ASCII shadow eclipse a true overlapping ASCII UTF-16 string.
    if (cand.asciiCount === 0 && i + 1 < merged.length) {
      const next = merged[i + 1];
      if (next.start < cand.end && next.asciiCount > 0) continue;
    }
    let inRange;
    let seenKey;
    if (useNumKey) {
      const foNum = baseNum + cand.start;
      inRange = foNum >= rangeStartNum && foNum < rangeEndNum;
      seenKey = foNum * 4 + encId;
    } else {
      const fileOffset = base + BigInt(cand.start);
      inRange = fileOffset >= range.start && fileOffset < range.end;
      seenKey = `${fileOffset}:${encoding}`;
    }
    const alreadySeen = inRange && seen.has(seenKey);
    const res = tryEmit(resolveAddr, bytes, null, base, baseNum, useNumKey, cand.start, cand.end - cand.start, encoding, encId, false, range, out, seen, limit);
    if (res === -1) return { unfinishedStart: len, capped: true };
    if (res === 1 || alreadySeen) {
      if (cand.end > lastEmittedEnd) lastEmittedEnd = cand.end;
    }
  }

  let unfinishedStart = len;
  if (p0.unfinishedStart < len && p0.unfinishedStart >= lastEmittedEnd && p0.unfinishedStart < unfinishedStart) {
    unfinishedStart = p0.unfinishedStart;
  }
  if (p1.unfinishedStart < len && p1.unfinishedStart >= lastEmittedEnd && p1.unfinishedStart < unfinishedStart) {
    unfinishedStart = p1.unfinishedStart;
  }
  if (deferredStart < len && deferredStart >= lastEmittedEnd && deferredStart < unfinishedStart) {
    unfinishedStart = deferredStart;
  }
  if (emitCutoff < len && unfinishedStart === len && lastEmittedEnd < len) {
    unfinishedStart = Math.max(emitCutoff, lastEmittedEnd);
  }
  return { unfinishedStart, capped: false };
}

// Returns: 1 = emitted, 0 = skipped (out of range or already seen), -1 = capped
function tryEmit(resolveAddr, bytes, nodeBuf, base, baseNum, useNumKey, localStart, byteLength, encoding, encId, isAscii, range, out, seen, limit) {
  let fileOffset;
  let key;
  if (useNumKey) {
    const foNum = baseNum + localStart;
    fileOffset = BigInt(foNum);
    if (fileOffset < range.start || fileOffset >= range.end) return 0;
    key = foNum * 4 + encId;
  } else {
    fileOffset = base + BigInt(localStart);
    if (fileOffset < range.start || fileOffset >= range.end) return 0;
    key = `${fileOffset}:${encoding}`;
  }
  if (seen.has(key)) return 0;
  if (out.length >= limit) return -1;
  seen.add(key);
  let text;
  if (isAscii && encoding === 'utf8') {
    if (nodeBuf !== null) {
      text = nodeBuf.toString('latin1', localStart, localStart + byteLength);
    } else if (byteLength <= 16) {
      text = '';
      const end = localStart + byteLength;
      for (let i = localStart; i < end; i++) text += String.fromCharCode(bytes[i]);
    } else {
      const raw = bytes.subarray(localStart, localStart + byteLength);
      try { text = TEXT_DECODERS.utf8.decode(raw); }
      catch { text = ''; }
    }
  } else {
    const raw = bytes.subarray(localStart, localStart + byteLength);
    try { text = (TEXT_DECODERS[encoding] || TEXT_DECODERS.utf8).decode(raw); }
    catch { text = ''; }
  }
  out.push({ text, encoding, fileOffset, address: resolveAddr(fileOffset), byteLength, section: range.section });
  return 1;
}
