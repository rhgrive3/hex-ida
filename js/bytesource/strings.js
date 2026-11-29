import { asByteSource } from '../binary/source.js';

const TEXT_DECODERS = {
  utf8: new TextDecoder('utf-8', { ignoreBOM: true }),
  utf16le: new TextDecoder('utf-16le', { ignoreBOM: true }),
  utf16be: new TextDecoder('utf-16be', { ignoreBOM: true }),
};

const EMPTY_BYTES = new Uint8Array(0);
const HAS_NODE_BUFFER = typeof Buffer === 'function' && typeof Buffer.from === 'function';
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const MAX_SAFE_OFFSET = 2251799813685247n;

// 256-byte LUT for UTF-8 byte classification:
// 0 = cannot start or continue a printable UTF-8 char (0x00..0x08, 0x0a..0x1f, 0x7f..0xc1, 0xf5..0xff)
// 1 = printable ASCII (0x09 or 0x20..0x7e)
// 2 = valid UTF-8 multi-byte lead byte (0xc2..0xf4)
const UTF8_CLASS = new Uint8Array(256);
UTF8_CLASS[9] = 1;
for (let c = 0x20; c <= 0x7e; c++) UTF8_CLASS[c] = 1;
for (let c = 0xc2; c <= 0xf4; c++) UTF8_CLASS[c] = 2;

// 256-byte LUT for UTF-16 code units < 0x100:
// 0 = non-printable (0x00..0x08, 0x0a..0x1f, 0x7f..0x9f)
// 1 = printable ASCII (0x09 or 0x20..0x7e)
// 2 = printable Latin-1 non-ASCII (0xa0..0xff)
const UTF16_LOW_CLASS = new Uint8Array(256);
UTF16_LOW_CLASS[9] = 1;
for (let c = 0x20; c <= 0x7e; c++) UTF16_LOW_CLASS[c] = 1;
for (let c = 0xa0; c <= 0xff; c++) UTF16_LOW_CLASS[c] = 2;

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

function createU32Scratch(initialCap) {
  return { data: new Uint32Array(initialCap), len: 0 };
}

function ensureScratchCap(scratch, needed) {
  let cap = scratch.data.length;
  if (needed <= cap) return scratch.data;
  while (cap < needed) cap <<= 1;
  const next = new Uint32Array(cap);
  next.set(scratch.data.subarray(0, scratch.len));
  scratch.data = next;
  return next;
}

function toNodeBuffer(bytes) {
  if (!HAS_NODE_BUFFER) return null;
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeFallback(bytes, start, end, encoding, isAscii) {
  if (isAscii && encoding === 'utf8' && end - start <= 16) {
    let text = '';
    for (let i = start; i < end; i++) text += String.fromCharCode(bytes[i]);
    return text;
  }
  const raw = bytes.subarray(start, end);
  try { return (TEXT_DECODERS[encoding] || TEXT_DECODERS.utf8).decode(raw); }
  catch { return ''; }
}

function decodeAsciiFast(bytes, nodeBuf, start, end) {
  const n = end - start;
  if (n === 4) return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]);
  if (n === 5) return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4]);
  if (n === 6) return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4], bytes[start + 5]);
  if (n === 7) return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4], bytes[start + 5], bytes[start + 6]);
  if (n === 8) return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4], bytes[start + 5], bytes[start + 6], bytes[start + 7]);
  if (nodeBuf !== null) return nodeBuf.toString('latin1', start, end);
  return decodeFallback(bytes, start, end, 'utf8', true);
}

function decodeUtf16leFast(bytes, nodeBuf, start, end) {
  const n = end - start;
  if (n === 8) {
    return String.fromCharCode(
      bytes[start] | (bytes[start + 1] << 8),
      bytes[start + 2] | (bytes[start + 3] << 8),
      bytes[start + 4] | (bytes[start + 5] << 8),
      bytes[start + 6] | (bytes[start + 7] << 8),
    );
  }
  if (n === 10) {
    return String.fromCharCode(
      bytes[start] | (bytes[start + 1] << 8),
      bytes[start + 2] | (bytes[start + 3] << 8),
      bytes[start + 4] | (bytes[start + 5] << 8),
      bytes[start + 6] | (bytes[start + 7] << 8),
      bytes[start + 8] | (bytes[start + 9] << 8),
    );
  }
  if (n === 12) {
    return String.fromCharCode(
      bytes[start] | (bytes[start + 1] << 8),
      bytes[start + 2] | (bytes[start + 3] << 8),
      bytes[start + 4] | (bytes[start + 5] << 8),
      bytes[start + 6] | (bytes[start + 7] << 8),
      bytes[start + 8] | (bytes[start + 9] << 8),
      bytes[start + 10] | (bytes[start + 11] << 8),
    );
  }
  if (nodeBuf !== null) return nodeBuf.toString('utf16le', start, end);
  return decodeFallback(bytes, start, end, 'utf16le', false);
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
  const resolveAddr = createOffsetToAddressResolver(image);
  const utf16Scratch = utf16Encodings.length > 0
    ? {
        p0Cands: createU32Scratch(4096 * 3),
        p1Cands: createU32Scratch(4096 * 3),
        p0Spans: createU32Scratch(1024 * 2),
      }
    : null;
  const lastUtf16Offset = new Map(utf16Encodings.map((enc) => [enc, -1n]));
  let lastUtf8Offset = -1n;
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
      const blockNodeBuf = toNodeBuffer(block);

      const utf8Bytes = combineWithCarry(utf8Carry, block);
      const utf8NodeBuf = utf8Bytes === block ? blockNodeBuf : toNodeBuffer(utf8Bytes);
      const utf8Base = offset - BigInt(utf8Carry.length);
      const utf8Res = scanUtf8(resolveAddr, utf8Bytes, utf8NodeBuf, utf8Base, range, min, max, out, lastUtf8Offset, limit, isFinalBlock);
      lastUtf8Offset = utf8Res.lastOffset;
      if (utf8Res.capped) {
        capped = true;
        break;
      }
      utf8Carry = utf8Res.unfinishedStart < utf8Bytes.length ? utf8Bytes.slice(utf8Res.unfinishedStart) : EMPTY_BYTES;

      for (const encoding of utf16Encodings) {
        const carry = utf16Carries.get(encoding);
        const utf16Bytes = combineWithCarry(carry, block);
        const utf16NodeBuf = utf16Bytes === block ? blockNodeBuf : toNodeBuffer(utf16Bytes);
        const utf16Base = offset - BigInt(carry.length);
        const utf16Res = scanUtf16(resolveAddr, utf16Bytes, utf16NodeBuf, utf16Base, range, min, max, out, lastUtf16Offset.get(encoding), limit, encoding, isFinalBlock, utf16Scratch);
        lastUtf16Offset.set(encoding, utf16Res.lastOffset);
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

function scanUtf8MultiByteTail(bytes, q, len, max, chars, state) {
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
      state.isAscii = false;
      q += x & 7;
      chars++;
    }
  }
  state.q = q;
  state.chars = chars;
}

function emitBigIntOffset(resolveAddr, bytes, nodeBuf, base, start, end, encoding, isAscii, range, out, lastOffset, limit) {
  const fileOffset = base + BigInt(start);
  if (fileOffset < range.start || fileOffset >= range.end) return { status: 0, lastOffset };
  if (fileOffset <= lastOffset) return { status: 2, lastOffset };
  if (out.length >= limit) return { status: -1, lastOffset };
  const text = nodeBuf !== null && encoding !== 'utf16be'
    ? nodeBuf.toString(encoding === 'utf16le' ? 'utf16le' : (isAscii ? 'latin1' : 'utf8'), start, end)
    : decodeFallback(bytes, start, end, encoding, isAscii);
  out.push({ text, encoding, fileOffset, address: resolveAddr(fileOffset), byteLength: end - start, section: range.section });
  return { status: 1, lastOffset: fileOffset };
}

function scanUtf8(resolveAddr, bytes, nodeBuf, base, range, min, max, out, lastOffset, limit, isFinalBlock) {
  const len = bytes.length;
  const hasMoreInRange = !isFinalBlock && (base + BigInt(len) < range.end);
  const useNumKey = base >= 0n && base + BigInt(len) <= MAX_SAFE_OFFSET;
  const baseNum = useNumKey ? Number(base) : 0;
  const rangeStartNum = useNumKey ? Number(range.start) : 0;
  const rangeEndNum = useNumKey ? Number(range.end) : 0;
  let lastNum = useNumKey ? (lastOffset >= 0n ? Number(lastOffset) : -1) : -1;
  const section = range.section;
  const alignPad = (4 - (bytes.byteOffset & 3)) & 3;
  const u32 = len - alignPad >= 4
    ? new Uint32Array(bytes.buffer, bytes.byteOffset + alignPad, (len - alignPad) >>> 2)
    : null;
  const u32End = u32 !== null ? alignPad + (u32.length << 2) : 0;
  const wEnd = u32 !== null ? u32.length : 0;
  const tailState = { q: 0, chars: 0, isAscii: true };
  let unfinishedStart = len;

  for (let p = 0; p < len;) {
    let cls = UTF8_CLASS[bytes[p]];
    if (cls === 0) {
      p++;
      if (u32 !== null) {
        while (p < len) {
          const b = bytes[p];
          if (UTF8_CLASS[b] !== 0) break;
          if (b === 0 && p + 4 <= u32End && ((p - alignPad) & 3) === 0) {
            let wi = (p - alignPad) >>> 2;
            if (u32[wi] === 0) {
              wi++;
              while (wi < wEnd && u32[wi] === 0) wi++;
              p = alignPad + (wi << 2);
              continue;
            }
          }
          p++;
        }
      } else {
        while (p < len && UTF8_CLASS[bytes[p]] === 0) p++;
      }
      if (p >= len) break;
      cls = UTF8_CLASS[bytes[p]];
    }

    const start = p;
    if (cls === 1) {
      let q = p + 1;
      const asciiLimit = len < start + max ? len : start + max;
      while (q < asciiLimit && UTF8_CLASS[bytes[q]] === 1) q++;
      const chars = q - start;
      if (q < len && UTF8_CLASS[bytes[q]] === 0) {
        if (chars >= min) {
          if (useNumKey) {
            const foNum = baseNum + start;
            if (foNum >= rangeStartNum && foNum < rangeEndNum && foNum > lastNum) {
              if (out.length >= limit) return { unfinishedStart: len, capped: true, lastOffset: BigInt(lastNum) };
              lastNum = foNum;
              const fileOffset = BigInt(foNum);
              const text = decodeAsciiFast(bytes, nodeBuf, start, q);
              out.push({ text, encoding: 'utf8', fileOffset, address: resolveAddr(fileOffset), byteLength: chars, section });
            }
          } else {
            const em = emitBigIntOffset(resolveAddr, bytes, nodeBuf, base, start, q, 'utf8', true, range, out, lastOffset, limit);
            lastOffset = em.lastOffset;
            if (em.status === -1) return { unfinishedStart: len, capped: true, lastOffset };
          }
        }
        p = chars >= max ? q : q + 1;
        continue;
      }
      tailState.isAscii = true;
      tailState.q = q;
      tailState.chars = chars;
      if (q < len && chars < max && UTF8_CLASS[bytes[q]] === 2) {
        scanUtf8MultiByteTail(bytes, q, len, max, chars, tailState);
      }
    } else {
      const first = utf8AtPacked(bytes, p, len);
      if (first < 0 || !printableCodePoint(first >>> 3)) {
        if (hasMoreInRange && first < 0 && p + 4 > len && incompleteUtf8Prefix(bytes, p, len)) {
          unfinishedStart = p;
          break;
        }
        p++;
        continue;
      }
      tailState.isAscii = false;
      scanUtf8MultiByteTail(bytes, p + (first & 7), len, max, 1, tailState);
    }

    const q = tailState.q;
    const chars = tailState.chars;
    const isAscii = tailState.isAscii;
    if (hasMoreInRange && chars < max && (q === len || (q + 4 > len && UTF8_CLASS[bytes[q]] === 2 && incompleteUtf8Prefix(bytes, q, len)))) {
      unfinishedStart = start;
      break;
    }
    if (chars >= min) {
      if (useNumKey) {
        const foNum = baseNum + start;
        if (foNum >= rangeStartNum && foNum < rangeEndNum && foNum > lastNum) {
          if (out.length >= limit) return { unfinishedStart: len, capped: true, lastOffset: BigInt(lastNum) };
          lastNum = foNum;
          const fileOffset = BigInt(foNum);
          const text = isAscii
            ? decodeAsciiFast(bytes, nodeBuf, start, q)
            : (nodeBuf !== null ? nodeBuf.toString('utf8', start, q) : decodeFallback(bytes, start, q, 'utf8', false));
          out.push({ text, encoding: 'utf8', fileOffset, address: resolveAddr(fileOffset), byteLength: q - start, section });
        }
      } else {
        const em = emitBigIntOffset(resolveAddr, bytes, nodeBuf, base, start, q, 'utf8', isAscii, range, out, lastOffset, limit);
        lastOffset = em.lastOffset;
        if (em.status === -1) return { unfinishedStart: len, capped: true, lastOffset };
      }
    }
    p = chars >= max ? q : (q < len ? q + 1 : len);
  }
  return { unfinishedStart, capped: false, lastOffset: useNumKey && lastNum >= 0 ? BigInt(lastNum) : lastOffset };
}

function chooseUtf16Encodings(image, option) {
  if (option === false) return [];
  if (option === 'be' || option === 'utf16be' || option === 'utf-16be') return ['utf16be'];
  if (option === 'le' || option === 'utf16le' || option === 'utf-16le') return ['utf16le'];
  if (option === 'both') return ['utf16le', 'utf16be'];
  return [image?.endian === 'big' ? 'utf16be' : 'utf16le'];
}

function recordUtf16Candidate(start, end, asciiCount, cands, spans, collectSpans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, checkLimit, state) {
  let cData = cands.data;
  const cLen = cands.len;
  if (cLen + 3 > cData.length) cData = ensureScratchCap(cands, cLen + 3);
  cData[cLen] = start;
  cData[cLen + 1] = end;
  cData[cLen + 2] = asciiCount;
  cands.len = cLen + 3;

  if (!collectSpans && !checkLimit) return false;

  let inRange;
  let isNew;
  if (useNumKey) {
    const foNum = baseNum + start;
    inRange = foNum >= rangeStartNum && foNum < rangeEndNum;
    isNew = foNum > lastNum;
  } else {
    const fileOffset = base + BigInt(start);
    inRange = fileOffset >= range.start && fileOffset < range.end;
    isNew = fileOffset > lastOffset;
  }
  if (inRange) {
    if (collectSpans && asciiCount > 0) {
      let sData = spans.data;
      const sLen = spans.len;
      if (sLen + 2 > sData.length) sData = ensureScratchCap(spans, sLen + 2);
      sData[sLen] = start;
      sData[sLen + 1] = end;
      spans.len = sLen + 2;
    }
    if (checkLimit && isNew) {
      state.eligibleCount++;
      if (state.eligibleCount >= state.maxCollect) return true;
    }
  }
  return false;
}

function scanUtf16Parity0LE(bytes, len, min, max, hasMoreInRange, cands, spans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, maxCollect) {
  cands.len = 0;
  spans.len = 0;
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, len >>> 1);
  const u16Len = u16.length;
  const u32 = (bytes.byteOffset & 3) === 0 && u16Len >= 2
    ? new Uint32Array(bytes.buffer, bytes.byteOffset, u16Len >>> 1)
    : null;
  const checkLimit = maxCollect <= (u16Len / min) + 1;
  const limitState = { eligibleCount: 0, maxCollect };
  let unfinishedStart = len;

  for (let idx = 0; idx < u16Len;) {
    const unit0 = u16[idx];
    let stepUnits = 1;
    let ascii0 = 0;
    if (unit0 < 0x100) {
      const cls = UTF16_LOW_CLASS[unit0];
      if (cls === 0) {
        idx++;
        if (unit0 === 0) {
          if (u32 !== null) {
            if ((idx & 1) !== 0 && idx < u16Len && u16[idx] === 0) idx++;
            while (idx + 2 <= u16Len && u32[idx >>> 1] === 0) idx += 2;
          }
          while (idx < u16Len && u16[idx] === 0) idx++;
        }
        continue;
      }
      if (cls === 1) ascii0 = 1;
    } else if ((unit0 & 0xf800) === 0xd800) {
      if (unit0 > 0xdbff) { idx++; continue; }
      if (idx + 1 >= u16Len) {
        if (hasMoreInRange) unfinishedStart = idx << 1;
        return unfinishedStart;
      }
      if ((u16[idx + 1] & 0xfc00) !== 0xdc00) { idx++; continue; }
      stepUnits = 2;
    }

    const start = idx << 1;
    let surrogates = stepUnits - 1;
    let qi = idx + stepUnits;
    let qiLimit = idx + max + surrogates;
    if (qiLimit > u16Len) qiLimit = u16Len;
    let asciiCount = ascii0;
    while (qi < qiLimit) {
      const unit = u16[qi];
      if (unit >= 0x100) {
        if ((unit & 0xf800) !== 0xd800) {
          qi++;
          continue;
        }
        if (unit > 0xdbff || qi + 1 >= u16Len || (u16[qi + 1] & 0xfc00) !== 0xdc00) break;
        qi += 2;
        surrogates++;
        if (qiLimit < u16Len) qiLimit++;
      } else {
        const cls = UTF16_LOW_CLASS[unit];
        if (cls === 0) break;
        if (cls === 1) asciiCount++;
        qi++;
      }
    }

    const chars = (qi - idx) - surrogates;
    const q = qi << 1;
    if (hasMoreInRange && chars < max && q + 4 > len && (q === len || incompleteUtf16Prefix(bytes, q, len, false))) {
      return start;
    }
    if (chars >= min) {
      if (recordUtf16Candidate(start, q, asciiCount, cands, spans, true, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, checkLimit, limitState)) {
        return unfinishedStart;
      }
    }
    idx = chars >= max ? qi : (q < len ? qi + 1 : u16Len + 1);
  }
  if ((u16Len << 1) < len && hasMoreInRange) unfinishedStart = u16Len << 1;
  return unfinishedStart;
}

function scanUtf16Parity1FromEvenLE(bytes, len, min, max, hasMoreInRange, cands, skipSpans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, maxCollect) {
  cands.len = 0;
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, len >>> 1);
  const kLimitMax = u16.length - 1;
  const skipData = skipSpans.data;
  const skipLen = skipSpans.len;
  let spanIdx = 0;
  let nextSkipStart = skipLen > 0 ? skipData[0] : len + 1;
  let nextSkipEnd = skipLen > 0 ? skipData[1] : 0;
  const checkLimit = maxCollect <= (u16.length / min) + 1;
  const limitState = { eligibleCount: 0, maxCollect };
  let unfinishedStart = len;

  for (let k = 0; ;) {
    let p = (k << 1) + 1;
    if (p >= len) break;
    if (p >= nextSkipStart) {
      while (spanIdx < skipLen && skipData[spanIdx + 1] <= p) spanIdx += 2;
      if (spanIdx < skipLen) {
        nextSkipStart = skipData[spanIdx];
        nextSkipEnd = skipData[spanIdx + 1];
        if (p >= nextSkipStart && p < nextSkipEnd) {
          p = (nextSkipEnd & 1) === 1 ? nextSkipEnd : nextSkipEnd + 1;
          k = (p - 1) >>> 1;
          continue;
        }
      } else {
        nextSkipStart = len + 1;
      }
    }
    if (p + 2 > len) {
      if (hasMoreInRange) unfinishedStart = p;
      break;
    }

    let prev = 0;
    let unit0;
    if (k < kLimitMax) {
      prev = u16[k + 1];
      unit0 = (u16[k] >>> 8) | ((prev & 0xff) << 8);
    } else {
      unit0 = bytes[p] | (bytes[p + 1] << 8);
    }

    let stepUnits = 1;
    let ascii0 = 0;
    if (unit0 < 0x100) {
      const cls = UTF16_LOW_CLASS[unit0];
      if (cls === 0) {
        k++;
        if (unit0 === 0) {
          while (k < kLimitMax && u16[k] === 0 && (u16[k + 1] & 0xff) === 0) k++;
        }
        continue;
      }
      if (cls === 1) ascii0 = 1;
    } else if ((unit0 & 0xf800) === 0xd800) {
      if (unit0 > 0xdbff) { k++; continue; }
      if (p + 4 > len) {
        if (hasMoreInRange) unfinishedStart = p;
        break;
      }
      const lo0 = k + 1 < kLimitMax
        ? (prev >>> 8) | ((u16[k + 2] & 0xff) << 8)
        : (bytes[p + 2] | (bytes[p + 3] << 8));
      if ((lo0 & 0xfc00) !== 0xdc00) { k++; continue; }
      if (k + 1 < kLimitMax) prev = u16[k + 2];
      stepUnits = 2;
    }

    const start = p;
    let surrogates = stepUnits - 1;
    let qk = k + stepUnits;
    let asciiCount = ascii0;
    if (qk < kLimitMax) {
      let qkLimit = k + max + surrogates;
      if (qkLimit > kLimitMax) qkLimit = kLimitMax;
      while (qk < qkLimit) {
        const next = u16[qk + 1];
        const unit = (prev >>> 8) | ((next & 0xff) << 8);
        if (unit >= 0x100) {
          if ((unit & 0xf800) !== 0xd800) {
            prev = next;
            qk++;
            continue;
          }
          if (unit > 0xdbff || qk + 1 >= kLimitMax) break;
          const next2 = u16[qk + 2];
          if ((((next >>> 8) | ((next2 & 0xff) << 8)) & 0xfc00) !== 0xdc00) break;
          prev = next2;
          qk += 2;
          surrogates++;
          if (qkLimit < kLimitMax) qkLimit++;
        } else {
          const cls = UTF16_LOW_CLASS[unit];
          if (cls === 0) break;
          if (cls === 1) asciiCount++;
          prev = next;
          qk++;
        }
      }
    }

    let chars = (qk - k) - surrogates;
    let q = (qk << 1) + 1;
    if (qk >= kLimitMax - 1) {
      while (q + 2 <= len && chars < max) {
        const unit = bytes[q] | (bytes[q + 1] << 8);
        if (unit >= 0x100) {
          if ((unit & 0xf800) !== 0xd800) {
            q += 2;
            chars++;
            continue;
          }
          if (unit > 0xdbff || q + 4 > len) break;
          const lo = bytes[q + 2] | (bytes[q + 3] << 8);
          if ((lo & 0xfc00) !== 0xdc00) break;
          q += 4;
          chars++;
        } else {
          const cls = UTF16_LOW_CLASS[unit];
          if (cls === 0) break;
          if (cls === 1) asciiCount++;
          q += 2;
          chars++;
        }
      }
    }

    if (hasMoreInRange && chars < max && q + 4 > len && (q === len || incompleteUtf16Prefix(bytes, q, len, false))) {
      return start;
    }
    if (chars >= min) {
      if (recordUtf16Candidate(start, q, asciiCount, cands, null, false, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, checkLimit, limitState)) {
        break;
      }
    }
    const nextP = chars >= max ? q : (q < len ? q + 2 : len);
    if (nextP >= len) break;
    k = (nextP - 1) >>> 1;
  }
  return unfinishedStart;
}

function scanUtf16ParityGeneric(bytes, len, parity, be, min, max, hasMoreInRange, cands, spans, skipSpans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, maxCollect) {
  cands.len = 0;
  if (spans) spans.len = 0;
  const skipData = skipSpans ? skipSpans.data : null;
  const skipLen = skipSpans ? skipSpans.len : 0;
  let spanIdx = 0;
  let nextSkipStart = skipLen > 0 ? skipData[0] : len + 1;
  let nextSkipEnd = skipLen > 0 ? skipData[1] : 0;
  const collectSpans = spans !== null;
  const checkLimit = maxCollect <= ((len >>> 1) / min) + 1;
  const limitState = { eligibleCount: 0, maxCollect };
  let unfinishedStart = len;

  for (let p = parity; p < len;) {
    if (p >= nextSkipStart) {
      while (spanIdx < skipLen && skipData[spanIdx + 1] <= p) spanIdx += 2;
      if (spanIdx < skipLen) {
        nextSkipStart = skipData[spanIdx];
        nextSkipEnd = skipData[spanIdx + 1];
        if (p >= nextSkipStart && p < nextSkipEnd) {
          p = (nextSkipEnd & 1) === parity ? nextSkipEnd : nextSkipEnd + 1;
          continue;
        }
      } else {
        nextSkipStart = len + 1;
      }
    }

    if (p + 2 > len) {
      if (hasMoreInRange) unfinishedStart = p;
      break;
    }

    const unit0 = be ? (bytes[p] << 8) | bytes[p + 1] : bytes[p] | (bytes[p + 1] << 8);
    let step0 = 2;
    let ascii0 = 0;
    if (unit0 < 0x100) {
      const cls = UTF16_LOW_CLASS[unit0];
      if (cls === 0) {
        p += 2;
        if (unit0 === 0) {
          while (p + 4 <= len && (bytes[p] | bytes[p + 1] | bytes[p + 2] | bytes[p + 3]) === 0) p += 4;
        }
        continue;
      }
      if (cls === 1) ascii0 = 1;
    } else if ((unit0 & 0xf800) === 0xd800) {
      if (unit0 > 0xdbff) { p += 2; continue; }
      if (p + 4 > len) {
        if (hasMoreInRange) unfinishedStart = p;
        break;
      }
      const lo0 = be ? (bytes[p + 2] << 8) | bytes[p + 3] : bytes[p + 2] | (bytes[p + 3] << 8);
      if ((lo0 & 0xfc00) !== 0xdc00) { p += 2; continue; }
      step0 = 4;
    }

    const start = p;
    let q = p + step0;
    let chars = 1;
    let asciiCount = ascii0;
    while (q + 2 <= len && chars < max) {
      const unit = be ? (bytes[q] << 8) | bytes[q + 1] : bytes[q] | (bytes[q + 1] << 8);
      if (unit >= 0x100) {
        if ((unit & 0xf800) !== 0xd800) {
          q += 2;
          chars++;
          continue;
        }
        if (unit > 0xdbff || q + 4 > len) break;
        const lo = be ? (bytes[q + 2] << 8) | bytes[q + 3] : bytes[q + 2] | (bytes[q + 3] << 8);
        if ((lo & 0xfc00) !== 0xdc00) break;
        q += 4;
        chars++;
      } else {
        const cls = UTF16_LOW_CLASS[unit];
        if (cls === 0) break;
        if (cls === 1) asciiCount++;
        q += 2;
        chars++;
      }
    }

    if (hasMoreInRange && chars < max && q + 4 > len && (q === len || incompleteUtf16Prefix(bytes, q, len, be))) {
      unfinishedStart = start;
      break;
    }
    if (chars >= min) {
      if (recordUtf16Candidate(start, q, asciiCount, cands, spans, collectSpans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, checkLimit, limitState)) {
        break;
      }
    }
    p = chars >= max ? q : (q < len ? q + 2 : len);
  }
  return unfinishedStart;
}

function scanUtf16(resolveAddr, bytes, nodeBuf, base, range, min, max, out, lastOffset, limit, encoding, isFinalBlock, scratch) {
  const be = encoding === 'utf16be';
  const len = bytes.length;
  const hasMoreInRange = !isFinalBlock && (base + BigInt(len) < range.end);
  const useNumKey = base >= 0n && base + BigInt(len) <= MAX_SAFE_OFFSET;
  const baseNum = useNumKey ? Number(base) : 0;
  const rangeStartNum = useNumKey ? Number(range.start) : 0;
  const rangeEndNum = useNumKey ? Number(range.end) : 0;
  let lastNum = useNumKey ? (lastOffset >= 0n ? Number(lastOffset) : -1) : -1;
  const section = range.section;
  const maxCollect = Number.isFinite(limit) ? Math.max(0, limit - out.length + 1) : Infinity;

  const p0Cands = scratch.p0Cands;
  const p1Cands = scratch.p1Cands;
  const p0Spans = scratch.p0Spans;

  let p0Unfinished;
  let p1Unfinished;
  if (!be && IS_LITTLE_ENDIAN && (bytes.byteOffset & 1) === 0 && len >= 4) {
    p0Unfinished = scanUtf16Parity0LE(bytes, len, min, max, hasMoreInRange, p0Cands, p0Spans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, maxCollect);
    p1Unfinished = scanUtf16Parity1FromEvenLE(bytes, len, min, max, hasMoreInRange, p1Cands, p0Spans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, maxCollect);
  } else {
    p0Unfinished = scanUtf16ParityGeneric(bytes, len, 0, be, min, max, hasMoreInRange, p0Cands, p0Spans, null, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, maxCollect);
    p1Unfinished = scanUtf16ParityGeneric(bytes, len, 1, be, min, max, hasMoreInRange, p1Cands, null, p0Spans, useNumKey, base, baseNum, rangeStartNum, rangeEndNum, range, lastNum, lastOffset, maxCollect);
  }

  const d0 = p0Cands.data;
  const n0 = p0Cands.len;
  const d1 = p1Cands.data;
  const n1 = p1Cands.len;
  const emitCutoff = p0Unfinished < p1Unfinished ? p0Unfinished : p1Unfinished;
  const useFastUtf16le = !be;
  let lastEmittedEnd = 0;
  let deferredStart = len;
  let i0 = 0;
  let i1 = 0;

  while (i0 < n0 || i1 < n1) {
    let cStart;
    let cEnd;
    let cAscii;
    if (i1 >= n1 || (i0 < n0 && d0[i0] < d1[i1])) {
      cStart = d0[i0];
      cEnd = d0[i0 + 1];
      cAscii = d0[i0 + 2];
      i0 += 3;
    } else {
      cStart = d1[i1];
      cEnd = d1[i1 + 1];
      cAscii = d1[i1 + 2];
      i1 += 3;
    }
    if (cStart >= emitCutoff) {
      if (cStart < deferredStart) deferredStart = cStart;
      break;
    }
    if (cEnd > emitCutoff) {
      if (cStart < deferredStart) deferredStart = cStart;
      continue;
    }
    if (cStart < lastEmittedEnd) continue;
    // Avoid letting a 1-byte-shifted NUL-prefixed non-ASCII shadow eclipse a true overlapping ASCII UTF-16 string.
    if (cAscii === 0 && (i0 < n0 || i1 < n1)) {
      let nextStart;
      let nextAscii;
      if (i1 >= n1 || (i0 < n0 && d0[i0] < d1[i1])) {
        nextStart = d0[i0];
        nextAscii = d0[i0 + 2];
      } else {
        nextStart = d1[i1];
        nextAscii = d1[i1 + 2];
      }
      if (nextStart < cEnd && nextAscii > 0) continue;
    }
    if (useNumKey) {
      const foNum = baseNum + cStart;
      if (foNum >= rangeStartNum && foNum < rangeEndNum) {
        if (foNum > lastNum) {
          if (out.length >= limit) return { unfinishedStart: len, capped: true, lastOffset: BigInt(lastNum) };
          lastNum = foNum;
          const fileOffset = BigInt(foNum);
          const text = useFastUtf16le
            ? decodeUtf16leFast(bytes, nodeBuf, cStart, cEnd)
            : decodeFallback(bytes, cStart, cEnd, encoding, false);
          out.push({ text, encoding, fileOffset, address: resolveAddr(fileOffset), byteLength: cEnd - cStart, section });
        }
        if (cEnd > lastEmittedEnd) lastEmittedEnd = cEnd;
      }
    } else {
      const em = emitBigIntOffset(resolveAddr, bytes, nodeBuf, base, cStart, cEnd, encoding, false, range, out, lastOffset, limit);
      lastOffset = em.lastOffset;
      if (em.status === -1) return { unfinishedStart: len, capped: true, lastOffset };
      if (em.status > 0 && cEnd > lastEmittedEnd) lastEmittedEnd = cEnd;
    }
  }

  let unfinishedStart = len;
  if (p0Unfinished < len && p0Unfinished >= lastEmittedEnd && p0Unfinished < unfinishedStart) {
    unfinishedStart = p0Unfinished;
  }
  if (p1Unfinished < len && p1Unfinished >= lastEmittedEnd && p1Unfinished < unfinishedStart) {
    unfinishedStart = p1Unfinished;
  }
  if (deferredStart < len && deferredStart >= lastEmittedEnd && deferredStart < unfinishedStart) {
    unfinishedStart = deferredStart;
  }
  if (emitCutoff < len && unfinishedStart === len && lastEmittedEnd < len) {
    unfinishedStart = emitCutoff > lastEmittedEnd ? emitCutoff : lastEmittedEnd;
  }
  return { unfinishedStart, capped: false, lastOffset: useNumKey && lastNum >= 0 ? BigInt(lastNum) : lastOffset };
}
