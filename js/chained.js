/*
 * Modern Mach-O binaries can leave undefined nlist names empty and keep the
 * real import names only in LC_DYLD_CHAINED_FIXUPS.  The worker historically
 * relied on LC_DYSYMTAB, which made every __stub anonymous in such binaries.
 *
 * This module is deliberately independent from worker.js so the browser and
 * the Node accuracy harness use the exact same recovery path.
 */

import { chainedPointerReservedBitsReason } from './binary/macho-chained-pointer.js';
import { decodeChainedPointer } from './binary/macho-dyld.js';

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_SEGMENT_64 = 0x19;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;
const S_SYMBOL_STUBS = 0x8;
const MAX_LOAD_COMMAND_BYTES = 4 * 1024 * 1024;
const MAX_FIXUP_BYTES = 16 * 1024 * 1024;
const MAX_CHAINED_IMPORTS = 250_000;
const MAX_STUB_BYTES = 8 * 1024 * 1024;
const MAX_STUBS = 80_000;
const MAX_SUPPLEMENTAL_READ_BYTES = 32 * 1024 * 1024;
const MAX_DECODED_IMPORT_NAME_BYTES = 8 * 1024 * 1024;
const IMPORT_NAME_CACHE_ENTRY_BYTES = 64;

const PTR_ARM64E = new Set([1, 7, 9, 10]);
const PTR_ARM64E_24 = 12;
const PTR_64 = new Set([2, 6]);

async function bytes(file, start, length) {
  const a = Number(start);
  const end = Math.min(file.size, a + Number(length));
  if (!(a >= 0) || end <= a) return new Uint8Array(0);
  return new Uint8Array(await file.slice(a, end).arrayBuffer());
}

function ascii(u8, off, len) {
  let end = off;
  const max = Math.min(u8.length, off + len);
  while (end < max && u8[end]) end++;
  let out = '';
  for (let i = off; i < end; i++) out += String.fromCharCode(u8[i]);
  return out;
}

let utf8StrictDecoder = null;
function getUtf8StrictDecoder() {
  if (!utf8StrictDecoder) utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return utf8StrictDecoder;
}

function utf8z(u8, off, reserveDecoded = null) {
  if (!(off >= 0) || off >= u8.length) return null;
  let end = off;
  while (end < u8.length && u8[end]) end++;
  /* A chained-fixups import name is a NUL-terminated canonical UTF-8 string.
     A scan that reaches the payload end without a terminator is
     truncated/malformed input (#5217), and a byte sequence the strict decoder
     rejects must not launder into U+FFFD replacement characters (#5656):
     both fail closed instead of minting a symbol. ignoreBOM keeps a leading
     U+FEFF in the decoded name — the default strips it and the published
     name would no longer match the pool bytes. */
  if (end >= u8.length) return null;
  // TextDecoder materializes a JS UTF-16 string. Its retained representation is
  // bounded by two bytes per input byte, so admit that conservative upper bound
  // before decode rather than allocating first and charging afterwards (#8739).
  if (reserveDecoded && !reserveDecoded((end - off) * 2)) return null;
  try { return getUtf8StrictDecoder().decode(u8.subarray(off, end)); }
  catch { return null; }
}

function createImportNameResolver(raw, symbolsOffset, nameOffsets) {
  const decodedNames = new Map();
  let retainedBytes = 0;
  let exhausted = false;
  const reserve = (amount) => {
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_DECODED_IMPORT_NAME_BYTES - retainedBytes) {
      exhausted = true;
      return false;
    }
    retainedBytes += amount;
    return true;
  };
  return {
    count: nameOffsets.length,
    get exhausted() { return exhausted; },
    get retainedBytes() { return retainedBytes; },
    resolve(ordinal) {
      if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= nameOffsets.length) return null;
      const poolOffset = symbolsOffset + nameOffsets[ordinal];
      if (decodedNames.has(poolOffset)) return decodedNames.get(poolOffset);
      // Bound both the offset-keyed cache fan-out and the decoded string before
      // either is retained. Invalid/unterminated names are cached as null so
      // repeated malformed aliases do not re-scan the pool tail.
      if (!reserve(IMPORT_NAME_CACHE_ENTRY_BYTES)) return null;
      const name = utf8z(raw, poolOffset, reserve);
      if (exhausted) return null;
      decodedNames.set(poolOffset, name);
      return name;
    },
  };
}

function u32be(dv, off) { return dv.getUint32(off, false); }

const MACHO64_VM_LIMIT = 1n << 64n;

function validMachOVmRange(vmaddr, vmsize) {
  return vmaddr >= 0n && vmsize >= 0n
    && vmaddr < MACHO64_VM_LIMIT && vmsize < MACHO64_VM_LIMIT
    && vmaddr <= MACHO64_VM_LIMIT - vmsize;
}

function rangeWithin(start, size, parentStart, parentSize) {
  return size >= 0n && start >= parentStart && start - parentStart <= parentSize && size <= parentSize - (start - parentStart);
}

function stubSectionWithinSegment(segment, addr, size, fileoff) {
  return segment?.validVmRange !== false
    && !!segment?.validFileRange
    && rangeWithin(addr, size, segment.vmaddr, segment.vmsize)
    && rangeWithin(fileoff, size, segment.fileoff, segment.filesize);
}

/** Return the bounded active architecture slice. */
async function sliceOffset(file, sliceIndex) {
  if (sliceIndex != null) {
    if (typeof sliceIndex !== 'number' || !Number.isSafeInteger(sliceIndex) || sliceIndex < 0) {
      return null;
    }
  }
  const head = await bytes(file, 0, 8);
  if (head.length < 4) return null;
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (dv.getUint32(0, true) === MH_MAGIC_64) {
    return sliceIndex == null || sliceIndex === 0 ? { base:0n, size:BigInt(file.size) } : null;
  }
  const be = dv.getUint32(0, false);
  if (be !== FAT_MAGIC && be !== FAT_MAGIC_64 || head.length < 8) return null;
  const n = u32be(dv, 4), idx = sliceIndex ?? 0;
  if (idx >= n || n > 64) return null;
  const wide = be === FAT_MAGIC_64, entry = wide ? 32 : 20;
  const table = await bytes(file, 0, 8 + n * entry);
  if (table.length < 8 + n * entry) return null;
  const tdv = new DataView(table.buffer, table.byteOffset, table.byteLength), p = 8 + idx * entry;
  const base = wide ? tdv.getBigUint64(p + 8, false) : BigInt(tdv.getUint32(p + 8, false));
  const size = wide ? tdv.getBigUint64(p + 16, false) : BigInt(tdv.getUint32(p + 12, false));
  const total = BigInt(file.size);
  if (size <= 0n || base > total || size > total - base) return null;
  return { base, size };
}

async function parseImage(file, sliceIndex) {
  const slice = await sliceOffset(file, sliceIndex);
  if (slice == null) return null;
  const { base, size: sliceSize } = slice;
  const h = await bytes(file, base, 32);
  if (h.length < 32) return null;
  let dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
  if (dv.getUint32(0, true) !== MH_MAGIC_64) return null;
  const ncmds = dv.getUint32(16, true);
  const sizeofcmds = dv.getUint32(20, true);
  if (!ncmds || ncmds > 10000 || sizeofcmds > MAX_LOAD_COMMAND_BYTES || BigInt(32 + sizeofcmds) > sliceSize) return null;

  const raw = await bytes(file, base, 32 + sizeofcmds);
  if (raw.length < 32) return null;
  dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const segments = [];
  const stubs = [];
  const sections = [];
  const filetype = dv.getUint32(12, true);
  let fixups = null;
  let p = 32;
  const end = Math.min(raw.length, 32 + sizeofcmds);

  for (let ci = 0; ci < ncmds && p + 8 <= end; ci++) {
    const cmd = dv.getUint32(p, true);
    const size = dv.getUint32(p + 4, true);
    if (size < 8 || p + size > end) break;
    if (cmd === LC_SEGMENT_64 && size >= 72) {
      const name = ascii(raw, p + 8, 16);
      const vmaddr = dv.getBigUint64(p + 24, true);
      const vmsize = dv.getBigUint64(p + 32, true);
      const fileoff = dv.getBigUint64(p + 40, true);
      const filesize = dv.getBigUint64(p + 48, true);
      const maxprot = dv.getUint32(p + 56, true);
      const initprot = dv.getUint32(p + 60, true);
      const nsects = dv.getUint32(p + 64, true);
      const segFlags = dv.getUint32(p + 68, true);
      const segIndex = segments.length;
      const validFileRange = fileoff <= sliceSize && filesize <= sliceSize - fileoff;
      const validVmRange = validMachOVmRange(vmaddr, vmsize);
      segments.push({ name, vmaddr, vmsize, fileoff, filesize, maxprot, initprot, flags: segFlags, validFileRange, validVmRange });
      let q = p + 72;
      for (let si = 0; si < nsects && q + 80 <= p + size; si++, q += 80) {
        const section = ascii(raw, q, 16);
        const addr = dv.getBigUint64(q + 32, true);
        const secSize = dv.getBigUint64(q + 40, true);
        const offset = BigInt(dv.getUint32(q + 48, true));
        const flags = dv.getUint32(q + 64, true);
        // S_ZEROFILL, S_GB_ZEROFILL and S_THREAD_LOCAL_ZEROFILL have no bytes.
        const zerofill = [0x1, 0xc, 0x12].includes(flags & 0xff);
        const reserved2 = dv.getUint32(q + 72, true);
        const stubSize = BigInt(reserved2);
        const segment = segments[segIndex];
        sections.push({ segment: name, section, addr, size: secSize, segIndex, offset, segFlags, initprot, maxprot, zerofill });
        if ((flags & 0xff) === S_SYMBOL_STUBS && secSize > 0n &&
            reserved2 >= 8 && reserved2 % 4 === 0 &&
            stubSize <= secSize && secSize % stubSize === 0n &&
            stubSectionWithinSegment(segment, addr, secSize, offset)) {
          stubs.push({ section, addr, size: secSize, fileoff: offset, stubSize: reserved2, segIndex });
        }
      }
    } else if (cmd === LC_DYLD_CHAINED_FIXUPS && size >= 16) {
      fixups = { dataoff: BigInt(dv.getUint32(p + 8, true)), datasize: dv.getUint32(p + 12, true) };
    }
    p += size;
  }
  return { base, sliceSize, filetype, segments, sections, stubs, fixups };
}

function parseImportNames(raw) {
  if (raw.length < 28) return null;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = dv.getUint32(0, true);
  const startsOffset = dv.getUint32(4, true);
  const importsOffset = dv.getUint32(8, true);
  const symbolsOffset = dv.getUint32(12, true);
  const count = dv.getUint32(16, true);
  const format = dv.getUint32(20, true);
  const symbolsFormat = dv.getUint32(24, true);
  if (version !== 0 || symbolsFormat !== 0 || count > MAX_CHAINED_IMPORTS || startsOffset >= raw.length ||
      importsOffset >= raw.length || symbolsOffset >= raw.length) return null;

  const stride = format === 1 ? 4 : format === 2 ? 8 : format === 3 ? 16 : 0;
  if (!stride || importsOffset + count * stride > raw.length) return null;
  // Import records are cheap metadata. Keep only ordinal -> pool offset here;
  // decoding before chain membership is known can retain megabytes of names
  // that can never contribute supplemental output (#8739).
  const nameOffsets = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const p = importsOffset + i * stride;
    if (format === 1 || format === 2) {
      const word = dv.getUint32(p, true);
      nameOffsets[i] = word >>> 9;
    } else {
      const word = dv.getBigUint64(p, true);
      nameOffsets[i] = Number((word >> 32n) & 0xffffffffn);
    }
  }

  /* starts_in_image uses the Mach-O segment order.  Keep the pointer format
     plus the full dyld_chained_starts_in_segment structure here: a GOT slot
     only carries a chained fixup if it is reachable through page_start[]/next
     chain walks (#5388) — the pointer format alone proves nothing. */
  const formats = new Map();
  const starts = new Map();
  const MAX_STARTS_POOL_ENTRIES = 1_000_000;
  let totalPoolEntries = 0;
  const parsedByOffset = new Map();
  const unchained = new Set();
  if (startsOffset + 4 <= raw.length) {
    const segCount = dv.getUint32(startsOffset, true);
    if (segCount <= 4096 && startsOffset + 4 + segCount * 4 <= raw.length) {
      for (let i = 0; i < segCount; i++) {
        const rel = dv.getUint32(startsOffset + 4 + i * 4, true);
        if (!rel) { unchained.add(i); continue; }
        const s = startsOffset + rel;
        if (parsedByOffset.has(s)) {
          const cached = parsedByOffset.get(s);
          if (cached) {
            formats.set(i, cached.pointerFormat);
            starts.set(i, cached);
          }
          continue;
        }
        if (s + 22 > raw.length) { parsedByOffset.set(s, null); continue; }
        const structSize = dv.getUint32(s, true);
        const pageSize = dv.getUint16(s + 4, true);
        const pointerFormat = dv.getUint16(s + 6, true);
        const pageCount = dv.getUint16(s + 20, true);
        if (structSize < 22 || s + structSize > raw.length) { parsedByOffset.set(s, null); continue; }
        if (22 + pageCount * 2 > structSize) { parsedByOffset.set(s, null); continue; }
        if (pageSize !== 0x1000 && pageSize !== 0x4000) { parsedByOffset.set(s, null); continue; }
        const trailing = structSize - 22 - pageCount * 2;
        if (trailing % 2 !== 0) { parsedByOffset.set(s, null); continue; } // multi-start pool must be uint16-aligned
        const poolLen = pageCount + trailing / 2;
        if (totalPoolEntries + poolLen > MAX_STARTS_POOL_ENTRIES) break;
        totalPoolEntries += poolLen;
        /* dyld resolves a DYLD_CHAINED_PTR_START_MULTI entry against the
           combined page_start[] array (MachOLayout.cpp indexes
           segInfo->page_start[overflowIndex]), so keep the trailing entries
           and the page_start[] entries in one array (#5388 review). */
        const pool = new Array(poolLen);
        for (let pg = 0; pg < pageCount; pg++) pool[pg] = dv.getUint16(s + 22 + pg * 2, true);
        for (let oi = 0; oi < trailing / 2; oi++) pool[pageCount + oi] = dv.getUint16(s + 22 + pageCount * 2 + oi * 2, true);
        const entry = { pointerFormat, pageSize, pageCount, pool };
        parsedByOffset.set(s, entry);
        formats.set(i, pointerFormat);
        starts.set(i, entry);
      }
    }
  }
  /* Formats 2 and 3 carry an addend beside the name; a nonzero one means the
     slot does not hold the symbol's own address. */
  const importAddend = (ordinal) => {
    const at = importsOffset + ordinal * stride;
    return format === 2 ? BigInt(dv.getInt32(at + 4, true)) : format === 3 ? dv.getBigUint64(at + 8, true) : 0n;
  };
  return { names: createImportNameResolver(raw, symbolsOffset, nameOffsets), importAddend, formats, starts, unchained };
}

/* `next` field position/stride per pointer format, mirroring dyld's
   fixup-chains pointer layouts (cf. macho-dyld.js decodeChainedPointer). */
function chainNext(raw, format) {
  if (format === 2 || format === 6) return { next: Number((raw >> 51n) & 0xfffn), stride: 4 };
  if (format === 1 || format === 7 || format === 9 || format === 10 || format === 12) {
    // dyld strideSize(): ARM64E/USERLAND/USERLAND24 (1/9/12) = 8, KERNEL/FIRMWARE (7/10) = 4.
    return { next: Number((raw >> 51n) & 0x7ffn), stride: (format === 1 || format === 9 || format === 12) ? 8 : 4 };
  }
  return null;
}

function sign21(v) { return (v & 0x100000) ? v - 0x200000 : v; }

function stubInterveningPreservesBase(w, baseReg) {
  if (w === 0xd503201f) return true; // NOP.
  if (((w & 0xffe0ffe0) >>> 0) === 0xaa0003e0) {
    return (w & 31) !== baseReg; // MOV Xd, Xm (ORR alias).
  }
  return false;
}

/** Decode the GOT slot loaded by a conventional arm64 Mach-O stub. */
function stubSlot(code, off, pc, stubSize, dv = new DataView(code.buffer, code.byteOffset, code.byteLength)) {
  const words = Math.min(Math.floor(stubSize / 4), 5);
  let page = null;
  let baseReg = -1;
  for (let i = 0; i < words && off + i * 4 + 4 <= code.length; i++) {
    const w = dv.getUint32(off + i * 4, true);
    const at = pc + BigInt(i * 4);
    if (((w & 0x9f000000) >>> 0) === 0x90000000) {
      const rd = w & 31;
      if (rd === 31) {
        page = null;
        baseReg = -1;
        continue;
      }
      const imm = sign21((((w >>> 5) & 0x7ffff) << 2) | ((w >>> 29) & 3));
      page = (at & ~0xfffn) + BigInt(imm) * 0x1000n;
      baseReg = rd;
      continue;
    }
    if (page != null && ((w & 0xff800000) >>> 0) === 0x91000000) {
      const shift = (w >>> 22) & 1;
      const imm12 = (w >>> 10) & 0xfff;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      if (rn === baseReg && baseReg !== -1) {
        if (rd === 31) {
          page = null;
          baseReg = -1;
        } else {
          page += BigInt(imm12 << (shift ? 12 : 0));
          baseReg = rd;
        }
      } else if (rd === baseReg) {
        page = null;
        baseReg = -1;
      }
      continue;
    }
    if (page != null && ((w & 0xffc00000) >>> 0) === 0xf9400000) {
      const rn = (w >>> 5) & 31;
      if (rn === baseReg) {
        const imm12 = (w >>> 10) & 0xfff;
        return page + BigInt(imm12 * 8);
      }
      if ((w & 31) === baseReg) {
        page = null;
        baseReg = -1;
      }
      continue;
    }
    if (page != null && !stubInterveningPreservesBase(w, baseReg)) {
      page = null;
      baseReg = -1;
    }
  }
  return null;
}

function bindOrdinal(raw, pointerFormat) {
  if (chainedPointerReservedBitsReason(raw, pointerFormat)) return null;
  if (PTR_64.has(pointerFormat)) {
    if (((raw >> 63n) & 1n) === 0n) return null;
    return Number(raw & 0xffffffn);
  }
  if (PTR_ARM64E.has(pointerFormat)) {
    if (((raw >> 62n) & 1n) === 0n) return null;
    return Number(raw & 0xffffn);
  }
  if (pointerFormat === PTR_ARM64E_24) {
    if (((raw >> 62n) & 1n) === 0n) return null;
    return Number(raw & 0xffffffn);
  }
  return null;
}

/**
 * Decode `dyld_chained_starts_in_segment` fields for the owning segment.
 * @param {bigint} slot
 * @param {{ vmaddr: bigint }} seg
 */
function segmentStarts(starts, segIndex, slot, seg) {
  const st = starts.get(segIndex);
  if (!st) return null;
  const delta = slot - seg.vmaddr;
  const page = Number(delta / BigInt(st.pageSize));
  if (page < 0 || page >= st.pageCount) return null;
  const start = st.pool[page];
  if (start === 0xffff) return null; // dyld: DYLD_CHAINED_PTR_START_NONE — the page holds no fixups
  const chainStarts = [];
  if (start & 0x8000) {
    let oi = start & 0x7fff;
    /* The trailing chain_starts[] area begins at combined pool index
       pageCount; a MULTI index that points back into the page_start[] domain
       self-references the page's own marker and proves nothing (#5388
       review). */
    if (oi < st.pageCount || oi >= st.pool.length) return undefined;
    let terminated = false;
    for (let guard = 0; guard < 4096 && oi < st.pool.length; guard++, oi++) {
      const x = st.pool[oi];
      chainStarts.push(x & 0x7fff);
      if (x & 0x8000) { terminated = true; break; }
    }
    if (!terminated) return undefined; // malformed multi-start list fails closed
  } else {
    chainStarts.push(start);
  }
  return { st, page, chainStarts };
}

function segmentFor(segments, addr) {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (s.validVmRange === false) continue;
    if (addr >= s.vmaddr && addr < s.vmaddr + s.vmsize) return { s, i };
  }
  return null;
}

/** @param {(bytes: number) => boolean} [takeRead] */
function makeBlockReader(file, takeRead = () => true) {
  const BLOCK = 64 * 1024;
  const cache = new Map();
  return async (off) => {
    const n = Number(off);
    if (!(n >= 0) || n + 8 > file.size) return null;
    const bi = Math.floor(n / BLOCK);
    let entry = cache.get(bi);
    if (!entry) {
      const blockStart = bi * BLOCK;
      const blockBytes = Math.min(BLOCK, file.size - blockStart);
      if (!takeRead(blockBytes)) return null;
      const b = await bytes(file, blockStart, blockBytes);
      entry = { bytes: b, dv: new DataView(b.buffer, b.byteOffset, b.byteLength) };
      cache.set(bi, entry);
      while (cache.size > 8) cache.delete(cache.keys().next().value);
    }
    const p = n - bi * BLOCK;
    if (p + 8 > entry.bytes.length) {
      if (!takeRead(8)) return null;
      const exact = await bytes(file, n, 8);
      if (exact.length < 8) return null;
      return new DataView(exact.buffer, exact.byteOffset, 8).getBigUint64(0, true);
    }
    return entry.dv.getBigUint64(p, true);
  };
}

/**
 * Walk one fixup chain and collect its member slot VM addresses.  The whole
 * chain is validated before any membership claim: returns the member set on a
 * cleanly terminated chain, or null when the chain is malformed (out-of-page
 * next, non-positive step, unreadable or non-file-backed fixup, iteration
 * guard) — a malformed chain proves membership for nothing (#5388).
 */
async function chainMembers(st, page, chainStart, seg, read64, base, pageMemo = null, workBudget = null) {
  const pageSize = BigInt(st.pageSize);
  const pageStart = seg.vmaddr + BigInt(page) * pageSize;
  const pageVmEnd = pageStart + pageSize < seg.vmaddr + BigInt(seg.vmsize)
    ? pageStart + pageSize
    : seg.vmaddr + BigInt(seg.vmsize);
  if (chainStart < 0 || BigInt(chainStart) + 8n > pageVmEnd - pageStart) return null;
  let address = pageStart + BigInt(chainStart);
  const validNodes = pageMemo?.valid ?? null;
  const invalidNodes = pageMemo?.invalid ?? null;
  if (invalidNodes?.has(address)) return null;
  if (validNodes?.has(address)) return validNodes;
  const members = new Set();
  const markInvalid = () => {
    if (invalidNodes) for (const m of members) invalidNodes.add(m);
    return null;
  };
  const markValid = () => {
    if (validNodes) {
      for (const m of members) validNodes.add(m);
      return validNodes;
    }
    return members;
  };
  for (let guard = 0; guard < 100000; guard++) {
    if (workBudget) {
      if (workBudget.steps >= workBudget.limit) { workBudget.exhausted = true; return null; }
      workBudget.steps += 1;
    }
    if (invalidNodes?.has(address)) return markInvalid();
    if (validNodes?.has(address)) return markValid();
    if (members.has(address)) return markInvalid();
    const fileOff = base + seg.fileoff + (address - seg.vmaddr);
    if (fileOff + 8n > base + seg.fileoff + seg.filesize) return markInvalid();
    const ptr = await read64(fileOff);
    if (ptr == null) return markInvalid();
    if (chainedPointerReservedBitsReason(ptr, st.pointerFormat)) return markInvalid();
    members.add(address);
    const d = chainNext(ptr, st.pointerFormat);
    if (d == null) return markInvalid();
    if (d.next === 0) return markValid();
    const step = BigInt(d.next) * BigInt(d.stride);
    if (step <= 0n) return markInvalid();
    const next = address + step;
    if (next + 8n > pageVmEnd) return markInvalid(); // chain leaves its page
    address = next;
  }
  return markInvalid();
}

/**
 * Read the raw chained pointer stored at `slot`, or null when the slot is not
 * proven to be a fixup. `exhausted()` reports a spent read/work budget; the
 * caller must then discard its batch.
 */
function createSlotPointerReader(image, imports, read64, workBudget, exhausted) {
  /* Page-scoped membership memo: many slots converge on the same page,
     so cache per (segment, page, chainStart) — a validated member Set (chain
     walked clean) or null (malformed chain). Malformed stays scoped to its
     own chainStart, never collapsed into a page-wide invalid flag (#5388
     review). */
  const chainMembersCache = new Map();
  const pageChainMemo = new Map();
  /** @param {bigint} slot */
  return async (slot) => {
    const hit = segmentFor(image.segments, slot);
    if (!hit || hit.s.validFileRange === false) return null;
    const delta = slot - hit.s.vmaddr;
    if (delta < 0n || delta + 8n > hit.s.filesize) return null;
    const format = imports.formats.get(hit.i);
    // #10208 (patch-emulate-ux): null proves a non-member. Undefined
    // leaves membership unknown to the emulator. Both are nameless.
    if (format == null) return imports.unchained.has(hit.i) ? null : undefined;
    /* A slot carries a chained fixup only when the segment's starts
       structure declares fixups on its page AND the slot lies on one of
       that page's chains (#5388).  START_NONE pages, off-chain slots and
       malformed chains must never launder raw bytes into an import name. */
    const segStarts = segmentStarts(imports.starts, hit.i, slot, hit.s);
    if (segStarts == null) return segStarts;
    const pageKey = `${hit.i}:${segStarts.page}`;
    let pageMemo = pageChainMemo.get(pageKey);
    if (!pageMemo) {
      pageMemo = { valid: new Set(), invalid: new Set() };
      pageChainMemo.set(pageKey, pageMemo);
    }
    let member = pageMemo.valid.has(slot);
    let incomplete = false;
    if (!member) {
      for (const chainStart of segStarts.chainStarts) {
        const cacheKey = `${pageKey}:${chainStart}`;
        let members = chainMembersCache.get(cacheKey);
        if (members === undefined) {
          members = await chainMembers(segStarts.st, segStarts.page, chainStart, hit.s, read64, image.base, pageMemo, workBudget);
          if (exhausted()) return undefined;
          chainMembersCache.set(cacheKey, members);
        }
        /* A malformed chain proves no membership for its own start only; a
           later independent multi-start chain may still cover the slot. */
        if (members === null) incomplete = true;
        else if (members.has(slot)) { member = true; break; }
      }
    }
    if (!member) return incomplete ? undefined : null;
    const ptr = await read64(image.base + hit.s.fileoff + (slot - hit.s.vmaddr));
    return ptr == null || exhausted() ? undefined : { ptr, format };
  };
}

/** Read the bounded LC_DYLD_CHAINED_FIXUPS payload, or null when it is absent or unusable. */
async function readFixupPayload(file, image) {
  if (!image.fixups || image.fixups.datasize > MAX_FIXUP_BYTES) return null;
  const size = BigInt(image.fixups.datasize);
  if (image.fixups.dataoff > image.sliceSize || size > image.sliceSize - image.fixups.dataoff) return null;
  return bytes(file, image.base + image.fixups.dataoff, image.fixups.datasize);
}

const MH_OBJECT = 1;
const SLOT_READS_PER_BATCH = 16 * 1024 * 1024;
const TABLE_BYTES_PER_QUESTION = 256 * 1024 * 1024;
const MAX_RELATIVE_TABLE = 32 * 1024 * 1024;
const SLOT_CHAIN_STEPS_PER_BATCH = 250_000;

/*
 * Which words of a table in __TEXT are signed distances to a target, and which
 * are flags, counts or sizes: 0x000c0001 in a field descriptor is a class of
 * 12-byte records, not a pointer 768 KiB ahead. Returns a test for one byte
 * offset, or null when the table does not have the expected layout.
 */
const RELATIVE_TABLES = {
  // Relative method lists: { entsize | flags, count } { name, types, imp } * count.
  __objc_methlist: (view) => walkTable(view, (p) => {
    const size = view.getUint32(p, true), count = view.getUint32(p + 4, true);
    if (!(size & 0x80000000) || (size & 0xfffc) !== 12 || p + 8 + count * 12 > view.byteLength) return null;
    return { end:p + 8 + count * 12, is:(o) => o >= 8 };
  }),
  // { type, superclass, kind | record size, count } { flags, type, name } * count.
  __swift5_fieldmd: (view) => walkTable(view, (p) => {
    const size = view.getUint16(p + 10, true), count = view.getUint32(p + 12, true);
    if (size !== 12 || p + 16 + count * 12 > view.byteLength) return null;
    return { end:p + 16 + count * 12, is:(o) => o < 8 || (o >= 16 && (o - 16) % 12 !== 0) };
  }),
  // { conforming type, protocol, count, record size } { name, substituted type } * count.
  __swift5_assocty: (view) => walkTable(view, (p) => {
    const count = view.getUint32(p + 8, true), size = view.getUint32(p + 12, true);
    if (size !== 8 || p + 16 + count * 8 > view.byteLength) return null;
    return { end:p + 16 + count * 8, is:(o) => o < 8 || o >= 16 };
  }),
  __swift5_types: () => () => true,
  __swift5_protos: () => () => true,
  __swift5_proto: () => () => true,
  // Context descriptors { flags, parent, name, ... }: the name of a module,
  // protocol, class, struct or enum. The version byte of the flags is 0.
  __constg_swiftt: contextNames,
  __const: contextNames,
};
function contextNames(view) {
  return (i) => {
    if (i < 8) return false;
    const flags = view.getUint32(i - 8, true);
    // A module has no parent. Without that, any zero word would do.
    if (flags === 0 && view.getUint32(i - 4, true) !== 0) return false;
    return (flags & 0xff00) === 0 && [0, 3, 16, 17, 18].includes(flags & 31) && (flags & 0x20) === 0;
  };
}
function walkTable(view, entryAt) {
  const starts = [], entries = [];
  for (let p = 0; p + 16 <= view.byteLength;) {
    const entry = entryAt(p);
    // Lists are aligned to 8 bytes, so one zero word can stand between two.
    if (!entry) {
      if (view.getUint32(p, true) !== 0) return null;
      p += 4;
      continue;
    }
    starts.push(p); entries.push(entry);
    p = entry.end;
  }
  return (i) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] <= i) lo = mid + 1; else hi = mid; }
    return lo > 0 && i < entries[lo - 1].end && entries[lo - 1].is(i - starts[lo - 1]);
  };
}

const SLOT_ROLES = { __objc_selrefs:'selector', __objc_classrefs:'class', __objc_superrefs:'class', __objc_protorefs:'protocol' };

/**
 * What code names when it uses this pointer slot, or null for a plain table entry.
 * @param {{ section: string, addr: bigint }} table
 * @param {bigint} site
 */
function slotObject(table, site) {
  // struct __CFString { isa, flags, characters, length }: 32 bytes each.
  if (table.section === '__cfstring') return (site - table.addr) % 32n === 16n ? { address:site - 16n, role:'string-object' } : null;
  const role = SLOT_ROLES[table.section];
  return role ? { address:site, role } : null;
}

/**
 * Exact pointer reads from one Mach-O image: what dyld stores at a data slot,
 * and the sections that say what the slot is for. Shares the chain-membership
 * proof with the stub recovery above. Returns null when nothing can be proven:
 * not a 64-bit Mach-O, or an unlinked object whose slots are relocations.
 *
 * `beginBatch()` renews the read and chain-walk limits, so a long session never
 * runs dry while one request stays bounded.
 */
export async function openMachOSlots(file, sliceIndex = 0) {
  if (!file || typeof file.slice !== 'function') return null;
  const image = await parseImage(file, sliceIndex);
  if (!image || image.filetype === MH_OBJECT) return null;
  const header = image.segments.find((s) => s.fileoff === 0n && s.filesize > 0n);
  const work = { steps: 0, limit: SLOT_CHAIN_STEPS_PER_BATCH, exhausted: false };
  let readLeft = SLOT_READS_PER_BATCH;
  const take = (amount) => {
    if (amount > readLeft) return false;
    readLeft -= amount;
    return true;
  };
  const read64 = makeBlockReader(file, take);
  const payload = await readFixupPayload(file, image);
  const imports = payload ? parseImportNames(payload) : null;
  // A walk cut short by the batch limit must not be remembered as malformed.
  const freshPointerReader = () => (imports
    ? createSlotPointerReader(image, imports, read64, work, () => work.exhausted || readLeft < 64 * 1024) : null);
  let slotPointer = freshPointerReader();
  /** @param {bigint} addr @param {number} length */
  const inFile = (addr, length) => {
    const hit = segmentFor(image.segments, addr);
    if (!hit || hit.s.validFileRange === false) return null;
    /** @type {bigint} */
    const delta = addr - hit.s.vmaddr;
    return delta + BigInt(length) <= hit.s.filesize ? hit.s : null;
  };
  const readMapped = async (addr, length) => {
    const seg = inFile(addr, length);
    if (!seg) return null;
    const out = await bytes(file, image.base + seg.fileoff + (addr - seg.vmaddr), length);
    return out.length === length ? out : null;
  };
  const rebase = (target) => (target != null && inFile(target, 1) ? { kind: 'rebase', target } : null);
  return Object.freeze({
    // #10208: an oversized payload or import table is not an empty chain.
    hasChainMetadata: !!slotPointer,
    beginBatch() {
      if (work.exhausted || readLeft < 64 * 1024) slotPointer = freshPointerReader();
      work.steps = 0;
      work.exhausted = false;
      readLeft = SLOT_READS_PER_BATCH;
    },
    // REG-MACHO-DATA-XREF (tests/issue-5388-chained-fixups-chain-membership.mjs).
    // A packed value like 0x100000000772f0 is only a candidate. The same
    // value outside a dyld chain proves nothing, and a verified pointer at
    // 0x102304698 is evidence of a reference, not a call instruction.
    // REG-DATA-XREF-TEXT (tests/macho-data-xref-text.test.mjs). A class name at
    // 0x1017 is used by __objc_const, a @"text" by __cfstring, a type string by
    // __objc_methlist. Those tables were not read, and an odd address was even
    // reported as completely searched with no reference.
    async dataReferencesTo(target, limit, signal) {
      signal?.throwIfAborted();
      const sites = [], objects = [];
      const answer = (status) => ({ sites, ...(objects.length && { objects }), ...status });
      if (typeof target !== 'bigint' || target < 0n) return answer({ complete:true });
      // REG-DATA-XREF-TEXT: an image with older rebase opcodes holds plain
      // pointers that this search does not follow. That is no proof of absence.
      // Its relative tables in __TEXT need no rebase and are searched all the same.
      const chained = !!image.fixups;
      const unread = !chained && image.sections.some(s => !s.zerofill && s.size > 0n && /^__(?:DATA|AUTH)/.test(s.segment));
      if (!header) return answer({ complete:!unread && !chained });
      if ((chained && !imports) || !inFile(target, 1)) return answer({ complete:false });
      const { wasmArm64FunctionMetadata, DISCOVERY_SCAN_WORDS, getEngineMode } = await import('./core/hex-engine-bridge.js');
      const manual = getEngineMode() === 'js';
      const cap = Math.min(Number.isSafeInteger(limit) && limit > 0 ? limit : 100, 5000);
      const tables = image.sections.filter(s => !s.zerofill && s.size > 0n && ((chained && /^__(?:DATA|AUTH)(?:_CONST|_DIRTY)?$/.test(s.segment))
        || (s.segment === '__TEXT' && Object.hasOwn(RELATIVE_TABLES, s.section)))).sort((a,b) => a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0);
      let complete = !unread;
      let tableLeft = TABLE_BYTES_PER_QUESTION;
      let end = 0n;
      for (const table of tables) {
        // REG-MACHO-DATA-XREF: a section claiming file offset 0x4308 for
        // the slot mapped at 0x4300 cannot establish its table membership.
        const segment = image.segments[table.segIndex];
        if (table.addr < end || !stubSectionWithinSegment(segment, table.addr, table.size, table.offset)
            || table.addr - segment.vmaddr !== table.offset - segment.fileoff) {
          complete = false;
          continue;
        }
        end = table.addr + table.size;
        // Tables in __TEXT are never rebased. Their fields hold the signed
        // distance from the field to its target.
        const relative = table.segment === '__TEXT';
        const format = relative ? 0 : imports.formats.get(table.segIndex);
        if (format == null) continue;
        let field = null;
        const stride = relative ? 4 : chainNext(0n, format)?.stride;
        if (!stride) { complete = false; continue; }
        for (let pos = 0n; pos + (relative ? 4n : 8n) <= table.size;) {
          signal?.throwIfAborted();
          const addr = table.addr + pos;
          const len = Math.min(DISCOVERY_SCAN_WORDS * 4, Number(table.size - pos)) & -stride;
          // Whole tables are read once per question. They have a limit of their
          // own: 17 MiB of __objc_const must not hide __data behind it.
          tableLeft -= len;
          const chunk = tableLeft < 0 ? null : await readMapped(addr, len);
          if (!chunk) return answer({ complete:false });
          const candidates = [];
          if (manual) {
            const view = new DataView(chunk.buffer, chunk.byteOffset, len);
            for (let i = 0; i + (relative ? 4 : 8) <= len; i += stride) {
              if (relative ? addr + BigInt(i + view.getInt32(i, true)) === target : decodeChainedPointer(view.getBigUint64(i, true), format, header.vmaddr)?.target === target) candidates.push(i);
            }
          } else if (relative) {
            const hits = wasmArm64FunctionMetadata(chunk, addr, header.vmaddr, target, target + 1n, 1, 0);
            if (!hits) throw Object.assign(new Error('AUTO_WASM_REQUIRED: function_metadata'), {code:'AUTO_WASM_REQUIRED'});
            candidates.push(...hits);
          } else {
            // REG-MACHO-XREF-STRIDE (tests/issue-5388-chained-fixups-chain-membership.mjs):
            // The engine consumes 8-byte records. Format 6 also permits a
            // slot at +0x304 before +0x310, so merge both alignments before paging.
            for (let shift = 0; shift < 8 && shift + 8 <= len; shift += stride) {
              const input = chunk.subarray(shift, shift + ((len - shift) & ~7));
              const hits = wasmArm64FunctionMetadata(input, addr + BigInt(shift), header.vmaddr, target, target + 1n, 0, format);
              if (!hits) throw Object.assign(new Error('AUTO_WASM_REQUIRED: function_metadata'), {code:'AUTO_WASM_REQUIRED'});
              for (const i of hits) candidates.push(i + shift);
            }
            if (stride === 4) candidates.sort((a,b) => a - b);
          }
          for (const i of candidates) {
            signal?.throwIfAborted();
            const site = addr + BigInt(i);
            if (relative) {
              if (site === target) continue; // A zero field is a null pointer.
              if (!field) {
                const whole = table.size <= BigInt(MAX_RELATIVE_TABLE) ? await readMapped(table.addr, Number(table.size) & ~3) : null;
                field = whole && RELATIVE_TABLES[table.section](new DataView(whole.buffer, whole.byteOffset, whole.byteLength));
                if (!field) { complete = false; field = () => false; }
              }
              if (!field(Number(site - table.addr))) {
                // Only names are recognized there. A distance that fits by
                // chance is rare, so this one may be a field of another kind.
                if (RELATIVE_TABLES[table.section] === contextNames) complete = false;
                continue;
              }
            }
            const slot = relative ? { kind:'rebase', target } : await this.readSlot(site);
            if (work.exhausted || readLeft < 64 * 1024) return answer({ complete:false });
            if (slot?.kind !== 'rebase' || slot.target !== target) continue;
            if (sites.length === cap) return answer({ complete:false, queryLimited:limit < 5000 });
            sites.push(site);
            const object = slotObject(table, site);
            if (object) objects.push(object);
          }
          // Carry the unfinished slot at block end - 4 into the next read.
          pos += BigInt(relative ? len : len - 8 + stride);
        }
      }
      return answer({ complete });
    },
    sectionAt(addr) {
      return image.sections.find((s) => addr >= s.addr && addr - s.addr < s.size) ?? null;
    },
    async readBytes(addr, length) {
      return inFile(addr, length) && take(length) ? readMapped(addr, length) : null;
    },
    /** `{kind:'import',name}`, `{kind:'rebase',target}` or null when unproven. */
    async readSlot(addr, { rebaseOnly = false } = {}) {
      if (!image.fixups) {
        /* Without chained fixups a rebased slot holds the plain address. A bind
           slot holds 0 (its name is in the dyld bind opcodes), so it stays
           unresolved rather than guessed. */
        const seg = inFile(addr, 8);
        const raw = seg ? await read64(image.base + seg.fileoff + (addr - seg.vmaddr)) : null;
        return raw ? rebase(raw) : null;
      }
      const found = await slotPointer?.(addr);
      if (rebaseOnly && found === undefined) return { kind: 'unverified' };
      if (!found) return null;
      const decoded = decodeChainedPointer(found.ptr, found.format, header?.vmaddr ?? null);
      // REG-EMU-REBASE. Once membership is proven, an unresolved bind
      // (including addends) must not be read as scalar data in the emulator.
      // Name consumers retain the original null-on-uncertainty contract.
      if (rebaseOnly) {
        const target = decoded && !decoded.invalidReason && !decoded.bind ? rebase(decoded.target) : null;
        return target ?? { kind:'unresolved' };
      }
      if (!decoded || decoded.invalidReason) return null;
      if (!decoded.bind) return rebase(decoded.target);
      const ordinal = bindOrdinal(found.ptr, found.format);
      if (ordinal == null || ordinal >= imports.names.count) return null;
      if (BigInt(decoded.addend ?? 0) !== 0n || imports.importAddend(ordinal) !== 0n) return null;
      const name = imports.names.resolve(ordinal);
      return name ? { kind: 'import', name } : null;
    },
  });
}

/**
 * Recover external symbol names for __stubs from LC_DYLD_CHAINED_FIXUPS.
 * Returns entries in the same shape worker.js uses: {addr,name,kind}.
 */
export async function chainedImportSymbols(file, sliceIndex = 0) {
  if (!file || typeof file.slice !== 'function') return [];
  const image = await parseImage(file, sliceIndex);
  if (!image || !image.fixups || !image.stubs.length) return [];
  if (image.fixups.datasize > MAX_FIXUP_BYTES) return [];
  const fixupSize = BigInt(image.fixups.datasize);
  if (image.fixups.dataoff > image.sliceSize || fixupSize > image.sliceSize - image.fixups.dataoff) return [];
  const raw = await bytes(file, image.base + image.fixups.dataoff, image.fixups.datasize);
  const imports = parseImportNames(raw);
  if (!imports || imports.names.count === 0) return [];

  let supplementalReadBytes = raw.length;
  let supplementalReadBudgetExhausted = false;
  const takeSupplementalRead = (amount) => {
    if (!Number.isSafeInteger(amount) || amount < 0) {
      supplementalReadBudgetExhausted = true;
      return false;
    }
    if (amount > MAX_SUPPLEMENTAL_READ_BYTES - supplementalReadBytes) {
      supplementalReadBudgetExhausted = true;
      return false;
    }
    supplementalReadBytes += amount;
    return true;
  };
  const read64 = makeBlockReader(file, takeSupplementalRead);
  const chainWorkBudget = { steps: 0, limit: 250_000, exhausted: false };
  const slotPointer = createSlotPointerReader(image, imports, read64, chainWorkBudget,
    () => supplementalReadBudgetExhausted || chainWorkBudget.exhausted);
  const out = [];
  let decodedStubs = 0;
  for (const sec of image.stubs) {
    if (sec.size > BigInt(MAX_STUB_BYTES) || sec.fileoff > image.sliceSize || sec.size > image.sliceSize - sec.fileoff) continue;
    const sectionBytes = Number(sec.size);
    if (!takeSupplementalRead(sectionBytes)) return [];
    const code = await bytes(file, image.base + sec.fileoff, sectionBytes);
    const codeView = new DataView(code.buffer, code.byteOffset, code.byteLength);
    const count = Math.min(Math.floor(Number(sec.size) / sec.stubSize), MAX_STUBS - decodedStubs);
    for (let i = 0; i < count; i++) {
      decodedStubs++;
      const stubAddr = sec.addr + BigInt(i * sec.stubSize);
      const slot = stubSlot(code, i * sec.stubSize, stubAddr, sec.stubSize, codeView);
      if (slot == null) continue;
      const found = await slotPointer(slot);
      if (supplementalReadBudgetExhausted || chainWorkBudget.exhausted) return [];
      if (!found) continue;
      const { ptr, format } = found;
      const ordinal = bindOrdinal(ptr, format);
      if (ordinal == null || ordinal < 0 || ordinal >= imports.names.count) continue;
      const name = imports.names.resolve(ordinal);
      // Like the supplemental read ceiling, exhausting retained-name authority
      // discards the supplemental batch rather than publishing a silent prefix.
      if (imports.names.exhausted) return [];
      if (!name) continue;
      out.push({ addr: stubAddr, name, kind: 1 });
      /* The GOT name is useful for indirect-call explanations too. */
      out.push({ addr: slot, name, kind: 2 });
    }
  }
  return out;
}

/** Merge recovered names without replacing names that the normal symbol path got right. */
export async function augmentAnalysisResultWithChainedImports(file, sliceIndex, result) {
  if (!result || !result.addrs) return result;
  let extra;
  try { extra = await chainedImportSymbols(file, sliceIndex); }
  catch { return result; }
  if (!extra.length) return result;

  const oldNames = Array.isArray(result.names)
    ? result.names.map((name) => String(name ?? ''))
    : (typeof result.names === 'string' && result.names.length ? result.names.split('\n') : []);
  const entries = [];
  const occupied = new Set();
  const existing = new Map();
  for (let i = 0; i < result.addrs.length; i++) {
    const addr = result.addrs[i];
    const name = oldNames[i] || '';
    entries.push({ addr, name, kind: result.kinds ? result.kinds[i] : 0,
      flag: result.flags ? result.flags[i] : 0 });
    existing.set(addr.toString(), entries.length - 1);
    if (name) occupied.add(addr.toString());
  }
  for (const e of extra) {
    const key = e.addr.toString();
    if (occupied.has(key)) continue;
    const at = existing.get(key);
    if (at != null && !entries[at].name) {
      entries[at].name = e.name;
      if (!entries[at].kind) entries[at].kind = e.kind;
      occupied.add(key);
      continue;
    }
    occupied.add(key);
    existing.set(key, entries.length);
    entries.push({ addr: e.addr, name: e.name, kind: e.kind, flag: 0 });
  }
  entries.sort((a, b) => a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : a.kind - b.kind);

  const addrs = new BigUint64Array(entries.length);
  const kinds = new Uint8Array(entries.length);
  const flags = new Uint8Array(entries.length);
  const names = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    addrs[i] = entries[i].addr;
    kinds[i] = entries[i].kind;
    flags[i] = entries[i].flag || 0;
    names[i] = entries[i].name;
  }
  return Object.assign({}, result, { addrs, kinds, flags, names });
}

export const __chainedInternalsForTests = Object.freeze({ validMachOVmRange, rangeWithin, stubSectionWithinSegment, segmentFor, sliceOffset, createImportNameResolver, stubSlot });
