import { readBoundedRange } from './source.js';
import { ByteView } from './reader.js';

const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHT_RELA = 4;
const SHT_DYNAMIC = 6;
const SHT_NOTE = 7;
const SHT_REL = 9;
const SHT_DYNSYM = 11;
const SHT_GNU_HASH = 0x6ffffff6;
const SHT_GNU_verdef = 0x6ffffffd;
const SHT_GNU_verneed = 0x6ffffffe;
const SHT_GNU_versym = 0x6fffffff;

const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_NOTE = 4;
const PT_GNU_EH_FRAME = 0x6474e550;

const DT_NULL = 0n;
const DT_PLTRELSZ = 2n;
const DT_HASH = 4n;
const DT_STRTAB = 5n;
const DT_SYMTAB = 6n;
const DT_RELA = 7n;
const DT_RELASZ = 8n;
const DT_STRSZ = 10n;
const DT_REL = 17n;
const DT_RELSZ = 18n;
const DT_JMPREL = 23n;
const DT_RELRSZ = 35n;
const DT_RELR = 36n;
const DT_VERSYM = 0x6ffffff0n;
const DT_GNU_HASH = 0x6ffffef5n;
const DT_VERDEF = 0x6ffffffcn;
const DT_VERNEED = 0x6ffffffen;

function toSafeNumber(val) {
  if (val == null) return null;
  const n = Number(val);
  return Number.isSafeInteger(n) ? n : null;
}

function vaToOffset(segments, va, size = 1) {
  if (va == null) return null;
  const addr = BigInt(va);
  const len = BigInt(size);
  for (const seg of segments) {
    if (seg.type !== PT_LOAD) continue;
    const start = seg.vaddr;
    const fileSize = seg.filesz;
    if (fileSize <= 0n || addr < start || (len === 0n ? addr >= start + fileSize : addr + len > start + fileSize)) continue;
    const delta = addr - start;
    const fileStart = seg.offset + delta;
    if (fileStart > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(fileStart);
  }
  return null;
}

class PrefetchBudgetExceeded extends Error {
  constructor(message, offset, length, readAhead = 0) {
    super(message);
    this.pending = { offset, length, readAhead };
  }
}

export async function prefetchELFRanges(source, prefix, options = {}) {
  return (await prefetchELFMetadata(source, prefix, options)).chunks;
}

export async function prefetchELFMetadata(source, prefix, options = {}) {
  const preloadedChunks = [];
  try {
    const chunks = await collectELFRanges(source, prefix, options, preloadedChunks);
    return { chunks, partial: false };
  } catch (error) {
    // REG-ELF-PREFETCH-PARTIAL (tests/performance/large-file-stability.test.mjs):
    // Four reads can fetch the ELF tables but leave no room for .shstrtab.
    // Returning the tables lets the parser spend its own reads on missing data.
    if (error instanceof PrefetchBudgetExceeded) return { chunks: preloadedChunks, partial: true, pending: error.pending };
    throw error;
  }
}

async function collectELFRanges(source, prefix, options, preloadedChunks) {
  const signal = options.signal;
  const maxCachedBytes = options.maxCachedBytes ?? 64 * 1024 * 1024;
  const configuredPage = options.maxPageSize ?? options.pageSize;
  let maxReadLimit = Number(source.maxReadLength ?? 16 * 1024 * 1024);
  if (configuredPage != null && Number.isSafeInteger(configuredPage) && configuredPage > 0) {
    maxReadLimit = Math.min(maxReadLimit, configuredPage);
  }
  const maxPrefetchReads = Number.isSafeInteger(options.maxReads) && options.maxReads > 0 ? options.maxReads : 4096;
  let readsUsed = 0;
  let metaBytesRead = 0;
  if (prefix && prefix.byteLength > 0 && prefix.byteLength <= maxCachedBytes) {
    preloadedChunks.push({ offset: 0n, bytes: prefix });
  }
  const readChunk = async (off, len, readAhead = 0) => {
    // REG-ELF-PREFETCH-READS (tests/performance/large-file-stability.test.mjs):
    // a 256 KiB table on a 64-byte source took 4096 reads against a budget
    // of four. Reserve all physical reads before allocating or starting it.
    const pages = Math.ceil(len / maxReadLimit);
    if (pages > maxPrefetchReads - readsUsed) throw new PrefetchBudgetExceeded('ELF prefetch read budget exceeded', off, len, readAhead);
    if (len > 0 && metaBytesRead + len > maxCachedBytes) throw new PrefetchBudgetExceeded('ELF prefetch byte budget exceeded', off, len);
    readsUsed += pages;
    metaBytesRead += len;
    const bytes = await readBoundedRange(source, off, len, signal, maxReadLimit);
    if (bytes.byteLength > 0) {
      preloadedChunks.push({ offset: BigInt(off), bytes });
    }
    return bytes;
  };

  if (source.size < 16n) return [];
  const headerPrefix = prefix && prefix.byteLength >= 64 ? prefix : await readChunk(0n, Math.min(64, Number(source.size)));
  if (headerPrefix.byteLength < 16 || headerPrefix[0] !== 0x7f || headerPrefix[1] !== 0x45 || headerPrefix[2] !== 0x4c || headerPrefix[3] !== 0x46) {
    return [];
  }
  const cls = headerPrefix[4];
  const data = headerPrefix[5];
  if ((cls !== 1 && cls !== 2) || (data !== 1 && data !== 2)) return [];
  const bits = cls === 2 ? 64 : 32;
  const littleEndian = data === 1;
  const minHeader = bits === 64 ? 64 : 52;
  if (source.size < BigInt(minHeader)) return [];
  const fullHeaderBytes = headerPrefix.byteLength >= minHeader ? headerPrefix.subarray(0, minHeader) : await readChunk(0n, minHeader);
  const hr = new ByteView(fullHeaderBytes, { littleEndian });

  let phoff, phentsize, phnum, shoff, shentsize, shnum, shstrndx;
  if (bits === 64) {
    phoff = hr.u64(32);
    shoff = hr.u64(40);
    phentsize = hr.u16(54);
    phnum = hr.u16(56);
    shentsize = hr.u16(58);
    shnum = hr.u16(60);
    shstrndx = hr.u16(62);
  } else {
    phoff = BigInt(hr.u32(28));
    shoff = BigInt(hr.u32(32));
    phentsize = hr.u16(42);
    phnum = hr.u16(44);
    shentsize = hr.u16(46);
    shnum = hr.u16(48);
    shstrndx = hr.u16(50);
  }

  const minProgram = bits === 64 ? 56 : 32;
  const minSection = bits === 64 ? 64 : 40;

  // Read Section 0 if PN_XNUM or extended section count
  let extendedSection0 = null;
  if (shoff !== 0n && shoff + BigInt(minSection) <= source.size && (phnum === 0xffff || shnum === 0 || shstrndx === 0xffff)) {
    const sec0Bytes = await readChunk(shoff, minSection);
    const r0 = new ByteView(sec0Bytes, { littleEndian });
    if (bits === 64) {
      extendedSection0 = {
        size: r0.u64(32),
        link: r0.u32(40),
        info: r0.u32(44),
      };
    } else {
      extendedSection0 = {
        size: BigInt(r0.u32(20)),
        link: r0.u32(24),
        info: r0.u32(28),
      };
    }
  }

  if (phnum === 0xffff && extendedSection0) {
    phnum = extendedSection0.info;
  }
  if (shnum === 0 && extendedSection0) {
    const s = Number(extendedSection0.size);
    if (Number.isSafeInteger(s) && s > 0 && s <= 100000) shnum = s;
  }
  if (shstrndx === 0xffff && extendedSection0) {
    shstrndx = extendedSection0.link;
  }

  const GAP_MERGE_THRESHOLD = 64 * 1024;
  const segments = [];
  let programHeaderBytes = null;
  let programReadAhead = 0;
  const phTableSize = phnum * phentsize;
  const shTableSize = shnum * shentsize;
  const hasSectionTable = shoff !== 0n && shentsize >= minSection && shnum > 0 && shnum <= 100000
    && Number.isSafeInteger(shTableSize) && shTableSize > 0 && shTableSize <= maxCachedBytes
    && shoff + BigInt(shTableSize) <= source.size;
  if (phoff !== 0n && phentsize >= minProgram && phnum > 0 && phnum <= 100000 && Number.isSafeInteger(phTableSize) && phTableSize > 0 && phTableSize <= maxCachedBytes && phoff + BigInt(phTableSize) <= source.size) {
    // REG-ELF-READ-AHEAD (tests/performance/large-file-stability.test.mjs):
    // .dynstr at 0x120 and .shstrtab at 0x520 cannot share a 1024-byte
    // read. If the rest of the file won't fit in the next window, use
    // spare space in the final prefetch read for the gap before shoff.
    // Reserve room for the section table and never add a physical read.
    if (hasSectionTable && readsUsed + 1 === maxPrefetchReads) {
      const phEnd = phoff + BigInt(phTableSize);
      const gap = shoff - phEnd;
      const remaining = maxCachedBytes - metaBytesRead - phTableSize;
      const spare = Math.min(maxReadLimit - phTableSize, remaining - shTableSize);
      if (spare > 0 && gap > 0n && gap < GAP_MERGE_THRESHOLD
        && source.size - phEnd > Math.min(maxReadLimit, remaining)) {
        programReadAhead = Math.min(Number(gap), spare);
      }
    }
    programHeaderBytes = await readChunk(phoff, phTableSize + programReadAhead);
    const pr = new ByteView(programHeaderBytes, { littleEndian });
    for (let i = 0; i < phnum; i++) {
      const p = i * phentsize;
      let ph;
      if (bits === 64) {
        ph = {
          type: pr.u32(p),
          flags: pr.u32(p + 4),
          offset: pr.u64(p + 8),
          vaddr: pr.u64(p + 16),
          filesz: pr.u64(p + 32),
          memsz: pr.u64(p + 40),
        };
      } else {
        ph = {
          type: pr.u32(p),
          offset: BigInt(pr.u32(p + 4)),
          vaddr: BigInt(pr.u32(p + 8)),
          filesz: BigInt(pr.u32(p + 16)),
          memsz: BigInt(pr.u32(p + 20)),
          flags: pr.u32(p + 24),
        };
      }
      segments.push(ph);
    }
  }

  const sections = [];
  let sectionHeaderBytes = null;
  if (hasSectionTable) {
    sectionHeaderBytes = await readChunk(shoff, shTableSize, programReadAhead);
    const sr = new ByteView(sectionHeaderBytes, { littleEndian });
    for (let i = 0; i < shnum; i++) {
      const p = i * shentsize;
      let sec;
      if (bits === 64) {
        sec = {
          index: i,
          nameOffset: sr.u32(p),
          type: sr.u32(p + 4),
          flags: sr.u64(p + 8),
          addr: sr.u64(p + 16),
          offset: sr.u64(p + 24),
          size: sr.u64(p + 32),
          link: sr.u32(p + 40),
          info: sr.u32(p + 44),
          entsize: sr.u64(p + 56),
          name: '',
        };
      } else {
        sec = {
          index: i,
          nameOffset: sr.u32(p),
          type: sr.u32(p + 4),
          flags: BigInt(sr.u32(p + 8)),
          addr: BigInt(sr.u32(p + 12)),
          offset: BigInt(sr.u32(p + 16)),
          size: BigInt(sr.u32(p + 20)),
          link: sr.u32(p + 24),
          info: sr.u32(p + 28),
          entsize: BigInt(sr.u32(p + 36)),
          name: '',
        };
      }
      sections.push(sec);
    }
  }

  // Read .shstrtab
  let shstrtabBytes = null;
  let shstrSec = null;
  if (shstrndx > 0 && shstrndx < sections.length) {
    const s = sections[shstrndx];
    if (s.type === SHT_STRTAB && s.offset + s.size <= source.size) {
      shstrSec = s;
      const sizeNum = toSafeNumber(s.size);
      if (sizeNum != null && sizeNum > 0 && sizeNum <= Math.min(10 * 1024 * 1024, maxCachedBytes)) {
        shstrtabBytes = await readChunk(s.offset, sizeNum);
        const strBytes = shstrtabBytes;
        const MAX_SECTION_NAME_LEN = 1024;
        const MAX_SHSTRTAB_SCAN_BYTES = Math.min(maxCachedBytes, 1024 * 1024);
        const decoder = new TextDecoder('utf-8', { fatal: false });
        const nameCache = new Map();
        let scannedBytes = 0;
        for (const sec of sections) {
          const off = sec.nameOffset;
          if (off >= strBytes.length) continue;
          if (nameCache.has(off)) {
            sec.name = nameCache.get(off);
            continue;
          }
          if (scannedBytes >= MAX_SHSTRTAB_SCAN_BYTES) break;
          const remaining = Math.min(MAX_SECTION_NAME_LEN, strBytes.length - off, MAX_SHSTRTAB_SCAN_BYTES - scannedBytes);
          const slice = strBytes.subarray(off, off + remaining);
          const nul = slice.indexOf(0);
          const len = nul >= 0 ? nul : remaining;
          scannedBytes += len + (nul >= 0 ? 1 : 0);
          const name = decoder.decode(slice.subarray(0, len));
          nameCache.set(off, name);
          sec.name = name;
        }
      }
    }
  }

  // Parse PT_DYNAMIC if present
  let dynamicSegment = segments.find((s) => s.type === PT_DYNAMIC && s.filesz > 0n);
  let dynamicBytes = null;
  // REG-ELF-DYNAMIC (tests/performance/large-file-stability.test.mjs):
  // Prefetch uses only the first occurrence of these tags. Even a 10 MiB
  // dynamic table with every tag distinct needs only this many entries.
  const wantedTags = new Set([DT_GNU_HASH, DT_HASH, DT_SYMTAB, DT_STRTAB, DT_STRSZ,
    DT_RELA, DT_RELASZ, DT_REL, DT_RELSZ, DT_JMPREL, DT_PLTRELSZ, DT_RELR, DT_RELRSZ,
    DT_VERSYM, DT_VERNEED, DT_VERDEF]);
  const tags = new Map();
  if (dynamicSegment && dynamicSegment.offset + dynamicSegment.filesz <= source.size) {
    const dynSize = toSafeNumber(dynamicSegment.filesz);
    if (dynSize != null && dynSize > 0 && dynSize <= Math.min(10 * 1024 * 1024, maxCachedBytes)) {
      dynamicBytes = await readChunk(dynamicSegment.offset, dynSize);
      const dr = new ByteView(dynamicBytes, { littleEndian });
      const entSize = bits === 64 ? 16 : 8;
      for (let p = 0; p + entSize <= dynSize; p += entSize) {
        const tag = bits === 64 ? dr.i64(p) : BigInt(dr.i32(p));
        if (tag === DT_NULL || !wantedTags.size) break;
        if (wantedTags.delete(tag)) {
          tags.set(tag, bits === 64 ? dr.u64(p + 8) : BigInt(dr.u32(p + 4)));
        }
      }
    }
  }

  const one = (tag) => tags.get(tag) ?? null;

  // Collect candidate file ranges with priority
  // Priority order:
  // 1. ELF header, program headers, section headers, .shstrtab, PT_DYNAMIC
  // 2. Sections of types SHT_DYNSYM, SHT_DYNAMIC, SHT_STRTAB (linked), SHT_SYMTAB,
  //    SHT_RELA/SHT_REL, SHT_GNU_versym/verneed/verdef, SHT_GNU_HASH/HASH, SHT_NOTE,
  //    .eh_frame_hdr, .gnu_debuglink, .comment
  // 3. Dynamic tag ranges: DT_SYMTAB, DT_STRTAB+DT_STRSZ, DT_RELA+DT_RELASZ,
  //    DT_REL+DT_RELSZ, DT_JMPREL+DT_PLTRELSZ, DT_VERSYM/DT_VERNEED/DT_VERDEF,
  //    DT_GNU_HASH/DT_HASH, DT_RELR
  const candidateRanges = [];

  function addRange(offset, size, priority, desc) {
    const off = toSafeNumber(offset);
    const sz = toSafeNumber(size);
    if (off == null || sz == null || off < 0 || sz <= 0) return;
    if (BigInt(off) + BigInt(sz) > source.size) return;
    candidateRanges.push({ offset: BigInt(off), size: sz, priority, desc });
  }

  function addClampedRange(offset, size, priority, desc) {
    const off = toSafeNumber(offset);
    const sz = toSafeNumber(size);
    if (off == null || sz == null || off < 0 || sz <= 0) return;
    const remaining = source.size - BigInt(off);
    if (remaining <= 0n) return;
    const clamped = BigInt(sz) > remaining ? remaining : BigInt(sz);
    addRange(off, clamped, priority, desc);
  }

  // Priority 1: Headers & tables
  addRange(0n, minHeader, 1, 'ELF-header');
  if (phoff !== 0n && phTableSize > 0) addRange(phoff, phTableSize, 1, 'program-headers');
  if (shoff !== 0n && shTableSize > 0) addRange(shoff, shTableSize, 1, 'section-headers');
  if (shstrSec) addRange(shstrSec.offset, shstrSec.size, 1, '.shstrtab');
  if (dynamicSegment) addRange(dynamicSegment.offset, dynamicSegment.filesz, 1, 'PT_DYNAMIC');

  // Priority 2: Section headers
  const candidateSecTypes = new Set([
    SHT_DYNSYM,
    SHT_DYNAMIC,
    SHT_SYMTAB,
    SHT_RELA,
    SHT_REL,
    SHT_GNU_HASH,
    SHT_GNU_verdef,
    SHT_GNU_verneed,
    SHT_GNU_versym,
    SHT_NOTE,
  ]);

  const linkedStrtabIndices = new Set();
  for (const other of sections) {
    if (other.type === SHT_DYNSYM || other.type === SHT_SYMTAB || other.type === SHT_DYNAMIC) {
      linkedStrtabIndices.add(other.link);
    }
  }

  const hasEhFrameHdr = sections.some((s) => s.name === '.eh_frame_hdr')
    || segments.some((seg) => seg.type === PT_GNU_EH_FRAME && seg.filesz > 0n);

  for (const s of sections) {
    let matched = candidateSecTypes.has(s.type);
    if (s.type === SHT_STRTAB && linkedStrtabIndices.has(s.index)) {
      matched = true;
    }
    if (s.name === '.eh_frame_hdr' || s.name === '.gnu_debuglink' || s.name === '.comment') {
      matched = true;
    }
    // Read once by attachELFPltStubs; without this each source-backed open
    // would restart the parse to fetch it.
    if (/^\.i?plt(?:\.(?:sec|got|bnd))?$/.test(s.name || '')) matched = true;
    if (matched) {
      addRange(s.offset, s.size, 2, `section-${s.name || s.index}`);
    } else if (!hasEhFrameHdr && s.name === '.eh_frame' && s.size > 0n) {
      addRange(s.offset, s.size, 3, 'section-.eh_frame');
    }
  }

  // Priority 2/3: Dynamic tags
  // DT_GNU_HASH / DT_HASH
  const hashVa = one(DT_GNU_HASH) ?? one(DT_HASH);
  if (hashVa != null) {
    const hashOff = vaToOffset(segments, hashVa);
    if (hashOff != null) {
      if (one(DT_GNU_HASH) != null) {
        // Read header to get size or derive from chains
        const gnuHashSec = sections.find((s) => s.type === SHT_GNU_HASH);
        if (gnuHashSec) {
          addRange(gnuHashSec.offset, gnuHashSec.size, 2, 'DT_GNU_HASH-sec');
        } else {
          // Probe gnu_hash header
          try {
            const probe = await readChunk(BigInt(hashOff), 16);
            const pr = new ByteView(probe, { littleEndian });
            const nbuckets = pr.u32(0), symOffset = pr.u32(4), bloomSize = pr.u32(8);
            const word = bits === 64 ? 8 : 4;
            const headerAndBuckets = 16 + bloomSize * word + nbuckets * 4;
            addClampedRange(hashOff, headerAndBuckets + 64 * 1024, 2, 'DT_GNU_HASH');
          } catch {
            // ignore
          }
        }
      } else {
        const hashSec = sections.find((s) => s.type === 5) || sections.find((s) => s.name === '.hash');
        if (hashSec) {
          addRange(hashSec.offset, hashSec.size, 2, 'DT_HASH-sec');
        } else {
          try {
            const probe = await readChunk(BigInt(hashOff), 8);
            const pr = new ByteView(probe, { littleEndian });
            const nbucket = pr.u32(0), nchain = pr.u32(4);
            const sz = 8 + (nbucket + nchain) * 4;
            addRange(hashOff, sz, 2, 'DT_HASH');
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // DT_SYMTAB
  const symtabVa = one(DT_SYMTAB);
  if (symtabVa != null) {
    const symtabOff = vaToOffset(segments, symtabVa);
    if (symtabOff != null) {
      const dynsymSec = sections.find((s) => s.type === SHT_DYNSYM);
      if (dynsymSec) {
        addRange(dynsymSec.offset, dynsymSec.size, 2, 'DT_SYMTAB-sec');
      } else {
        // Try derive count from gnu_hash / hash
        let count = null;
        if (one(DT_GNU_HASH) != null) {
          const gnuHashOff = vaToOffset(segments, one(DT_GNU_HASH));
          if (gnuHashOff != null) {
            try {
              const probe = await readChunk(BigInt(gnuHashOff), 16);
              const pr = new ByteView(probe, { littleEndian });
              const nbuckets = pr.u32(0), symOffset = pr.u32(4), bloomSize = pr.u32(8);
              const word = bits === 64 ? 8 : 4;
              const MAX_GNU_HASH_BUCKETS = 1_000_000;
              const MAX_GNU_HASH_CHAIN_STEPS = 100_000;
              const bucketsByteLen = nbuckets * 4;
              const bucketsOff = gnuHashOff + 16 + bloomSize * word;
              const chainsOff = bucketsOff + bucketsByteLen;
              if (
                nbuckets > 0
                && nbuckets <= MAX_GNU_HASH_BUCKETS
                && Number.isSafeInteger(bucketsByteLen)
                && bucketsByteLen <= maxCachedBytes
                && Number.isSafeInteger(bucketsOff)
                && Number.isSafeInteger(chainsOff)
                && bucketsOff >= 0
                && BigInt(bucketsOff) + BigInt(bucketsByteLen) <= source.size
              ) {
                // read buckets
                const bucketsBytes = await readChunk(BigInt(bucketsOff), bucketsByteLen);
                const br = new ByteView(bucketsBytes, { littleEndian });
                let max = null;
                for (let i = 0; i < nbuckets; i++) {
                  const b = br.u32(i * 4);
                  if (b > 0 && (max == null || b > max)) max = b;
                }
                if (max != null && max >= symOffset) {
                  // read chain starting at max
                  let idx = max;
                  let cp = chainsOff + (idx - symOffset) * 4;
                  let steps = 0;
                  let terminated = false;
                  const CHAIN_CHUNK_ENTRIES = 1024;
                  while (steps < MAX_GNU_HASH_CHAIN_STEPS && Number.isSafeInteger(cp) && cp >= 0 && BigInt(cp) + 4n <= source.size) {
                    const maxStepsLeft = MAX_GNU_HASH_CHAIN_STEPS - steps;
                    const maxFileEntries = Number((source.size - BigInt(cp)) / 4n);
                    const batchEntries = Math.min(CHAIN_CHUNK_ENTRIES, maxStepsLeft, maxFileEntries);
                    if (batchEntries <= 0) break;
                    const chainBytes = await readChunk(BigInt(cp), batchEntries * 4);
                    const cr = new ByteView(chainBytes, { littleEndian });
                    for (let k = 0; k < batchEntries; k++) {
                      const chain = cr.u32(k * 4);
                      steps++;
                      if (chain & 1) { terminated = true; break; }
                      idx++; cp += 4;
                    }
                    if (terminated) break;
                  }
                  if (terminated) count = idx + 1;
                }
              }
            } catch {
              // ignore
            }
          }
        } else if (one(DT_HASH) != null) {
          const hashOff = vaToOffset(segments, one(DT_HASH));
          if (hashOff != null) {
            try {
              const probe = await readChunk(BigInt(hashOff), 8);
              const pr = new ByteView(probe, { littleEndian });
              count = pr.u32(4);
            } catch {
              // ignore
            }
          }
        }
        if (count != null) {
          const entSize = bits === 64 ? 24 : 16;
          addRange(symtabOff, count * entSize, 2, 'DT_SYMTAB-derived');
        }
      }
    }
  }

  // DT_STRTAB + DT_STRSZ
  const strtabVa = one(DT_STRTAB);
  const strsz = one(DT_STRSZ);
  if (strtabVa != null && strsz != null) {
    const strOff = vaToOffset(segments, strtabVa, strsz);
    if (strOff != null) {
      addRange(strOff, strsz, 2, 'DT_STRTAB');
    }
  }

  // DT_RELA + DT_RELASZ
  const relaVa = one(DT_RELA);
  const relasz = one(DT_RELASZ);
  if (relaVa != null && relasz != null) {
    const relaOff = vaToOffset(segments, relaVa, relasz);
    if (relaOff != null) addRange(relaOff, relasz, 2, 'DT_RELA');
  }

  // DT_REL + DT_RELSZ
  const relVa = one(DT_REL);
  const relsz = one(DT_RELSZ);
  if (relVa != null && relsz != null) {
    const relOff = vaToOffset(segments, relVa, relsz);
    if (relOff != null) addRange(relOff, relsz, 2, 'DT_REL');
  }

  // DT_JMPREL + DT_PLTRELSZ
  const jmprelVa = one(DT_JMPREL);
  const pltrelsz = one(DT_PLTRELSZ);
  if (jmprelVa != null && pltrelsz != null) {
    const jmprelOff = vaToOffset(segments, jmprelVa, pltrelsz);
    if (jmprelOff != null) addRange(jmprelOff, pltrelsz, 2, 'DT_JMPREL');
  }

  // DT_RELR + DT_RELRSZ
  const relrVa = one(DT_RELR);
  const relrsz = one(DT_RELRSZ);
  if (relrVa != null && relrsz != null) {
    const relrOff = vaToOffset(segments, relrVa, relrsz);
    if (relrOff != null) addRange(relrOff, relrsz, 2, 'DT_RELR');
  }

  // DT_VERSYM
  const versymVa = one(DT_VERSYM);
  if (versymVa != null) {
    const versymSec = sections.find((s) => s.type === SHT_GNU_versym);
    if (versymSec) {
      addRange(versymSec.offset, versymSec.size, 2, 'DT_VERSYM-sec');
    } else {
      const versymOff = vaToOffset(segments, versymVa);
      if (versymOff != null) {
        addClampedRange(versymOff, 64 * 1024, 2, 'DT_VERSYM');
      }
    }
  }

  // DT_VERNEED
  const verneedVa = one(DT_VERNEED);
  if (verneedVa != null) {
    const verneedSec = sections.find((s) => s.type === SHT_GNU_verneed);
    if (verneedSec) {
      addRange(verneedSec.offset, verneedSec.size, 2, 'DT_VERNEED-sec');
    } else {
      const verneedOff = vaToOffset(segments, verneedVa);
      if (verneedOff != null) {
        addClampedRange(verneedOff, 16 * 1024, 2, 'DT_VERNEED');
      }
    }
  }

  // DT_VERDEF
  const verdefVa = one(DT_VERDEF);
  if (verdefVa != null) {
    const verdefSec = sections.find((s) => s.type === SHT_GNU_verdef);
    if (verdefSec) {
      addRange(verdefSec.offset, verdefSec.size, 2, 'DT_VERDEF-sec');
    } else {
      const verdefOff = vaToOffset(segments, verdefVa);
      if (verdefOff != null) {
        addClampedRange(verdefOff, 16 * 1024, 2, 'DT_VERDEF');
      }
    }
  }

  // Deduplicate and filter by budget
  candidateRanges.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.offset < b.offset) return -1;
    if (a.offset > b.offset) return 1;
    return a.size - b.size;
  });

  // Coalesce intervals
  // Any gap < 64 KiB should be merged!
  const mergeSortedSpans = (left, right) => {
    if (right.length === 0) return left;
    if (left.length === 0) return right;
    const merged = [];
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      const next = (j >= right.length || (i < left.length && left[i].start <= right[j].start))
        ? left[i++]
        : right[j++];
      if (!merged.length) {
        merged.push({ start: next.start, end: next.end });
      } else {
        const last = merged[merged.length - 1];
        if (next.start <= last.end) {
          if (next.end > last.end) last.end = next.end;
        } else {
          merged.push({ start: next.start, end: next.end });
        }
      }
    }
    return merged;
  };

  // Seed admittedSpans with already-read metadata chunks so discovery reads are
  // neither double-counted against maxCachedBytes nor re-read from source.
  let preloadedSpans = [];
  for (const chunk of preloadedChunks) {
    const start = chunk.offset;
    const end = start + BigInt(chunk.bytes.byteLength);
    if (end > start) preloadedSpans.push({ start, end });
  }
  preloadedSpans.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  if (preloadedSpans.length > 1) {
    const mergedPreloaded = [preloadedSpans[0]];
    for (let i = 1; i < preloadedSpans.length; i++) {
      const last = mergedPreloaded[mergedPreloaded.length - 1];
      const cur = preloadedSpans[i];
      if (cur.start <= last.end) {
        if (cur.end > last.end) last.end = cur.end;
      } else {
        mergedPreloaded.push({ start: cur.start, end: cur.end });
      }
    }
    preloadedSpans = mergedPreloaded;
  }
  let preloadedUniqueBytes = 0;
  for (const span of preloadedSpans) preloadedUniqueBytes += Number(span.end - span.start);

  let admittedSpans = preloadedSpans.map((span) => ({ start: span.start, end: span.end }));
  let currentBudgetUsed = Math.max(preloadedUniqueBytes, metaBytesRead);
  let idx = 0;
  let budgetExhausted = false;

  while (idx < candidateRanges.length && !budgetExhausted) {
    const groupPriority = candidateRanges[idx].priority;
    const groupSpans = [];
    let prevIdx = 0;
    let groupMaxEnd = -1n;

    while (idx < candidateRanges.length && candidateRanges[idx].priority === groupPriority) {
      const item = candidateRanges[idx++];
      const start = item.offset;
      const end = start + BigInt(item.size);

      // Compute added bytes against already admitted spans in this priority group
      // (monotonically non-decreasing start) and prior priority groups.
      let overlap = 0n;
      let effStart = start;
      if (groupMaxEnd > start) {
        const groupOverlapEnd = groupMaxEnd < end ? groupMaxEnd : end;
        overlap += groupOverlapEnd - start;
        effStart = groupOverlapEnd;
      }

      if (effStart < end) {
        while (prevIdx < admittedSpans.length && admittedSpans[prevIdx].end <= effStart) {
          prevIdx++;
        }
        for (let p = prevIdx; p < admittedSpans.length; p++) {
          const span = admittedSpans[p];
          if (span.start >= end) break;
          const lo = span.start > effStart ? span.start : effStart;
          const hi = span.end < end ? span.end : end;
          if (hi > lo) overlap += hi - lo;
        }
      }

      const additional = item.size - Number(overlap);
      if (additional <= 0) continue;
      if (currentBudgetUsed + additional > maxCachedBytes) {
        // Exceeds budget; skip this range so smaller essential ranges can still fit
        continue;
      }

      currentBudgetUsed += additional;
      if (end > groupMaxEnd) groupMaxEnd = end;
      if (!groupSpans.length) {
        groupSpans.push({ start, end });
      } else {
        const last = groupSpans[groupSpans.length - 1];
        if (start <= last.end) {
          if (end > last.end) last.end = end;
        } else {
          groupSpans.push({ start, end });
        }
      }
    }

    admittedSpans = mergeSortedSpans(admittedSpans, groupSpans);
  }

  // Now coalesce adjacent spans where gap < GAP_MERGE_THRESHOLD
  // BUT only if merging does not exceed remaining maxCachedBytes!
  if (admittedSpans.length > 1) {
    const coalesced = [admittedSpans[0]];
    for (let i = 1; i < admittedSpans.length; i++) {
      const prev = coalesced[coalesced.length - 1];
      const cur = admittedSpans[i];
      const gap = Number(cur.start - prev.end);
      if (gap >= 0 && gap < GAP_MERGE_THRESHOLD && currentBudgetUsed + gap <= maxCachedBytes) {
        currentBudgetUsed += gap;
        prev.end = cur.end;
      } else {
        coalesced.push({ start: cur.start, end: cur.end });
      }
    }
    admittedSpans = coalesced;
  }

  // Subtract already-read preloaded spans so we never re-read header/phdr/shdr/shstrtab/dynamic buffers.
  const toReadSpans = [];
  let preIdx = 0;
  for (const span of admittedSpans) {
    let cursor = span.start;
    while (preIdx < preloadedSpans.length && preloadedSpans[preIdx].end <= cursor) {
      preIdx++;
    }
    let p = preIdx;
    while (cursor < span.end && p < preloadedSpans.length) {
      const pre = preloadedSpans[p];
      if (pre.start >= span.end) break;
      if (pre.start > cursor) {
        toReadSpans.push({ start: cursor, end: pre.start });
      }
      if (pre.end > cursor) cursor = pre.end;
      if (pre.end <= span.end) p++;
      else break;
    }
    if (cursor < span.end) {
      toReadSpans.push({ start: cursor, end: span.end });
    }
  }

  // Now execute reads respecting source.maxReadLength, maxPageSize, and return array of { offset, bytes }
  const maxReads = options.maxReads ?? 4096;
  for (const span of toReadSpans) {
    let cursor = span.start;
    while (cursor < span.end) {
      if (readsUsed >= maxPrefetchReads || preloadedChunks.length >= maxReads) break;
      const remainingByteBudget = maxCachedBytes - metaBytesRead;
      if (remainingByteBudget <= 0) break;
      const spanRem = span.end - cursor;
      const take = Number(spanRem > BigInt(maxReadLimit) ? BigInt(maxReadLimit) : spanRem);
      const boundedTake = Math.min(take, remainingByteBudget);
      if (boundedTake <= 0) break;
      const bytes = await readChunk(cursor, boundedTake);
      cursor += BigInt(bytes.byteLength);
    }
    if (readsUsed >= maxPrefetchReads || preloadedChunks.length >= maxReads || metaBytesRead >= maxCachedBytes) break;
  }

  return preloadedChunks;
}
