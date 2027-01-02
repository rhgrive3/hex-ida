// @ts-check
import { functionSeed } from './model.js';
import { ByteView } from './reader.js';
import { elfExactFunctionStartRejection, mappedELFFileSpanForVa } from './elf-mapping.js';

const DW_EH_PE_OMIT = 0xff;
const SHT_NOBITS = 8;
const MAX_EH_RECORDS = 10_000_000;

function warn(image, message, budget = null) {
  if (!Array.isArray(image?.warnings)) return;
  // #8860 — per-row rejection warnings were appended outside the shared
  // output/heap accounting, so a hostile table could materialize hundreds of
  // thousands of warning strings while `elfMetadata.complete === true`. Route
  // every variable-length warning through the same budget; when it stops, it
  // marks the metadata partial and the warning is dropped rather than growing
  // the heap unbounded. Fixed-shape single warnings pass budget = null.
  if (budget && !budget.take({ estimatedHeapBytes: 96 + message.length, stringBytes: message.length + 16 }, 'eh-frame-warning')) return;
  image.warnings.push(`.eh_frame_hdr: ${message}`);
}

function sectionName(sec) {
  return String(sec?.name || sec?.sectionName || '');
}

function sectionAddress(sec) {
  return BigInt(sec?.addr ?? sec?.address ?? 0n);
}

function sectionOffset(sec) {
  const value = sec?.offset ?? sec?.fileOffset;
  return value == null ? null : BigInt(value);
}

function sectionFileSize(sec) {
  if (Number(sec?.type) === SHT_NOBITS) return 0n;
  return BigInt(sec?.fileSize ?? sec?.size ?? 0n);
}

function executableAt(image, address) {
  const sec = typeof image?.sectionAt === 'function' ? image.sectionAt(address) : null;
  if (sec) return !!sec.perms?.execute;
  const seg = typeof image?.segmentAt === 'function' ? image.segmentAt(address) : null;
  return !!seg?.perms?.execute;
}

function sameExecutableRange(image, start, range) {
  const begin = BigInt(start);
  const size = BigInt(range);
  if (size <= 0n) return false;
  const last = begin + size - 1n;
  if (last < begin || !executableAt(image, begin) || !executableAt(image, last)) return false;
  const aSec = typeof image?.sectionAt === 'function' ? image.sectionAt(begin) : null;
  const bSec = typeof image?.sectionAt === 'function' ? image.sectionAt(last) : null;
  if (aSec?.perms?.execute && bSec?.perms?.execute && aSec === bSec) return true;
  if (aSec?.perms?.execute && bSec?.perms?.execute
    && sectionAddress(aSec) === sectionAddress(bSec)
    && BigInt(aSec.size ?? -1n) === BigInt(bSec.size ?? -2n)) return true;
  const aSeg = typeof image?.segmentAt === 'function' ? image.segmentAt(begin) : null;
  const bSeg = typeof image?.segmentAt === 'function' ? image.segmentAt(last) : null;
  return !!aSeg?.perms?.execute && !!bSeg?.perms?.execute
    && BigInt(aSeg.address ?? aSeg.addr ?? -1n) === BigInt(bSeg.address ?? bSeg.addr ?? -2n)
    && BigInt(aSeg.size ?? -1n) === BigInt(bSeg.size ?? -2n);
}


function uniqueExecutableFileSpan(image, start, range) {
  const begin = BigInt(start);
  const size = BigInt(range);
  if (size <= 0n) return null;
  const end = begin + size;
  if (end <= begin) return null;
  const mapped = mappedELFFileSpanForVa(image, begin, size);
  const owner = mapped?.segment;
  if (!owner || owner.source !== 'PT_LOAD' || owner.perms?.execute !== true) return null;
  let owners = 0;
  for (const segment of image?.segments || []) {
    if (!segment || segment.source !== 'PT_LOAD') continue;
    const segStart = BigInt(segment.address ?? 0n);
    const segSize = BigInt(segment.size ?? 0n);
    if (segSize <= 0n) continue;
    const segEnd = segStart + segSize;
    const overlapStart = begin > segStart ? begin : segStart;
    const overlapEnd = end < segEnd ? end : segEnd;
    if (overlapStart >= overlapEnd) continue;
    // Exact extent authority is intentionally stricter than ordinary mapping:
    // one and only one PT_LOAD must own the whole range and the same owner must
    // supply every file byte. Any overlapping second owner is ambiguous here.
    if (segment !== owner || begin < segStart || end > segEnd) return null;
    const fileSize = BigInt(Object.hasOwn(segment, 'fileSize') ? (segment.fileSize ?? 0n) : (segment.size ?? 0n));
    if (begin - segStart + size > fileSize) return null;
    owners++;
  }
  return owners === 1 ? mapped : null;
}

function instructionAlignment(image) {
  const arch = String(image?.architecture || image?.arch || '').toLowerCase();
  if (arch === 'arm64' || arch === 'aarch64') return 4n;
  if (arch.includes('riscv')) {
    const isaAlignment = image?.metadata?.riscvIsa?.file?.instructionAlignment
      ?? image?.metadata?.riscvFileIsa?.instructionAlignment;
    return isaAlignment === 4 ? 4n : 2n;
  }
  if (arch === 'arm' || arch === 'thumb') return 2n;
  return 1n;
}

function makeDomain(address, fileOffset, fileSize, kind) {
  return {
    address:BigInt(address),
    fileOffset:BigInt(fileOffset),
    fileSize:BigInt(fileSize),
    kind,
  };
}

function resolveEhFrameDomain(r, image, address) {
  if (address == null) return null;
  const value = BigInt(address);
  const sec = typeof image?.sectionAt === 'function' ? image.sectionAt(value) : null;
  if (sec && sectionName(sec) === '.eh_frame') {
    if (Number(sec?.type) === SHT_NOBITS) return null;
    const fileOffset = sectionOffset(sec);
    const fileSize = sectionFileSize(sec);
    if (fileOffset != null && fileSize > 0n && fileOffset <= BigInt(r.length) && fileSize <= BigInt(r.length) - fileOffset)
      return makeDomain(sectionAddress(sec), fileOffset, fileSize, 'section');
  }

  const seg = typeof image?.segmentAt === 'function' ? image.segmentAt(value) : null;
  if (!seg) return null;
  const segAddress = BigInt(seg.address ?? seg.addr ?? 0n);
  const segFileOffset = BigInt(seg.fileOffset ?? seg.offset ?? 0n);
  const segFileSize = BigInt(seg.fileSize ?? 0n);
  const delta = value - segAddress;
  if (delta < 0n || delta >= segFileSize) return null;
  const fileOffset = segFileOffset + delta;
  const fileSize = segFileSize - delta;
  if (fileOffset > BigInt(r.length) || fileSize <= 0n || fileSize > BigInt(r.length) - fileOffset) return null;
  return makeDomain(value, fileOffset, fileSize, 'segment-fallback');
}

function domainContains(domain, address, bytes = 1n) {
  const value = BigInt(address);
  const size = BigInt(bytes);
  if (!domain || size < 0n || value < domain.address) return false;
  const delta = value - domain.address;
  return delta <= domain.fileSize && size <= domain.fileSize - delta;
}

function domainOffset(domain, address) {
  if (!domainContains(domain, address, 1n)) return null;
  return domain.fileOffset + (BigInt(address) - domain.address);
}

function domainContext(domain, image, bits, dataBase = null) {
  const ehFrameHdr = (image?.sections || []).find((s) => s?.name === '.eh_frame_hdr');
  return {
    secAddress:domain.address,
    secOffset:Number(domain.fileOffset),
    dataBase:dataBase ?? ehFrameHdr?.address ?? domain.address,
    textBase:(image.segments.find((s) => s.perms.execute) || image.segments[0] || { address:0n }).address,
    image,
    bits,
    functionBase:null,
  };
}

function recordHeader(r, domain, address) {
  const addressValue = BigInt(address);
  const offBig = domainOffset(domain, addressValue);
  if (offBig == null || offBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('FDE/CIE address is outside validated .eh_frame domain');
  const offset = Number(offBig);
  const domainEnd = domain.fileOffset + domain.fileSize;
  if (offBig + 4n > domainEnd || offset + 4 > r.length) throw new Error('truncated FDE/CIE initial length');
  const initialLength = r.u32(offset);
  if (initialLength === 0) throw new Error('zero-length FDE/CIE record');
  let payload = offset + 4;
  let length = BigInt(initialLength);
  let idBytes = 4;
  if (initialLength === 0xffffffff) {
    if (offBig + 12n > domainEnd || offset + 12 > r.length) throw new Error('truncated DWARF64 FDE/CIE initial length');
    length = r.u64(offset + 4);
    payload = offset + 12;
    idBytes = 8;
  }
  if (length < BigInt(idBytes) || length > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('invalid FDE/CIE record length');
  const endBig = BigInt(payload) + length;
  if (endBig > domainEnd || endBig > BigInt(r.length)) throw new Error('FDE/CIE record crosses validated .eh_frame domain');
  return { offset, payload, end:Number(endBig), idBytes };
}

function readCStringBounded(r, p0, end) {
  let p = p0;
  let value = '';
  while (p < end) {
    const ch = r.u8(p++);
    if (ch === 0) return { value, next:p };
    if (ch < 0x20 || ch > 0x7e) throw new Error('non-ASCII CIE augmentation string');
    if (value.length >= 256) throw new Error('CIE augmentation string is too long');
    value += String.fromCharCode(ch);
  }
  throw new Error('unterminated CIE augmentation string');
}

// AArch64 CIE augmentation markers produced by current GNU toolchains:
// `B` selects the PAC B-key for the frame's return address (GAS
// `.cfi_b_key_frame`), `G` marks an MTE-tagged frame (GAS
// `.cfi_mte_tagged_frame`). Neither adds augmentation data. Unknown chars
// keep failing closed (#4255).
const AARCH64_CIE_AUGMENTATIONS = new Set(['B', 'G']);

function targetSpecificCieAugmentations(image) {
  const arch = String(image?.architecture || image?.arch || '').toLowerCase();
  if (arch === 'arm64' || arch === 'aarch64' || arch.startsWith('arm64_32') || arch === 'aarch64_32') {
    return AARCH64_CIE_AUGMENTATIONS;
  }
  return null;
}

function parseCie(r, image, domain, address, bits, dataBase = null) {
  const header = recordHeader(r, domain, address);
  let p = header.payload;
  const cieId = header.idBytes === 8 ? r.u64(p) : BigInt(r.u32(p));
  p += header.idBytes;
  if (cieId !== 0n) throw new Error('referenced record is not an .eh_frame CIE');
  if (p >= header.end) throw new Error('truncated CIE version');
  const version = r.u8(p++);
  if (![1,3,4].includes(version)) throw new Error(`unsupported CIE version ${version}`);
  const augmentationX = readCStringBounded(r, p, header.end);
  p = augmentationX.next;
  const augmentation = augmentationX.value;
  if (version === 4) {
    if (p + 2 > header.end) throw new Error('truncated DWARF4 CIE address-size fields');
    const addressSize = r.u8(p++);
    const segmentSelectorSize = r.u8(p++);
    if (addressSize !== bits / 8 || segmentSelectorSize !== 0) throw new Error('unsupported DWARF4 CIE address/segment size');
  }
  const codeAlign = r.uleb(p, 10, header.end); p = codeAlign.next;
  const dataAlign = r.sleb(p, 10, header.end); p = dataAlign.next;
  void codeAlign; void dataAlign;
  if (version === 1) {
    if (p >= header.end) throw new Error('truncated CIE return-address register');
    p++;
  } else {
    const returnReg = r.uleb(p, 10, header.end); p = returnReg.next;
    void returnReg;
  }

  let fdeEncoding = 0x00;
  let hasAugmentationData = false;
  if (augmentation.startsWith('z')) {
    hasAugmentationData = true;
    const augLength = r.uleb(p, 10, header.end); p = augLength.next;
    if (augLength.value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CIE augmentation data is too large');
    const augEnd = p + Number(augLength.value);
    if (augEnd > header.end) throw new Error('CIE augmentation data crosses record boundary');
    const ctx = domainContext(domain, image, bits, dataBase);
    const targetAugmentations = targetSpecificCieAugmentations(image);
    for (const ch of augmentation.slice(1)) {
      if (ch === 'L') {
        if (p >= augEnd) throw new Error('truncated CIE LSDA encoding');
        p++;
      } else if (ch === 'R') {
        if (p >= augEnd) throw new Error('truncated CIE FDE encoding');
        fdeEncoding = r.u8(p++);
        if (fdeEncoding === DW_EH_PE_OMIT) throw new Error('CIE omits FDE initial-location encoding');
      } else if (ch === 'P') {
        if (p >= augEnd) throw new Error('truncated CIE personality encoding');
        const enc = r.u8(p++);
        const personality = decodeEhValue(r, p, enc, ctx, augEnd);
        p = personality.next;
      } else if (ch === 'B' || ch === 'G') {
        // AArch64 target-specific markers: `B` = PAC B-key frame
        // (.cfi_b_key_frame), `G` = MTE tagged frame (.cfi_mte_tagged_frame).
        // Neither contributes augmentation data; on any other target they
        // stay unsupported so records keep failing closed (#4255).
        if (!targetAugmentations?.has(ch)) throw new Error(`unsupported CIE augmentation '${ch}'`);
      } else if (ch !== 'S') {
        throw new Error(`unsupported CIE augmentation '${ch}'`);
      }
    }
    if (p > augEnd) throw new Error('CIE augmentation parser crossed declared length');
  } else if (augmentation.length !== 0) {
    throw new Error(`unsupported non-z CIE augmentation '${augmentation}'`);
  }
  return { fdeEncoding, hasAugmentationData };
}

function parseFde(r, image, domain, fdeAddress, bits, cieCache = null, dataBase = null) {
  const header = recordHeader(r, domain, fdeAddress);
  let p = header.payload;
  const cieDelta = header.idBytes === 8 ? r.u64(p) : BigInt(r.u32(p));
  if (cieDelta === 0n) throw new Error('table FDE pointer references a CIE');
  const pointerFieldAddress = domain.address + BigInt(p - Number(domain.fileOffset));
  if (cieDelta > pointerFieldAddress) throw new Error('FDE CIE pointer underflows address space');
  const cieAddress = pointerFieldAddress - cieDelta;
  if (!domainContains(domain, cieAddress, 4n)) throw new Error('FDE CIE pointer leaves validated .eh_frame domain');
  p += header.idBytes;
  const cieKey = cieAddress.toString();
  let cie = cieCache?.get(cieKey);
  if (!cie) {
    cie = parseCie(r, image, domain, cieAddress, bits, dataBase);
    cieCache?.set(cieKey, cie);
  }
  const ctx = domainContext(domain, image, bits, dataBase);
  const initial = decodeEhValue(r, p, cie.fdeEncoding, ctx, header.end); p = initial.next;
  const rangeEncoding = cie.fdeEncoding & 0x0f;
  const range = decodeEhValue(r, p, rangeEncoding, ctx, header.end); p = range.next;
  if (cie.hasAugmentationData) {
    const augLength = r.uleb(p, 10, header.end); p = augLength.next;
    if (augLength.value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('FDE augmentation data is too large');
    if (p + Number(augLength.value) > header.end) throw new Error('FDE augmentation data crosses record boundary');
  }
  return { initial:initial.value, range:range.raw, cieAddress };
}

// #8860 — recovery used `image.functions.some(...)` per decoded row, turning
// the incomplete/unsorted/domain-unresolved recovery into Θ(rows × functions).
// Non-unwind seed membership cannot change during `parseEhFrameHeader` (it only
// ever appends `'unwind'` seeds), so a single precomputed address set makes the
// lookup O(1) with identical results.
function collectNonUnwindAddresses(image) {
  const keys = new Set();
  for (const f of image.functions) {
    if (!f || f.source === 'unwind') continue;
    if (f.address == null) continue;
    try { keys.add(BigInt(f.address).toString()); } catch {}
  }
  return keys;
}

function existingNonUnwindFunction(nonUnwindAddresses, address) {
  if (address == null) return false;
  try { return nonUnwindAddresses.has(BigInt(address).toString()); } catch { return false; }
}

function recordUnverifiedKnownUnwind(image, address, reason, seen, nonUnwindAddresses) {
  if (address == null || !existingNonUnwindFunction(nonUnwindAddresses, address)) return;
  const key = BigInt(address).toString();
  if (seen.has(key)) return;
  image.functions.push(functionSeed(address, {
    source:'unwind',
    confidence:0,
    exactFunctionStart:false,
    functionStartEvidence:{ kind:'eh-frame-hdr-unverified', verified:false, reason },
  }));
  seen.add(key);
}

export function parseEhFrameHeader(r, sec, image, bits, budget = null) {
  if (Number(sec?.type) === SHT_NOBITS) {
    warn(image, 'section has type SHT_NOBITS and carries no file bytes');
    return;
  }
  const secSize = sectionFileSize(sec);
  if (sec.offset == null || sec.offset < 0n || secSize < 4n || sec.offset + secSize > BigInt(r.length)) return;
  let p = Number(sec.offset);
  const end = Number(sec.offset + secSize);
  const version = r.u8(p++);
  const ehFrameEnc = r.u8(p++);
  const countEnc = r.u8(p++);
  const tableEnc = r.u8(p++);
  if (version !== 1 || tableEnc === DW_EH_PE_OMIT) return;
  const ctx = {
    secAddress:sec.addr,
    secOffset:Number(sec.offset),
    dataBase:sec.addr,
    textBase:(image.segments.find((s) => s.perms.execute) || image.segments[0] || { address:0n }).address,
    image,
    bits,
    functionBase:null,
  };

  try {
    const frame = decodeEhValue(r, p, ehFrameEnc, ctx, end); p = frame.next;
    if (countEnc === DW_EH_PE_OMIT) return;
    const countX = decodeEhValue(r, p, countEnc, ctx, end); p = countX.next;
    const count = Number(countX.raw);
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_EH_RECORDS) {
      // A declared fde_count this parser will not process is an explicit
      // resource-policy rejection, not an absent header (#6110): leaving no
      // metadata indistinguishable from a missing .eh_frame_hdr.
      const reason = !Number.isSafeInteger(count) || count < 0
        ? 'fde-count-invalid'
        : 'fde-count-exceeds-parser-cap';
      image.metadata.ehFrameHeader = {
        version, ehFrameEnc, countEnc, tableEnc,
        declaredFunctions: Number.isSafeInteger(count) && count >= 0 ? count : null,
        recoveredFunctions: 0, validatedEntries: 0, invalidEntries: 0,
        tableSorted: true, tableComplete: false, validation: 'invalid',
        ehFrameAddress: frame.value, reason,
      };
      warn(image, reason === 'fde-count-exceeds-parser-cap'
        ? `fde_count ${count} exceeds the supported record limit (${MAX_EH_RECORDS}); header-derived function index discarded`
        : `fde_count is not a representable non-negative count; header-derived function index discarded`);
      return;
    }

    const rows = [];
    let previousInitial = null;
    let tableSorted = true;
    let tableComplete = true;
    for (let i = 0; i < count; i++) {
      if (p >= end) { tableComplete = false; break; }
      if (budget && !budget.take({ records:1, operations:4, inputBytes:2, estimatedHeapBytes:64 }, 'eh-frame-table')) {
        tableComplete = false;
        break;
      }
      const initial = decodeEhValue(r, p, tableEnc, ctx, end); p = initial.next;
      const fde = decodeEhValue(r, p, tableEnc, ctx, end); p = fde.next;
      rows.push({ index:i, initial:initial.value, fde:fde.value });
      if (initial.value != null) {
        if (previousInitial != null && initial.value <= previousInitial) tableSorted = false;
        previousInitial = initial.value;
      }
    }

    const domain = resolveEhFrameDomain(r, image, frame.value);
    const candidates = [];
    const unverifiedSeen = new Set();
    const nonUnwindAddresses = collectNonUnwindAddresses(image);
    let invalidEntries = 0;

    if (!tableComplete || !tableSorted) {
      const reason = !tableComplete ? 'eh-frame-table-incomplete' : 'eh-frame-table-not-sorted';
      for (const row of rows) {
        if (budget && !budget.take({ operations:2, estimatedHeapBytes:64 }, 'eh-frame-recovery')) break;
        recordUnverifiedKnownUnwind(image, row.initial, reason, unverifiedSeen, nonUnwindAddresses);
      }
      image.metadata.ehFrameHeader = {
        version, ehFrameEnc, countEnc, tableEnc, declaredFunctions:count, recoveredFunctions:0,
        validatedEntries:0, invalidEntries:count - rows.length, tableSorted, tableComplete,
        validation:'partial', ehFrameAddress:frame.value,
      };
      warn(image, `${reason}; high-confidence header-derived function seeds suppressed`, budget);
      return;
    }

    if (!domain) {
      for (const row of rows) {
        if (budget && !budget.take({ operations:2, estimatedHeapBytes:64 }, 'eh-frame-recovery')) break;
        recordUnverifiedKnownUnwind(image, row.initial, 'eh-frame-domain-unresolved', unverifiedSeen, nonUnwindAddresses);
      }
      image.metadata.ehFrameHeader = {
        version, ehFrameEnc, countEnc, tableEnc, declaredFunctions:count, recoveredFunctions:0,
        validatedEntries:0, invalidEntries:count, tableSorted:true, tableComplete:true,
        validation:'invalid', ehFrameAddress:frame.value,
      };
      warn(image, 'eh_frame_ptr does not resolve to a readable validation domain; new function seeds suppressed', budget);
      return;
    }

    const cieCache = new Map();
    for (const row of rows) {
      // The table decode above was budgeted, but every row still ran a full
      // parseFde/parseCie + executable-range validation with no charge, so the
      // Θ(rows) validation work bypassed the shared resource/wall-clock control
      // that was supposed to bound it (#8860).
      if (budget && !budget.take({ operations:8, inputBytes:24, estimatedHeapBytes:96 }, 'eh-frame-validate')) break;
      if (row.initial == null || row.fde == null) {
        invalidEntries++;
        recordUnverifiedKnownUnwind(image, row.initial, 'missing-fde-evidence', unverifiedSeen, nonUnwindAddresses);
        continue;
      }
      try {
        if (!domainContains(domain, row.fde, 4n)) throw new Error('FDE pointer is outside validated .eh_frame domain');
        const decoded = parseFde(r, image, domain, row.fde, bits, cieCache, sec.addr);
        if (decoded.initial !== row.initial) throw new Error('table initial location does not match decoded FDE initial location');
        if (decoded.range == null || decoded.range <= 0n) throw new Error('FDE address range is empty or invalid');
        if (!sameExecutableRange(image, decoded.initial, decoded.range)) throw new Error('FDE range is not contained in executable mapping');
        const alignment = instructionAlignment(image);
        if (alignment > 1n && decoded.initial % alignment !== 0n) throw new Error('FDE initial location violates target instruction alignment');
        // The FDE/CIE bytes themselves are file-validated, but that proves nothing
        // about the code the FDE points at: an exact function start still has to
        // satisfy the shared instruction-target policy (#8803). An FDE whose
        // initial location is loader zero-fill becomes a typed unverified entry
        // and keeps the header validation partial, never `verified:true` truth.
        const targetRejection = elfExactFunctionStartRejection(image, decoded.initial);
        if (targetRejection) throw new Error(`FDE initial location ${targetRejection}`);
        candidates.push({ address:decoded.initial, fdeAddress:row.fde, domainKind:domain.kind, range:decoded.range });
      } catch (entryError) {
        if (entryError?.code === 'BINARY_SOURCE_RANGE_MISSING') throw entryError;
        invalidEntries++;
        recordUnverifiedKnownUnwind(image, row.initial, entryError.message, unverifiedSeen, nonUnwindAddresses);
        warn(image, `entry ${row.index} rejected: ${entryError.message}`, budget);
      }
    }

    let added = 0;
    let outputComplete = true;
    const addedSeen = new Set();
    // An FDE address range is exact PC-range authority for its function, but
    // only when exactly one verified FDE claims that start. Ambiguous starts
    // keep their start-only seed, exactly as before.
    const claimsByAddress = new Map();
    for (const candidate of candidates) {
      const claimKey = candidate.address.toString();
      claimsByAddress.set(claimKey, (claimsByAddress.get(claimKey) || 0) + 1);
    }
    for (const candidate of candidates) {
      const key = candidate.address.toString();
      if (addedSeen.has(key)) continue;
      if (budget && !budget.take({ objects:1, operations:1, estimatedHeapBytes:128 }, 'eh-frame-function')) {
        // Verified FDEs whose function seeds could not be materialized are not
        // recovered coverage: reporting 'verified' here would let downstream
        // treat unrecovered functions as nonexistent (#5581).
        outputComplete = false;
        break;
      }
      image.functions.push(functionSeed(candidate.address, {
        // The row loop already proved range > 0 inside one executable range.
        // Retain it as exact extent only with the full span file-backed in a
        // single executable PT_LOAD with no overlapping PT_LOAD owner; anything else stays start-only.
        ...((claimsByAddress.get(key) === 1 && candidate.range != null && candidate.range > 0n
          && uniqueExecutableFileSpan(image, candidate.address, candidate.range))
          ? { size:candidate.range } : {}),
        source:'unwind',
        confidence:candidate.domainKind === 'section' ? 0.985 : 0.97,
        exactFunctionStart:true,
        functionStartEvidence:{ kind:'eh-frame-fde', verified:true, fdeAddress:candidate.fdeAddress, domain:candidate.domainKind },
      }));
      addedSeen.add(key);
      added++;
    }

    image.metadata.ehFrameHeader = {
      version, ehFrameEnc, countEnc, tableEnc, declaredFunctions:count, recoveredFunctions:added,
      validatedEntries:candidates.length, invalidEntries, tableSorted:true, tableComplete:true,
      validation:outputComplete && invalidEntries === 0 && candidates.length === count ? 'verified' : 'partial',
      ...(outputComplete ? {} : { reason:'output-budget-exhausted' }),
      ehFrameAddress:frame.value, ehFrameDomain:domain.kind,
    };
  } catch (e) {
    if (e?.code === 'BINARY_SOURCE_RANGE_MISSING') throw e;
    budget?.partial(
      'eh-frame-header:decode',
      `.eh_frame_hdr decode failed: ${e.message}`,
    );
    warn(image, e.message);
  }
}

function warnSection(image, message, budget = null) {
  if (!Array.isArray(image?.warnings)) return;
  if (budget && !budget.take({ estimatedHeapBytes: 96 + message.length, stringBytes: message.length + 16 }, 'eh-frame-section-warning')) return;
  image.warnings.push(`.eh_frame: ${message}`);
}

// Data relocations of `.eh_frame`, by machine: [width in bytes, operation].
// RISC-V writes a length as an ADD and a SUB of two labels at one offset.
/** @type {Map<number, Map<number, [width: number, operation: string]>>} */
const EH_FRAME_RELOCATIONS = new Map([
  [3, new Map([[1, [4, 'set']], [2, [4, 'pc']]])],
  [62, new Map([[1, [8, 'set']], [2, [4, 'pc']], [4, [4, 'pc']], [24, [8, 'pc']]])],
  [183, new Map([[257, [8, 'set']], [260, [8, 'pc']], [261, [4, 'pc']]])],
  [243, new Map([[35, [4, 'add']], [36, [8, 'add']], [39, [4, 'sub']], [40, [8, 'sub']], [57, [4, 'pc']]])],
]);

/**
 * `.eh_frame` of an unlinked object, with its pointers filled in at the
 * canonical section addresses.
 *
 * REG-ELF-OBJECT-EH-FRAME (tests/loader-object-files.test.mjs): the FDEs of a
 * `.o` point at themselves until they are linked. Every one was rejected and a
 * valid object opened with 28 warnings and partial metadata.
 */
function relocatedObjectEhFrame(r, sec, image, sections) {
  const kinds = EH_FRAME_RELOCATIONS.get(Number(image.metadata?.machine));
  if (Number(image.metadata?.type) !== 1 || !kinds) return null;
  const start = Number(sectionOffset(sec)), size = Number(sectionFileSize(sec));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start + size > r.length) return null;
  const bytes = r.slice(start, size).slice();
  const view = new DataView(bytes.buffer);
  const littleEndian = image.endian !== 'big';
  const symbols = new Map();
  for (const symbol of image.symbols) if (symbol?.index != null && typeof symbol.address === 'bigint') symbols.set(`${symbol.tableIndex}:${symbol.index}`, symbol.address);
  // The assembler's own labels have no name and no `image.symbols` record.
  const unnamedSymbol = (tableIndex, index) => {
    const table = sections?.[tableIndex];
    const wide = image.bits === 64, size = wide ? 24 : 16;
    if (!table || Number(table.entsize) !== size || BigInt(index) >= table.size / BigInt(size)) return null;
    const at = Number(table.offset) + index * size;
    if (at + size > r.length) return null;
    const owner = sections[r.u16(at + (wide ? 6 : 14))];
    if (owner?.syntheticAddr == null || !owner.index) return null;
    return owner.syntheticAddr + (wide ? r.u64(at + 8) : BigInt(r.u32(at + 4)));
  };
  for (const relocation of image.relocations) {
    if (relocation.sectionRelative?.sectionIndex !== sec.index) continue;
    const kind = kinds.get(Number(relocation.type));
    const target = kind && (symbols.get(`${relocation.symbolTableIndex}:${relocation.symbolIndex}`)
      ?? unnamedSymbol(relocation.symbolTableIndex, relocation.symbolIndex));
    if (!kind || target == null) continue;
    const at = Number(relocation.sectionRelative.offset);
    if (at + kind[0] > size) continue;
    const field = kind[0] === 8 ? view.getBigInt64(at, littleEndian) : BigInt(view.getInt32(at, littleEndian));
    const value = target + (relocation.addend ?? (kind[1] === 'add' || kind[1] === 'sub' ? 0n : field));
    const linked = kind[1] === 'pc' ? value - relocation.address
      : kind[1] === 'add' ? field + value : kind[1] === 'sub' ? field - value : value;
    if (kind[0] === 8) view.setBigInt64(at, BigInt.asIntN(64, linked), littleEndian);
    else view.setInt32(at, Number(BigInt.asIntN(32, linked)), littleEndian);
  }
  return new ByteView(bytes, { littleEndian });
}

export function parseEhFrameSection(r, sec, image, bits, budget = null, sections = null) {
  if (!sec) return;
  const linked = Number(sec.type) !== SHT_NOBITS ? relocatedObjectEhFrame(r, sec, image, sections) : null;
  if (linked) {
    r = linked;
    sec = { ...sec, addr:sec.syntheticAddr ?? sec.addr, offset:0n, size:BigInt(linked.length), fileSize:BigInt(linked.length) };
  }
  if (Number(sec?.type) === SHT_NOBITS) {
    warnSection(image, 'section has type SHT_NOBITS and carries no file bytes');
    return;
  }
  const secOffset = sectionOffset(sec);
  const secSize = sectionFileSize(sec);
  const secAddr = sectionAddress(sec);
  if (secOffset == null || secSize < 4n || secOffset < 0n) return;
  if (secOffset > BigInt(r.length) || secSize > BigInt(r.length) - secOffset) return;
  if (secOffset + secSize > BigInt(Number.MAX_SAFE_INTEGER)) return;

  const domain = makeDomain(secAddr, secOffset, secSize, 'section');
  const startOffset = Number(secOffset);
  const endOffset = Number(secOffset + secSize);
  const cieCache = new Map();
  const candidates = [];
  const alignment = instructionAlignment(image);

  let p = startOffset;
  let records = 0;
  let cies = 0;
  let fdes = 0;
  let invalidEntries = 0;
  let terminated = false;
  let complete = true;

  try {
    while (p + 4 <= endOffset) {
      if (records >= MAX_EH_RECORDS) {
        complete = false;
        warnSection(image, `record count exceeded limit (${MAX_EH_RECORDS})`, budget);
        break;
      }
      if (budget && !budget.take({ records: 1, operations: 8, inputBytes: 16, estimatedHeapBytes: 96 }, 'eh-frame-section')) {
        complete = false;
        break;
      }
      const initialLength = r.u32(p);
      if (initialLength === 0) {
        terminated = true;
        break;
      }
      let payload = p + 4;
      let length = BigInt(initialLength);
      let idBytes = 4;
      if (initialLength === 0xffffffff) {
        if (p + 12 > endOffset) {
          complete = false;
          invalidEntries++;
          warnSection(image, `truncated DWARF64 record header at offset 0x${(p - startOffset).toString(16)}`, budget);
          break;
        }
        length = r.u64(p + 4);
        payload = p + 12;
        idBytes = 8;
      }
      if (length < BigInt(idBytes) || length > BigInt(Number.MAX_SAFE_INTEGER)) {
        complete = false;
        invalidEntries++;
        warnSection(image, `invalid record length at offset 0x${(p - startOffset).toString(16)}`, budget);
        break;
      }
      const recordEndBig = BigInt(payload) + length;
      if (recordEndBig > BigInt(endOffset)) {
        complete = false;
        invalidEntries++;
        warnSection(image, `record crosses .eh_frame section boundary at offset 0x${(p - startOffset).toString(16)}`, budget);
        break;
      }
      const recordEnd = Number(recordEndBig);
      const recordAddr = secAddr + BigInt(p - startOffset);
      const cieId = idBytes === 8 ? r.u64(payload) : BigInt(r.u32(payload));
      records++;

      if (cieId === 0n) {
        cies++;
        try {
          const cie = parseCie(r, image, domain, recordAddr, bits);
          cieCache.set(recordAddr.toString(), cie);
        } catch (cieError) {
          if (cieError?.code === 'BINARY_SOURCE_RANGE_MISSING') throw cieError;
          invalidEntries++;
          warnSection(image, `CIE at 0x${recordAddr.toString(16)} rejected: ${cieError.message}`, budget);
        }
      } else {
        fdes++;
        try {
          const decoded = parseFde(r, image, domain, recordAddr, bits, cieCache);
          if (decoded.initial == null || decoded.range == null || decoded.range <= 0n) {
            throw new Error('FDE address range is empty or invalid');
          }
          // Canonical object addresses start above 4 GiB, also for 32-bit code.
          if (linked && bits === 32) decoded.initial += secAddr & ~0xffffffffn;
          if (!sameExecutableRange(image, decoded.initial, decoded.range)) {
            throw new Error('FDE range is not contained in executable mapping');
          }
          if (alignment > 1n && decoded.initial % alignment !== 0n) {
            throw new Error('FDE initial location violates target instruction alignment');
          }
          const targetRejection = elfExactFunctionStartRejection(image, decoded.initial);
          if (targetRejection) throw new Error(`FDE initial location ${targetRejection}`);
          candidates.push({ address: decoded.initial, fdeAddress: recordAddr, domainKind: domain.kind, range: decoded.range });
        } catch (fdeError) {
          if (fdeError?.code === 'BINARY_SOURCE_RANGE_MISSING') throw fdeError;
          invalidEntries++;
          warnSection(image, `FDE at 0x${recordAddr.toString(16)} rejected: ${fdeError.message}`, budget);
        }
      }

      p = recordEnd;
    }

    let added = 0;
    let outputComplete = true;
    const addedSeen = new Set();
    const claimsByAddress = new Map();
    for (const candidate of candidates) {
      const claimKey = candidate.address.toString();
      claimsByAddress.set(claimKey, (claimsByAddress.get(claimKey) || 0) + 1);
    }
    for (const candidate of candidates) {
      const key = candidate.address.toString();
      if (addedSeen.has(key)) continue;
      if (budget && !budget.take({ objects: 1, operations: 1, estimatedHeapBytes: 128 }, 'eh-frame-section-function')) {
        outputComplete = false;
        break;
      }
      image.functions.push(functionSeed(candidate.address, {
        ...((claimsByAddress.get(key) === 1 && candidate.range != null && candidate.range > 0n
          && uniqueExecutableFileSpan(image, candidate.address, candidate.range))
          ? { size: candidate.range } : {}),
        source: 'unwind',
        confidence: 0.985,
        exactFunctionStart: true,
        functionStartEvidence: { kind: 'eh-frame-section-fde', verified: true, fdeAddress: candidate.fdeAddress, domain: domain.kind },
      }));
      addedSeen.add(key);
      added++;
    }

    image.metadata.ehFrameSection = {
      cies,
      fdes,
      validatedEntries: candidates.length,
      recoveredFunctions: added,
      invalidEntries,
      terminated,
      complete: complete && outputComplete,
      validation: complete && outputComplete && invalidEntries === 0 && candidates.length === fdes ? 'verified' : 'partial',
      ...(outputComplete ? {} : { reason: 'output-budget-exhausted' }),
      ehFrameAddress: secAddr,
      ehFrameDomain: domain.kind,
    };
  } catch (e) {
    if (e?.code === 'BINARY_SOURCE_RANGE_MISSING') throw e;
    budget?.partial(
      'eh-frame-section:decode',
      `.eh_frame decode failed: ${e.message}`,
    );
    warnSection(image, e.message);
  }
}

function decodeEhValue(r, p0, enc, ctx, end = r.length) {
  if (enc === DW_EH_PE_OMIT) return { value:null, raw:0n, next:p0 };
  const format = enc & 0x0f;
  const application = enc & 0x70;
  const indirect = !!(enc & 0x80);
  const ptrBytes = ctx.bits === 64 ? 8 : 4;
  let p = p0;
  if (application === 0x50) {
    const alignment = BigInt(ptrBytes);
    const fieldAddress = ctx.secAddress + BigInt(p - ctx.secOffset);
    const padding = (alignment - (fieldAddress % alignment)) % alignment;
    p += Number(padding);
  }
  const requireSpan = (n) => {
    if (!Number.isSafeInteger(p) || !Number.isSafeInteger(end) || p < 0 || n < 0 || p > end || n > end - p)
      throw new Error('DW_EH_PE value crosses bounded record');
  };
  const isRelative = application === 0x10 || application === 0x20 || application === 0x30 || application === 0x40;
  let raw, next;
  if (format === 0x00) {
    requireSpan(ptrBytes);
    raw = isRelative
      ? (ctx.bits === 64 ? r.i64(p) : BigInt(r.i32(p)))
      : (ctx.bits === 64 ? r.u64(p) : BigInt(r.u32(p)));
    next = p + ptrBytes;
  }
  else if (format === 0x01) { const x = r.uleb(p, 10, end); raw = x.value; next = x.next; }
  else if (format === 0x02) { requireSpan(2); raw = BigInt(r.u16(p)); next = p + 2; }
  else if (format === 0x03) { requireSpan(4); raw = BigInt(r.u32(p)); next = p + 4; }
  else if (format === 0x04) { requireSpan(8); raw = r.u64(p); next = p + 8; }
  else if (format === 0x09) { const x = r.sleb(p, 10, end); raw = x.value; next = x.next; }
  else if (format === 0x0a) { requireSpan(2); raw = BigInt(r.i16(p)); next = p + 2; }
  else if (format === 0x0b) { requireSpan(4); raw = BigInt(r.i32(p)); next = p + 4; }
  else if (format === 0x0c) { requireSpan(8); raw = r.i64(p); next = p + 8; }
  else throw new Error(`unsupported DW_EH_PE format 0x${format.toString(16)}`);
  let value = raw;
  const fieldAddress = ctx.secAddress + BigInt(p - ctx.secOffset);
  if (application === 0x10) value = BigInt.asUintN(ctx.bits, value + fieldAddress);
  else if (application === 0x20) value = BigInt.asUintN(ctx.bits, value + ctx.textBase);
  else if (application === 0x30) value = BigInt.asUintN(ctx.bits, value + (ctx.dataBase ?? ctx.secAddress));
  else if (application === 0x40) {
    if (ctx.functionBase == null) throw new Error('DW_EH_PE_funcrel requires a function base');
    value = BigInt.asUintN(ctx.bits, value + ctx.functionBase);
  } else if (application === 0 || application === 0x50) {
    value = BigInt.asUintN(ctx.bits, value);
  } else {
    throw new Error(`unsupported DW_EH_PE application 0x${application.toString(16)}`);
  }
  if (indirect) {
    const pointerBytes = ctx.image?.readVirtual?.(value, ptrBytes);
    if (!(pointerBytes instanceof Uint8Array) || pointerBytes.length !== ptrBytes) {
      throw new Error(`DW_EH_PE_indirect target 0x${value.toString(16)} is not readable`);
    }
    const pointerView = new DataView(pointerBytes.buffer, pointerBytes.byteOffset, pointerBytes.byteLength);
    const littleEndian = typeof r.littleEndian === 'boolean' ? r.littleEndian : ctx.image?.endian !== 'big';
    value = ctx.bits === 64
      ? pointerView.getBigUint64(0, littleEndian)
      : BigInt(pointerView.getUint32(0, littleEndian));
  }
  return { value, raw, next };
}
