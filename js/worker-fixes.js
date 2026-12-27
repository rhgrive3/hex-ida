'use strict';

/*
 * Production search, memory xrefs and discovery for the classic worker.
 */

const __activeGuessEpochByReq = new Map();
// Guard ID: lane2-worker-fixes-002 — keep __activeGuessEpochByReq strictly keyed
// by requestKey(epoch, requestId) so a bare requestId (e.g. "0:req") cannot
// collide with requestKey(0, "req") or overwrite another concurrent epoch's entry.
// Track refcounted active epochs per bare requestId separately and fail closed
// (return null) if multiple distinct epochs concurrently share one requestId.
const __activeGuessEpochsByReqId = new Map();
function __resolveActiveGuessEpoch(requestId) {
  if (requestId != null) {
    const active = __activeGuessEpochsByReqId.get(String(requestId));
    if (active && active.size === 1) return active.values().next().value.epoch;
    if (active && active.size > 1) return null;
  }
  return typeof currentEpoch !== 'undefined' ? currentEpoch : undefined;
}

const __utf8Encoder = new TextEncoder();
const __utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const __ASCII_A = 0x41, __ASCII_Z = 0x5a;
const __asciiLower = (b) => (b >= __ASCII_A && b <= __ASCII_Z ? b + 0x20 : b);
const __allAscii = (u8) => {
  for (let i = 0; i < u8.length; i++) if (u8[i] >= 0x80) return false;
  return true;
};

/* Issue #287: text search must search the bytes that are actually stored in
 * the binary.  ASCII keeps the legacy case-insensitive behaviour; non-ASCII is
 * exact UTF-8 so Japanese/emoji remain byte-accurate across chunk boundaries. */
async function runSearchHardened(args) {
  if (!args || args.kind !== 'text') return runSearch(args);
  const region = regions.get(args.regionId);
  if (!region) throw new Error('Unknown region.');
  const results = [];
  const total = Number(region.size);
  const rawFrom = Number(args.from ?? 0);
  const startByte = Math.max(0, Math.min(total, Number.isFinite(rawFrom) ? Math.trunc(rawFrom) : 0));
  const query = String(args.query || '');
  if (!query) throw new Error('Enter text to search for.');

  const rawPat = __utf8Encoder.encode(query);
  if (!rawPat.length) throw new Error('Enter text to search for.');
  const asciiFold = __allAscii(rawPat);
  const pat = rawPat.slice();
  if (asciiFold) for (let i = 0; i < pat.length; i++) pat[i] = __asciiLower(pat[i]);
  const plen = pat.length;
  const cap = 1000;
  const blockSize = 512 * 1024;
  let pos = startByte, scanned = 0, capped = false;
  let carry = new Uint8Array(0);

  while (pos < total) {
    if (cancelled(args.requestId, args.epoch)) return { cancelled: true, results, scanned, capped: false };
    const want = Math.min(blockSize, total - pos);
    const blk = await readRange(region.fileOffset + BigInt(pos), want);
    if (!blk.length) break;
    const joined = carry.length ? concat(carry, blk) : blk;
    const base = pos - carry.length;
    const limit = joined.length - plen + 1;

    for (let i = 0; i < limit; i++) {
      let ok = true;
      for (let j = 0; j < plen; j++) {
        const got = asciiFold ? __asciiLower(joined[i + j]) : joined[i + j];
        if (got !== pat[j]) { ok = false; break; }
      }
      if (!ok) continue;
      const byteOff = base + i;
      const previewFrom = Math.max(0, i - 32);
      const previewTo = Math.min(joined.length, i + plen + 48);
      const preview = __utf8Decoder.decode(joined.subarray(previewFrom, previewTo))
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '·');
      results.push({
        row: Math.floor(byteOff / 4),
        addr: region.vmAddr + BigInt(byteOff),
        text: preview,
        byteOff,
      });
      if (results.length >= cap) { capped = true; break; }
    }

    pos += blk.length;
    scanned = pos - startByte;
    if (capped) break;
    carry = plen > 1
      ? joined.slice(Math.max(0, joined.length - Math.min(plen - 1, joined.length)))
      : new Uint8Array(0);
    self.postMessage({
      t: 'searchProgress', requestId: args.requestId, epoch: args.epoch,
      done: scanned, all: total - startByte, hits: results.length,
    });
    await yieldToQueue();
  }
  return { results, scanned, capped, cancelled: false };
}

function __controlBoundary(w) {
  return Words.isCallImm(w) || Words.isIndirectCall(w) || Words.isBranchImm(w) ||
    Words.isCondBranch(w) || Words.isRet(w) || Words.isBr(w);
}

function __writesLowReg(w) {
  const K = Words.KIND;
  const kind = Words.classifyWord(w);
  if (Words.writesFpDestination(w, kind)) return false;
  // REG-PRFM-PRFOP (#10130, scan-parallel-equivalence): PLDL1KEEP must preserve x0.
  if (kind === K.OTHER && (Words.isPrefetchImmediate(w) || Words.isPrefetchLiteral(w) ||
      Words.isPrefetchUnscaled(w) || Words.isPrefetchRegister(w))) return false;
  return !new Set([
    K.NOP, K.CONDBR, K.CMP, K.BRANCH, K.CALL, K.INDCALL,
    K.RET, K.STORE, K.SYS, K.TRAP,
  ]).has(kind);
}

const __XREF_PAIR_WINDOW = Number.MAX_SAFE_INTEGER;

/* Canonical xref target identity (#5872): bigint, non-negative safe integer,
 * or exact integer numeric string. Structured values must never reach
 * BigInt()'s ToPrimitive: a malformed request gets a hard error instead of
 * aliasing a canonical address and leaking xref evidence. */
// Guard ID: #5872 / lane2-worker-fixes-001 — reject -0 and '-0' directly so
// the same parser protects all production xref paths.
// Failing input: -0 or '-0' -> expected throw 'Invalid xref target.'.
function canonicalAddress(value) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error('Invalid xref target.');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) throw new Error('Invalid xref target.');
    return BigInt(value);
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed < 0n) throw new Error('Invalid xref target.');
    return parsed;
  }
  throw new Error('Invalid xref target.');
}

/* Issue #289: ADRP provenance is local to an uninterrupted definition/use
 * chain.  Register redefinitions and CFG/call boundaries invalidate it. */
async function findXrefsHardened({ regionId, target, limit, requestId, epoch }, region = regions.get(regionId), entryKills = null) {
  if (!region) throw new Error('Unknown region.');
  const Words = globalThis.Words;
  const want = canonicalAddress(target);
  const cap = Math.min(Number(limit) || 2000, 2000);
  const total = Number(region.size);
  const out = [];
  const provenance = AddressProvenance.create({
    words:Words, pairWindow:__XREF_PAIR_WINDOW, entryKills, materializedEntryOnly:true,
    functionStarts:functionStartsForRegion(region), rangeStart:region.vmAddr,
    rangeEnd:region.vmAddr + region.size,
  });
  let index = 0, pos = 0;

  const pushHit = (byteOff, pc, kind) => {
    out.push({ row:byteOff / 4, addr:pc, kind });
    return out.length >= cap;
  };

  while (pos < total && out.length < cap) {
    if (cancelled(requestId, epoch)) return { results:out, cancelled:true, capped:false };
    const blk = await readRange(region.fileOffset + BigInt(pos), Math.min(1024 * 1024, total - pos));
    if (blk.length < 4) break;
    const words = Math.floor(blk.length / 4);
    const dv = new DataView(blk.buffer, blk.byteOffset, words * 4);

    for (let i = 0; i < words; i++, index++) {
      const w = dv.getUint32(i * 4, true);
      const byteOff = pos + i * 4;
      const pc = region.vmAddr + BigInt(byteOff);
      const direct = Words.wordTarget(w, pc);
      if (direct != null && direct === want && pushHit(byteOff, pc, directXrefKind(Words.classifyWord(w)))) break;

      provenance.enter(pc, w);
      // #289: direct xrefs clear all registers on control boundaries.
      if (__controlBoundary(w) || Words.classifyWord(w) === Words.KIND.TRAP) {
        provenance.clear();
        continue;
      }

      const rel = Words.pcRelTarget(w, pc);
      if (rel) {
        if (rel.reg < 31) provenance.note(rel.reg, rel.value, index, !rel.page);
        if (!rel.page && rel.value === want && pushHit(byteOff, pc, 'address')) break;
        continue;
      }

      const pair = Words.pairedOffset(w);
      const full = pair ? provenance.resolvePair(pair, index) : null;
      if (full != null) {
        if (full === want && pushHit(byteOff, pc, pair.load ? 'load' : pair.store ? 'store' : 'address')) break;
        if (pair.rd === 31 && !pair.load && !pair.store && !pair.prefetch) provenance.kill(31);
        continue;
      }

      const mem = Words.memoryAccess(w);
      const knownBase = mem && !pair && !mem.indexed && mem.disp != null
        ? provenance.base(mem.base, index, { allowEntryFallback:true }) : null;
      if (knownBase != null) {
        const first = mem.mode === 'post' ? knownBase : BigInt.asUintN(64, knownBase + mem.disp);
        const hitKind = mem.rmw ? 'rmw' : mem.load ? 'load' : 'store';
        if (first === want && pushHit(byteOff, pc, hitKind)) break;
        if (mem.pair && Number.isSafeInteger(mem.elementSize) && mem.elementSize > 0) {
          const second = BigInt.asUintN(64, first + BigInt(mem.elementSize));
          if (second === want && pushHit(byteOff, pc, hitKind)) break;
        }
      }
      if (mem) {
        if (mem.load && !mem.vector && mem.pair && mem.reg2 != null && mem.reg2 < 31) {
          provenance.kill(mem.reg2);
        }
        if ((mem.mode === 'pre' || mem.mode === 'post') && mem.base != null && mem.base < 31) {
          provenance.kill(mem.base);
        }
        if (mem.statusReg != null && mem.statusReg < 31) {
          provenance.kill(mem.statusReg);
        }
      }

      if (!mem?.vector && __writesLowReg(w)) {
        const d = w & 31;
        if (d < 31) provenance.kill(d);
      }
    }

    pos += words * 4;
    scanProgress(requestId, epoch, pos, total, out.length);
    await yieldToQueue();
  }
  return { results:out, cancelled:false, capped:out.length >= cap };
}

function __mappedDataAddress(slice, addr, codeRegion) {
  if (addr == null) return false;
  for (const r of (slice && slice.regions) || []) {
    if (r === codeRegion || r.zerofill || r.size <= 0n) continue;
    if (addr >= r.vmAddr && addr < r.vmAddr + r.size) return true;
  }
  return false;
}

/*
 * #8832: the executable/file-backed code domains that grant an `.eh_frame` FDE
 * its exact start + extent authority. Only non-zero-fill regions the parser
 * classified as code (`exec`) count; contiguous/overlapping ones are merged
 * into a single continuous code domain so a legitimate FDE spanning adjacent
 * `__text` sub-ranges is preserved, while an FDE reaching across an unrelated
 * mapping or outside every code region stays rejected by the parser.
 */
function __executableCodeRanges(slice) {
  const raw = [];
  for (const r of (slice && slice.regions) || []) {
    if (!r.exec || r.zerofill || !(r.size > 0n)) continue;
    const start = r.vmAddr, end = r.vmAddr + r.size;
    if (end > start) raw.push({ start, end });
  }
  raw.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const merged = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) { if (r.end > last.end) last.end = r.end; continue; }
    merged.push({ start: r.start, end: r.end });
  }
  return merged;
}

function __execInstructionAlign(slice) {
  const arch = (slice && slice.info && slice.info.architecture) || 'arm64';
  return arch === 'arm64' || arch === 'arm64e' || arch === 'arm64_32' ? 4n
    : arch === 'arm' ? 2n : 1n;
}

function __addressBitmap(region) {
  const rows = Math.ceil(Number(region.size) / 4);
  const bits = new Uint8Array(Math.ceil(rows / 8));
  const indexOf = (addr) => {
    if (addr == null || addr < region.vmAddr) return -1;
    const delta = addr - region.vmAddr;
    if (delta >= region.size || (delta & 3n)) return -1;
    const index = Number(delta >> 2n);
    return Number.isSafeInteger(index) ? index : -1;
  };
  return {
    addByteOffset(offset) {
      const index = offset >>> 2;
      bits[index >>> 3] |= 1 << (index & 7);
    },
    add(addr) {
      const index = indexOf(addr);
      if (index >= 0) bits[index >> 3] |= 1 << (index & 7);
    },
    has(addr) {
      const index = indexOf(addr);
      return index >= 0 && !!(bits[index >> 3] & (1 << (index & 7)));
    },
    forEach(fn) {
      const lo = region.vmAddr;
      for (let byteIdx = 0; byteIdx < bits.length; byteIdx++) {
        let b = bits[byteIdx];
        if (!b) continue;
        const base = byteIdx * 8;
        for (let bit = 0; bit < 8 && b; bit++, b >>>= 1) {
          if (!(b & 1)) continue;
          const idx = base + bit;
          if (idx >= rows) return;
          fn(lo + BigInt(idx) * 4n);
        }
      }
    },
  };
}

async function __functionEvidence(region, slice, requestId, unwindLimit = 200_000,
                                  requestEpoch = undefined, strict = false, background = false) {
  const autoWasm = strict === true;
  const explicitEpoch = requestEpoch !== undefined;
  const epoch = explicitEpoch ? requestEpoch : __resolveActiveGuessEpoch(requestId);
  // Guard ID: lane2-worker-fixes-002 / lane2-worker-fixes-003 — fail closed if
  // concurrent epochs share the same bare requestId (epoch === null), and never
  // fall back to currentEpoch when epoch is null/undefined because doing so
  // would borrow another epoch's __metaReadCacheByReq entry.
  if (epoch === null) {
    return {
      cancelled: true,
      incomplete: true,
      truncationReason: explicitEpoch ? 'missing-request-epoch' : 'ambiguous-request-epoch',
    };
  }
  const readMeta = typeof readMetadataRange === 'function' && epoch != null
    ? (off, len) => readMetadataRange(off, len, requestId, epoch)
    : readRange;
  const reqCache = requestId != null && epoch != null && typeof __metaReadCacheByReq !== 'undefined'
    ? __metaReadCacheByReq.get(requestKey(epoch, requestId))
    : null;
  const validCache = reqCache && reqCache.file === file && reqCache.epoch === currentEpoch ? reqCache : null;
  const lo = region.vmAddr, hi = region.vmAddr + region.size;
  const relocatedBranchSites = slice?.info?.filetype === 1 ? arm64ObjectBranchRelocationSites(slice.info, region) : null;
  const imageBase = slice && slice.info ? slice.info.textVM : null;
  const Words = globalThis.Words;
  const discoveryBridge = globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.();
  if (autoWasm && !discoveryBridge?.wasmDiscoveryRecords) throw new Error('AUTO_WASM_REQUIRED: discovery_records');
  const native = autoWasm ? discoveryBridge : null;
  const data = new Set(), structured = new Set(), relativeCodeCandidates = new Set(), imageRelativeCodeCandidates = new Map();
  const exactMetadata = __addressBitmap(region);
  const directBranches = [];
  const unwind = __addressBitmap(region);
  const directCalls = __addressBitmap(region);
  const prologues = __addressBitmap(region);
  const terminalStarts = __addressBitmap(region);
  const indirectTerminalStarts = __addressBitmap(region);
  const trapTerminalStarts = __addressBitmap(region);
  const conditionalTargets = __addressBitmap(region);
  const tailCalls = __addressBitmap(region);
  const indirectThunkStarts = __addressBitmap(region);
  const repeatedThunkStarts = __addressBitmap(region);
  const repeatedDirectTailStarts = __addressBitmap(region);
  const exceptionLandingPads = __addressBitmap(region);
  const interiorFrameSetups = __addressBitmap(region);
  const denseAddressLeafStarts = __addressBitmap(region);
  const trapPeriodicGroups = [];
  const trapStrideGroups = [];
  const adrpReturnGroups = [];
  const tailCallCounts = new Map();
  const tailFrameCounts = new Map();
  const tailAddSpTargets = new Set(), tailFrameTargets = new Set();
  let ehFrameRanges = [];
  let metadataIncomplete = false;
  let metadataTruncationReason = null;
  const boundedUnwindLimit = typeof unwindLimit === 'number' && Number.isSafeInteger(unwindLimit) && unwindLimit >= 0
    ? Math.min(unwindLimit, 200_000)
    : 0;

  if (slice && imageBase != null) {
    // Merge exact runtime metadata collectors from the current branch with
    // the hardened boundary evidence below. These helpers parse ABI-defined
    // Objective-C, initializer, and Swift reflection function references.
    const methodStarts = await objcMethodImplementationStarts(slice, lo, hi, imageBase, requestId, epoch, native);
    for (const a of methodStarts) exactMetadata.add(a);
    if (methodStarts.truncated) { metadataIncomplete = true; metadataTruncationReason ||= 'objc-methodlist-' + (methodStarts.truncationReason || 'truncated'); }
    const initStarts = await initializerFunctionStarts(slice, lo, hi, imageBase, requestId, epoch, native);
    for (const a of initStarts) exactMetadata.add(a);
    if (initStarts.truncated) { metadataIncomplete = true; metadataTruncationReason ||= 'legacy-init-' + (initStarts.truncationReason || 'truncated'); }
    const swiftStarts = await swiftReflectionFunctionStarts(slice, lo, hi, requestId, epoch, native);
    for (const a of swiftStarts) exactMetadata.add(a);
    if (swiftStarts.truncated) { metadataIncomplete = true; metadataTruncationReason ||= 'swift-reflection-' + (swiftStarts.truncationReason || 'truncated'); }
    const unwindRegion = (slice.regions || []).find((r) => r.section === '__unwind_info' && r.size > 0n);
    let unwindLsdaEntries = [];
    if (unwindRegion && unwindRegion.size < 16n * 1024n * 1024n) {
      try {
        const buf = await readMeta(unwindRegion.fileOffset, Number(unwindRegion.size));
        const unwindKey = `${unwindRegion.fileOffset}:${unwindRegion.size}:${imageBase}:${boundedUnwindLimit}`;
        let unwindStarts = validCache?.unwind?.get(unwindKey);
        if (!unwindStarts) {
          unwindStarts = MachO.parseUnwindStarts(buf, imageBase, { records:native && ((...args)=>discoveryRecords(native,...args)), maxResults: boundedUnwindLimit, maxWork: boundedUnwindLimit, shouldCancel: () => cancelled(requestId, epoch) });
          if (validCache && unwindStarts.truncationReason !== 'cancelled') {
            validCache.unwind.set(unwindKey, unwindStarts);
          }
        }
        for (const a of unwindStarts) if (a >= lo && a < hi) unwind.add(a);
        if (unwindStarts.truncated) { metadataIncomplete = true; metadataTruncationReason ||= 'unwind-starts-' + (unwindStarts.truncationReason || 'truncated'); }
        unwindLsdaEntries = MachO.parseUnwindLsdaEntries(buf, imageBase, { records:native && ((...args)=>discoveryRecords(native,...args)), maxResults: boundedUnwindLimit, maxWork: boundedUnwindLimit, shouldCancel: () => cancelled(requestId, epoch) });
        if (unwindLsdaEntries.truncated) { metadataIncomplete = true; metadataTruncationReason ||= 'unwind-lsda-' + (unwindLsdaEntries.truncationReason || 'truncated'); }
        await yieldToQueue();
        if (cancelled(requestId, epoch)) return { cancelled: true, incomplete: true, truncationReason: 'cancelled' };
      } catch (error) { if (error?.code==='AUTO_WASM_REQUIRED') throw error; /* malformed unwind metadata */ }
    }

    const exceptRegion = (slice.regions || []).find((r) => r.section === '__gcc_except_tab' && r.size > 0n);
    if (exceptRegion && unwindLsdaEntries.length && exceptRegion.size < 16n * 1024n * 1024n) {
      try {
        const buf = await readMeta(exceptRegion.fileOffset, Number(exceptRegion.size));
        for (const a of MachO.parseLsdaLandingPads(buf, exceptRegion.vmAddr, unwindLsdaEntries, {
          records:native && ((...args)=>discoveryRecords(native,...args)),
          pointerSize: slice.info?.is64 === false ? 4 : 8, textBase: imageBase,
        })) if (a >= lo && a < hi) exceptionLandingPads.add(a);
      } catch (error) { if (error?.code==='AUTO_WASM_REQUIRED') throw error; /* malformed LSDA is not evidence */ }
    }

    // `.eh_frame` FDEs carry both an exact function start and its extent.
    // Starts reinforce compact-unwind metadata; extents let the hardened pass
    // reject heuristic "function starts" that are actually exception cleanup
    // / landing-pad code inside an existing FDE.
    const ehFrameRegion = (slice.regions || []).find((r) => (r.section === '__eh_frame' || r.section === '.eh_frame') && r.size > 0n);
    if (ehFrameRegion && ehFrameRegion.size < 16n * 1024n * 1024n) {
      try {
        const buf = await readMeta(ehFrameRegion.fileOffset, Number(ehFrameRegion.size));
        ehFrameRanges = MachO.parseEhFrameRanges(buf, ehFrameRegion.vmAddr, {
          records:native && ((...args)=>discoveryRecords(native,...args)),
          pointerSize: slice.info?.is64 === false ? 4 : 8, textBase: imageBase,
          execRanges: __executableCodeRanges(slice), align: __execInstructionAlign(slice),
        }).filter((x) => x.end > lo && x.start < hi);
        for (const x of ehFrameRanges) if (x.start >= lo && x.start < hi) unwind.add(x.start);
      } catch (error) { if (error?.code==='AUTO_WASM_REQUIRED') throw error; ehFrameRanges = []; /* malformed DWARF is not evidence */ }
    }

    // S_MOD_INIT_FUNC_OFFSETS stores 32-bit offsets from the image base to
    // initializer entry points. Unlike heuristic data pointers, these are
    // linker-defined function metadata and are safe exact seeds.
    for (const r of slice.regions || []) {
      if (r.section !== '__init_offsets' || r.size <= 0n || r.size > 16n * 1024n * 1024n) continue;
      try {
        const buf = await readMeta(r.fileOffset, Number(r.size));
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        for (const p of functionMetadataSlots(discoveryBridge, buf, 0n, imageBase, lo, hi, 3, 0, autoWasm)) {
          const target = imageBase + BigInt(dv.getUint32(p, true));
          if (target >= lo && target < hi && !(target & 3n)) { structured.add(target); exactMetadata.add(target); }
        }
      } catch (error) { if (error?.code === 'AUTO_WASM_REQUIRED') throw error; /* malformed initializer metadata is ignored */ }
    }

    for (const r of slice.regions || []) {
      if (r.section !== '__objc_methlist' || r.size <= 0n || r.size > 32n * 1024n * 1024n) continue;
      try {
        const buf = await readMeta(r.fileOffset, Number(r.size));
        const starts = MachO.parseObjcMethodStarts(buf, r.vmAddr, {
          records:native && ((...args)=>discoveryRecords(native,...args)),
          regions: slice.regions || [], imageBase, architecture: slice.info?.architecture || 'arm64',
          shouldCancel: () => cancelled(requestId, epoch),
        });
        for (const a of starts) {
          if (a >= lo && a < hi) { structured.add(a); exactMetadata.add(a); }
        }
        if (starts.truncated) { metadataIncomplete = true; metadataTruncationReason ||= 'objc-method-starts-' + (starts.truncationReason || 'truncated'); }
      } catch (error) { if (error?.code==='AUTO_WASM_REQUIRED') throw error; /* malformed Objective-C metadata is not evidence */ }
    }

    // Apple runtimes frequently store code references as signed 32-bit
    // offsets relative to the metadata field. Treat them as candidates only;
    // the code scan below must independently confirm an actual boundary.
    for (const r of slice.regions || []) {
      if (r.size <= 0n || r.size > 32n * 1024n * 1024n) continue;
      const sec = r.section || '';
      const relativeMetadata = sec === '__constg_swiftt' || sec.startsWith('__swift5_') ||
        (sec === '__const' && (r.segment === '__TEXT' || r.segment === '__DATA_CONST'));
      if (!relativeMetadata) continue;
      // REG-WORKER-PROVENANCE (worker-fixes-hardening.test.mjs): Darwin
      // __DATA_CONST,__const may also hold raw image offsets. Track table
      // adjacency within each section and repeated targets across sections
      // while reading the same words, without rescanning vtables or metadata.
      const imageOffsets = sec === '__const' && r.segment === '__DATA_CONST';
      try {
        const buf = await readMeta(r.fileOffset, Number(r.size));
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        let previous = null, next = 0;
        for (const p of functionMetadataSlots(discoveryBridge, buf, r.vmAddr, imageBase, lo, hi, imageOffsets ? 2 : 1, 0, autoWasm)) {
          if (p !== next) previous = null;
          next = p + 4;
          const delta = dv.getInt32(p, true);
          const target = r.vmAddr + BigInt(p) + BigInt(delta);
          if (target >= lo && target < hi && !(target & 3n)) relativeCodeCandidates.add(target);
          if (!imageOffsets) continue;
          const address = imageBase + BigInt(delta >>> 0);
          if (address < lo || address >= hi || (address & 3n)) {
            previous = null;
            continue;
          }
          if (previous !== null) imageRelativeCodeCandidates.set(previous, true);
          imageRelativeCodeCandidates.set(address, previous !== null || imageRelativeCodeCandidates.has(address));
          previous = address;
        }
      } catch (error) { if (error?.code === 'AUTO_WASM_REQUIRED') throw error; /* malformed metadata is not evidence */ }
      if (cancelled(requestId, epoch)) break;
    }

    for (const r of slice.regions || []) {
      if (r.size <= 0n || r.size > 32n * 1024n * 1024n) continue;
      if (!/^__(const|data|objc_const|cfstring)$/.test(r.section || '')) continue;
      try {
        const buf = await readMeta(r.fileOffset, Number(r.size));
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        // REG-DISCOVERY-POINTERS: keep only the current Itanium vtable
        // run. A section of 32 MiB used to allocate two arrays of four
        // million boxed pointers even if no method was present.
        let nextMethod = -1;
        for (const p of functionMetadataSlots(discoveryBridge, buf, 0n, imageBase, lo, hi, 0, 0, autoWasm)) {
          const t = sanitizeStubPointer(dv.getBigUint64(p, true), imageBase);
          if (t == null || t < lo || t >= hi || (t & 3n)) continue;
          data.add(t);
          if (p !== nextMethod) {
            // [offset-to-top][typeinfo][method...]. Only a mapped header
            // outside the code region can authorize a new method run.
            if (p < 16) continue;
            const off = dv.getBigInt64(p - 16, true);
            if (off < -0x100000n || off > 0x100000n) continue;
            const ti = sanitizeStubPointer(dv.getBigUint64(p - 8, true), imageBase);
            if (!__mappedDataAddress(slice, ti, region)) continue;
          }
          structured.add(t);
          nextMethod = p + 8;
        }
      } catch (error) { if (error?.code === 'AUTO_WASM_REQUIRED') throw error; /* unreadable metadata is ignored */ }
      if (cancelled(requestId, epoch)) break;
    }
  }

  if (native) {
    // No memory views survive a page boundary. Only materialize addresses
    // for evidence which is not already backed by a region bitmap.
    let cursor=new Uint32Array(4608), pos=0, run=[];
    const scan=typeof readScanBlock==='function'?readScanBlock:readRange;
    const blockSize=typeof STREAM_SCAN_BLOCK==='number'?STREAM_SCAN_BLOCK:1048576;
    const pause=typeof createYielder==='function'?createYielder(16):yieldToQueue;
    const page=Math.min(32768,native.DISCOVERY_SCAN_WORDS || 32768);
    const size=Number(region.size);
    const consume=(words,finish)=>{
      const relocations=new Uint32Array(words.length);
      if (relocatedBranchSites?.size) {
        for (let i=0;i<words.length;++i) relocations[i]=+relocatedBranchSites.has(lo+BigInt(pos+4*i));
      }
      const data=native.wasmFunctionStream?.(cursor,words,relocations,pos,size,lo,finish);
      if (!data) throw new Error('AUTO_WASM_REQUIRED: function_stream');
      cursor=data.cursor;
      const events=data.events;
      for (let i=0;i<events.length;i+=3) {
        const f=events[i], offset=events[i+1], dest=events[i+2];
        if (f&32768) {
          const start=lo+BigInt(offset);
          const target=(BigInt(f&1)<<64n)+(BigInt(events[i+4])<<32n)+BigInt(dest);
          if (run.length && run[run.length-1].start+12n!==start) {
            if (run.length>=2) adrpReturnGroups.push(run);
            run=[];
          }
          run.push({start,target});
          i+=3;
          continue;
        }
        if (f&196608) {
          const group=Array.from({length:dest>>>8},(_,j)=>lo+BigInt(offset+j*4*(dest&255)));
          (f===65536?trapStrideGroups:trapPeriodicGroups).push(group);
          continue;
        }
        if (f&1) prologues.addByteOffset(offset);
        if (f&2) interiorFrameSetups.addByteOffset(offset);
        if (f&4) terminalStarts.addByteOffset(offset);
        if (f&8) indirectTerminalStarts.addByteOffset(offset);
        if (f&16) trapTerminalStarts.addByteOffset(offset);
        if (f&32) denseAddressLeafStarts.addByteOffset(offset);
        if (f&64) indirectThunkStarts.addByteOffset(offset);
        if (f&128) repeatedThunkStarts.addByteOffset(offset);
        if (f&256) repeatedDirectTailStarts.addByteOffset(offset);
        if (f&512) directCalls.addByteOffset(dest);
        if (f&1024) conditionalTargets.addByteOffset(dest);
        if ((f&2048) && directBranches.length<400000) directBranches.push(offset,dest);
        if (f&28672) {
          const t=lo+BigInt(dest);
          if (f&4096) tailCallCounts.set(t,(tailCallCounts.get(t)||0)+1);
          if (f&8192) tailFrameCounts.set(t,(tailFrameCounts.get(t)||0)+1);
          if (f&16384) tailAddSpTargets.add(t);
        }
      }
      pos+=4*words.length;
    };
    while (pos+4<=size) {
      if (cancelled(requestId,epoch)) return {cancelled:true,incomplete:true,truncationReason:'cancelled'};
      const buf=await scan(region.fileOffset+BigInt(pos),Math.min(blockSize,size-pos));
      if (buf.length<4) break;
      for (let i=0;i+4<=buf.length;i+=4*page) {
        if (cancelled(requestId,epoch)) return {cancelled:true,incomplete:true,truncationReason:'cancelled'};
        const n=Math.min(page,Math.floor((buf.length-i)/4));
        const block=buf.byteOffset%4?buf.slice(i,i+n*4):buf.subarray(i,i+n*4);
        consume(new Uint32Array(block.buffer,block.byteOffset,n),false);
        await pause();
        // REG-INDEX-EVIDENCE (#10211, scan-parallel-equivalence.test.mjs):
        // foreground evidence must not wait behind a paused background scan.
        if (background) await globalThis.HexScanCore?.indexCheckpoint?.(() => cancelled(requestId,epoch));
      }
    }
    consume(new Uint32Array(),true);
    if (run.length>=2) adrpReturnGroups.push(run);
    const boundary=a=>+prologues.has(a) | (+terminalStarts.has(a)<<1);
    __nativePromote(native,tailCallCounts,0,boundary,tailCalls);
    __nativePromote(native,tailAddSpTargets,1,boundary,tailCalls);
    __nativePromote(native,tailFrameCounts,2,boundary,tailCalls);
    __nativePromote(native,relativeCodeCandidates,3,a=>boundary(a) |
      (+indirectTerminalStarts.has(a)<<2) | (+directCalls.has(a)<<3) | (+unwind.has(a)<<4),structured);
    __nativePromote(native,imageRelativeCodeCandidates,4,(a,layout)=>
      +indirectTerminalStarts.has(a) | (+trapTerminalStarts.has(a)<<1) | (+layout<<2) |
      (+exactMetadata.has(a)<<3) | (+unwind.has(a)<<4) | (+directCalls.has(a)<<5) |
      (+prologues.has(a)<<6) | (+tailCalls.has(a)<<7) | (+indirectThunkStarts.has(a)<<8) |
      (+repeatedThunkStarts.has(a)<<9) | (+repeatedDirectTailStarts.has(a)<<10) |
      (+exceptionLandingPads.has(a)<<11) | (+denseAddressLeafStarts.has(a)<<12),structured);
  } else {
  let pos = 0, prevEnd = true, prevTrap = false, prevWord = null, prevPrevWord = null, prevThirdWord = null;
  let lastAddressLeafStart = null;
  let lastIndirectBranch = null, betweenIndirectKinds = [];
  let lastDirectNextBranch = null, betweenDirectNextKinds = [];
  let directRepeatSig = null, directRepeatStarts = [];
  let repeatSig = null, repeatStarts = [];
  const flushRepeatedThunks = () => {
    if (repeatStarts.length >= 3) for (const a of repeatStarts) repeatedThunkStarts.add(a);
    repeatSig = null; repeatStarts = [];
  };
  const flushRepeatedDirectTails = () => {
    // Five same-shape straight-line leaf blocks in a row is strong compiler
    // layout evidence. Requiring repetition prevents ordinary CFG fallthrough
    // branches from becoming synthetic function starts.
    if (directRepeatStarts.length >= 5) for (const a of directRepeatStarts) repeatedDirectTailStarts.add(a);
    directRepeatSig = null; directRepeatStarts = [];
  };
  let trapRunStart = null, trapRunValues = [];
  let inlineUdfRunStart = null, inlineUdfValues = [];
  let adrpReturnRun = [];
  const flushAdrpReturnRun = () => {
    if (adrpReturnRun.length >= 2) adrpReturnGroups.push(adrpReturnRun);
    adrpReturnRun = [];
  };
  const flushInlineUdfRun = () => {
    /* Clang/Swift sometimes place fixed-width 16-byte descriptor records in
       executable islands immediately beside their generated entry points.
       AArch64 decodes the small descriptor fields as UDF immediates.  Do not
       key off any descriptor value: infer the 4-word record layout from a
       homogeneous UDF run and require a small, low-entropy header column. */
    if (inlineUdfRunStart != null && inlineUdfValues.length >= 8 &&
        inlineUdfValues.length <= 256 && (inlineUdfValues.length % 4) === 0 &&
        trapPeriodicGroups.length < 1024) {
      const headers = [];
      for (let i = 0; i < inlineUdfValues.length; i += 4) headers.push(inlineUdfValues[i]);
      const distinct = new Set(headers);
      if (headers.every((value) => value > 0 && value <= 0x40) && distinct.size <= 3) {
        trapPeriodicGroups.push(headers.map((_, i) => inlineUdfRunStart + BigInt(i * 16)));
      }
    }
    inlineUdfRunStart = null; inlineUdfValues = [];
  };
  const flushTrapRun = () => {
    if (trapRunStart != null && trapRunValues.length >= 12 && trapRunValues.length <= 4096 && trapPeriodicGroups.length < 1024) {
      // Some compiler/linker generated trap-stub tables are self-describing:
      // the first trap payload is the fixed record width in bytes.  Record
      // this inferred layout only when it spans at least four records and
      // every record head carries a small aligned trap payload as an
      // independent sanity check.  Acceptance still requires a known function
      // anchor in the hardened pass below.
      const stride = trapRunValues[0] >>> 0;
      if (stride >= 12 && stride <= 128 && (stride & 3) === 0) {
        const step = stride >>> 2;
        const group = [];
        let sane = true;
        for (let i = 0; i < trapRunValues.length; i += step) {
          const v = trapRunValues[i] >>> 0;
          if (v < 4 || v > 256 || (v & 3) !== 0) { sane = false; break; }
          group.push(trapRunStart + BigInt(i * 4));
        }
        if (sane && group.length >= 4) trapStrideGroups.push(group);
      }
      const positions = new Map();
      for (let i = 0; i < trapRunValues.length; i++) {
        const v = trapRunValues[i];
        let list = positions.get(v);
        if (!list) positions.set(v, list = []);
        list.push(i);
      }
      for (const list of positions.values()) {
        if (list.length < 4) continue;
        for (let i = 0; i + 3 < list.length && trapPeriodicGroups.length < 1024; i++) {
          const gap = list[i + 1] - list[i];
          if (gap < 3 || gap > 16) continue;
          let j = i + 2;
          while (j < list.length && list[j] - list[j - 1] === gap) j++;
          if (j - i >= 4) {
            trapPeriodicGroups.push(list.slice(i, j).map((k) => trapRunStart + BigInt(k * 4)));
            i = j - 2;
          }
        }
      }
    }
    trapRunStart = null; trapRunValues = [];
  };
  // REG-DISCOVERY-BITMAP: a signed B/BL displacement can carry over the
  // 64-bit address boundary, but wrapping cannot land back in a region of
  // at most 4 GiB. Keep the BigInt path for wider/non-canonical regions.
  const regionBytes = Number(region.size);
  const bitmapOffsets = regionBytes <= 0x100000000 && lo >= 0n && hi <= (1n << 64n);
  const afterTerminal = 1 << 30, bitmapOnly = 1 << 31;
  const scanReader = typeof readScanBlock === 'function' ? readScanBlock : readRange;
  const scanBlockSize = typeof STREAM_SCAN_BLOCK === 'number' ? STREAM_SCAN_BLOCK : 1024 * 1024;
  const maybeYield = typeof createYielder === 'function' ? createYielder(16) : yieldToQueue;
  while (pos < Number(region.size)) {
    if (cancelled(requestId, epoch)) break;
    const blk = await scanReader(region.fileOffset + BigInt(pos), Math.min(scanBlockSize, Number(region.size) - pos));
    if (blk.length < 4) break;
    const n = Math.floor(blk.length / 4);
    const dv = new DataView(blk.buffer, blk.byteOffset, n * 4);
    for (const { base, events, length } of functionDiscoveryBatches(discoveryBridge, blk, n, true, autoWasm)) {
      if (cancelled(requestId, epoch)) return { cancelled: true, incomplete: true, truncationReason: 'cancelled' };
      let nextIndex = base;
      for (let row = 0; row < length; row++) {
        const header = events ? events[row * 2] : 0;
        const local = events ? header & 0xffff : row;
        const i = base + local;
        if (bitmapOffsets && (header & bitmapOnly)) {
          const offset = pos + i * 4;
          if (header & afterTerminal) terminalStarts.addByteOffset(offset);
          if (header & DISCOVERY_PROLOGUE) prologues.addByteOffset(offset);
          if (header & DISCOVERY_INTERIOR_FRAME) interiorFrameSetups.addByteOffset(offset);
          const dest = offset + events[row * 2 + 1];
          if (dest >= 0 && dest < regionBytes) {
            const kind = (header >>> 16) & 255;
            if (kind === Words.KIND.CONDBR) conditionalTargets.addByteOffset(dest);
            else if ((kind === Words.KIND.CALL || kind === Words.KIND.BRANCH) &&
                     !relocatedBranchSites?.has(lo + BigInt(offset))) {
              if (kind === Words.KIND.CALL) directCalls.addByteOffset(dest);
              else if (directBranches.length < 400000) directBranches.push(offset, dest);
            }
          }
          continue;
        }
        const w = dv.getUint32(i * 4, true);
        const pc = region.vmAddr + BigInt(pos + i * 4);
        // REG-DISCOVERY-WINDOW: the sparse scanner preserves every active
        // run and its flush instruction. After a gap recover the raw words
        // needed for the next RET/BR thunk, including the masked load form.
        if (i !== nextIndex) {
          prevThirdWord = dv.getUint32((i - 3) * 4, true);
          prevPrevWord = dv.getUint32((i - 2) * 4, true);
          prevWord = dv.getUint32((i - 1) * 4, true);
          prevEnd = !!(header & afterTerminal);
          prevTrap = false;
        }
        nextIndex = i + 1;
        const currentKind = events ? (header >>> 16) & 255 : Words.classifyWord(w);
        const hasHistory = events && local >= 3;
        if (events ? header & DISCOVERY_PROLOGUE : Words.looksLikePrologue(w)) prologues.add(pc);
        if (Words.isRet(w) && prevWord != null && prevPrevWord != null &&
            Words.classifyWord(prevPrevWord) === Words.KIND.ADRP && Words.classifyWord(prevWord) === Words.KIND.ARITH) {
          const start = pc - 8n;
          const baseReg = prevPrevWord & 31;
          const addRd = prevWord & 31, addRn = (prevWord >>> 5) & 31;
          if (baseReg === 0 && addRd === 0 && addRn === 0) {
            if (lastAddressLeafStart === start - 12n) {
              denseAddressLeafStarts.add(lastAddressLeafStart);
              denseAddressLeafStarts.add(start);
            }
            lastAddressLeafStart = start;
          } else {
            lastAddressLeafStart = null;
          }
        }
        if (hasHistory) {
          if (header & DISCOVERY_INTERIOR_FRAME) interiorFrameSetups.add(pc);
        } else if (prevWord != null) {
          const pm = Words.memoryAccess(prevWord);
          const fpSetup = ((w >>> 23) & 0x1ff) === 0x122 && ((w >>> 5) & 31) === 31 && (w & 31) === 29;
          const savedFpLr = pm && pm.store && pm.pair && pm.base === 31 &&
            ((pm.reg === 29 && pm.reg2 === 30) || (pm.reg === 30 && pm.reg2 === 29));
          if (fpSetup && savedFpLr) interiorFrameSetups.add(pc);
        }
        if (prevEnd) terminalStarts.add(pc);
        if (prevWord != null && Words.isBr(prevWord)) indirectTerminalStarts.add(pc);
        if (prevTrap) trapTerminalStarts.add(pc);
        const conditional = Words.isCondBranch(w);
        const direct = Words.isBranchImm(w) && !relocatedBranchSites?.has(pc);
        const call = Words.isCallImm(w) && !relocatedBranchSites?.has(pc);
        const target = !(direct || call || conditional) ? null
          : events ? BigInt.asUintN(64, pc + BigInt(events[row * 2 + 1]))
          : conditional ? Words.condBranchTarget(w, pc) : Words.branchImm26(w, pc);
        if (target != null && target >= lo && target < hi) {
          if (call) directCalls.add(target);
          if (conditional) conditionalTargets.add(target);
          if (direct && directBranches.length < 400000) directBranches.push(Number(pc - lo), Number(target - lo));
        }
        // Repeated `adrp; add; ret` leaf blocks can be either genuine
        // address-returning functions or labels inside a larger compiler-emitted
        // code island. Record their resolved targets so the hardened pass can
        // distinguish independently seeded function tables from duplicated
        // in-function islands without relying on addresses or immediates.
        if (prevPrevWord != null && prevWord != null && Words.isRet(w)) {
          const rel = Words.pcRelTarget(prevPrevWord, pc - 8n);
          const off = Words.pairedOffset(prevWord);
          if (rel && off && !off.load && rel.reg === off.rn) {
            const start = pc - 8n;
            const item = { start, target: rel.value + off.imm };
            if (adrpReturnRun.length && start !== adrpReturnRun[adrpReturnRun.length - 1].start + 12n) flushAdrpReturnRun();
            adrpReturnRun.push(item);
          } else {
            flushAdrpReturnRun();
          }
        } else if (adrpReturnRun.length && (prevPrevWord == null || prevWord == null || pc > adrpReturnRun[adrpReturnRun.length - 1].start + 20n)) {
          flushAdrpReturnRun();
        }

        if (prevWord != null && direct) {
          const t = target;
          const pairRestoresFrame = (x) => {
            if (x == null) return false;
            const m = Words.memoryAccess(x);
            return !!(m && m.load && m.pair && m.base === 31 &&
              ((m.reg === 29 && m.reg2 === 30) || (m.reg === 30 && m.reg2 === 29)));
          };
          const addRestoresSp = (x) => x != null && ((x >>> 23) & 0x1ff) === 0x122 &&
            ((x >>> 5) & 31) === 31 && (x & 31) === 31;
          if (t != null && t >= lo && t < hi) {
            if (hasHistory ? header & DISCOVERY_RESTORED_PAIR : pairRestoresFrame(prevWord)) tailCallCounts.set(t, (tailCallCounts.get(t) || 0) + 1);
            // Tail calls commonly restore several callee-saved pairs before the
            // final branch, so FP/LR need not be the immediately preceding ldp.
            if (hasHistory ? header & DISCOVERY_RESTORED_FRAME : pairRestoresFrame(prevWord) || pairRestoresFrame(prevPrevWord) || pairRestoresFrame(prevThirdWord)) {
              tailFrameTargets.add(t);
              tailFrameCounts.set(t, (tailFrameCounts.get(t) || 0) + 1);
            }
            // A final `add sp, sp, #imm ; b target` is a stack-teardown tail
            // call. It is promoted only after the target is independently seen
            // at another terminal/prologue boundary below.
            if (hasHistory ? header & DISCOVERY_RESTORED_SP : addRestoresSp(prevWord)) tailAddSpTargets.add(t);
          }
        }

        // Common virtual-dispatch thunk: load the dispatch object through an
        // x0 pre-index access, load a method pointer from it, then `br` to that
        // pointer. The indirect branch has no fallthrough; the following word
        // is therefore a fresh code island/function candidate rather than part
        // of the thunk. Register chaining prevents treating jump-table `br`s as
        // this pattern.
        if (prevPrevWord != null && prevWord != null && Words.isBr(w)) {
          const a = Words.memoryAccess(prevPrevWord);
          const b = Words.memoryAccess(prevWord);
          const brReg = (w >>> 5) & 31;
          if (a && b && a.load && b.load && a.base === 0 && a.mode === 'pre' &&
              b.base === a.reg && b.reg === brReg && pc + 4n < hi) {
            indirectThunkStarts.add(pc + 4n);
          }
          // Masked dispatch tail used by pointer-auth/vtable style thunks:
          //   ldr rBase, [...] ; and rBase, rBase, rMask
          //   ldr rTarget, [rBase, ...] ; br rTarget
          // The register chain makes this distinct from a generic computed
          // switch branch, and the indirect branch terminates the thunk.
          if (prevThirdWord != null) {
            const baseLoad = Words.memoryAccess(prevThirdWord);
            const targetLoad = Words.memoryAccess(prevWord);
            const logicReg = prevPrevWord & 31;
            const logicRn = (prevPrevWord >>> 5) & 31;
            if (baseLoad && targetLoad && baseLoad.load && targetLoad.load &&
                Words.classifyWord(prevPrevWord) === Words.KIND.LOGIC &&
                baseLoad.reg === logicReg && logicRn === logicReg &&
                targetLoad.base === logicReg && targetLoad.reg === brReg && pc + 4n < hi) {
              indirectThunkStarts.add(pc + 4n);
            }
          }
        }
        // Repeated short indirect-branch thunks are a common compiler ABI
        // layout (vtable/witness forwarding tables). Detect the repetition
        // structurally instead of hard-coding any one instruction sequence.
        // Three adjacent same-shape thunks are required before contributing
        // boundaries, which avoids treating an ordinary switch CFG as a table
        // of functions.
        // Some compiler-generated leaf helpers are emitted as repeated, fixed-
        // shape straight-line blocks whose final `b` targets the very next word.
        // A single `b .+4` proves nothing, but five adjacent blocks with the same
        // shape and no other control-flow instruction form a robust table-like
        // function layout. Learn both the width and shape from the binary.
        if (lastDirectNextBranch != null && betweenDirectNextKinds.length <= 8) betweenDirectNextKinds.push(currentKind);
        if (direct) {
          const nextTarget = target;
          if (nextTarget === pc + 4n) {
            if (lastDirectNextBranch != null && betweenDirectNextKinds.length >= 2 && betweenDirectNextKinds.length <= 8) {
              const controlCount = betweenDirectNextKinds.reduce((n, k) => n + Number(
                k === Words.KIND.BRANCH || k === Words.KIND.CONDBR || k === Words.KIND.CALL ||
                k === Words.KIND.INDCALL || k === Words.KIND.RET), 0);
              if (controlCount === 1 && betweenDirectNextKinds[betweenDirectNextKinds.length - 1] === Words.KIND.BRANCH) {
                const sig = betweenDirectNextKinds.length + ':' + betweenDirectNextKinds.join(',');
                if (sig === directRepeatSig) directRepeatStarts.push(pc + 4n);
                else {
                  flushRepeatedDirectTails();
                  directRepeatSig = sig;
                  directRepeatStarts = [lastDirectNextBranch + 4n, pc + 4n];
                }
              } else {
                flushRepeatedDirectTails();
              }
            } else {
              flushRepeatedDirectTails();
            }
            lastDirectNextBranch = pc;
            betweenDirectNextKinds = [];
          }
        }
        if (lastDirectNextBranch != null && betweenDirectNextKinds.length > 8) {
          flushRepeatedDirectTails();
          lastDirectNextBranch = null;
          betweenDirectNextKinds = [];
        }
        const smallUdf = w !== 0 && (w >>> 16) === 0;
        if (smallUdf) {
          if (inlineUdfRunStart == null) inlineUdfRunStart = pc;
          if (inlineUdfValues.length < 257) inlineUdfValues.push(w);
        } else {
          flushInlineUdfRun();
        }
        if (currentKind === Words.KIND.TRAP) {
          if (trapRunStart == null) trapRunStart = pc;
          if (trapRunValues.length < 4097) trapRunValues.push(w);
        } else {
          flushTrapRun();
        }
        if (lastIndirectBranch != null && betweenIndirectKinds.length <= 12) betweenIndirectKinds.push(currentKind);
        if (Words.isBr(w)) {
          if (lastIndirectBranch != null && betweenIndirectKinds.length > 0 && betweenIndirectKinds.length <= 12) {
            const start = lastIndirectBranch + 4n;
            const sig = betweenIndirectKinds.join(',');
            if (sig === repeatSig) repeatStarts.push(start);
            else { flushRepeatedThunks(); repeatSig = sig; repeatStarts = [start]; }
          } else {
            flushRepeatedThunks();
          }
          lastIndirectBranch = pc;
          betweenIndirectKinds = [];
        } else if (lastIndirectBranch != null && betweenIndirectKinds.length > 12) {
          flushRepeatedThunks();
          lastIndirectBranch = null;
          betweenIndirectKinds = [];
        }

        prevTrap = currentKind === Words.KIND.TRAP;
        prevEnd = events ? !!(header & DISCOVERY_TERMINAL) : Words.looksLikeEnd(w) || prevTrap;
        prevThirdWord = prevPrevWord;
        prevPrevWord = prevWord;
        prevWord = w;
      }
      if (base + discoveryBridge?.DISCOVERY_SCAN_WORDS < n) await maybeYield();
    }
    pos += n * 4;
    await maybeYield();
  }
  flushRepeatedThunks();
  flushRepeatedDirectTails();
  flushInlineUdfRun();
  flushTrapRun();
  flushAdrpReturnRun();
  for (const [target, count] of tailCallCounts) {
    if (count >= 2 || prologues.has(target) || terminalStarts.has(target)) tailCalls.add(target);
  }
  for (const target of tailAddSpTargets) {
    if (prologues.has(target) || terminalStarts.has(target)) tailCalls.add(target);
  }
  for (const target of tailFrameTargets) {
    if (prologues.has(target)) tailCalls.add(target);
  }
  for (const [target, count] of tailFrameCounts) {
    if (count >= 2) tailCalls.add(target);
  }
  // Require an independent target-boundary signal before treating an
  // epilogue branch as a function-to-function tail call. This distinguishes
  // real tail calls from ordinary intra-function CFG branches.
  for (const target of relativeCodeCandidates) {
    if (terminalStarts.has(target) || indirectTerminalStarts.has(target) || prologues.has(target) || directCalls.has(target) || unwind.has(target)) {
      structured.add(target);
    }
  }
  // A BR immediately before a lone raw offset cannot double as independent
  // evidence. Earlier field-relative and validated vtable entries stay intact.
  for (const [target, layoutBacked] of imageRelativeCodeCandidates) {
    if (!indirectTerminalStarts.has(target)) {
      if (trapTerminalStarts.has(target)) structured.add(target);
      continue;
    }
    if (layoutBacked || exactMetadata.has(target) || unwind.has(target) ||
        directCalls.has(target) || prologues.has(target) || tailCalls.has(target) ||
        indirectThunkStarts.has(target) || repeatedThunkStarts.has(target) ||
        repeatedDirectTailStarts.has(target) || exceptionLandingPads.has(target) ||
        denseAddressLeafStarts.has(target)) structured.add(target);
  }
  }
  return { data, structured, exactMetadata, directBranches, trapPeriodicGroups, trapStrideGroups, adrpReturnGroups, ehFrameRanges, exceptionLandingPads, interiorFrameSetups, denseAddressLeafStarts, unwind, directCalls, prologues, terminalStarts, indirectTerminalStarts, conditionalTargets, tailCalls, indirectThunkStarts, repeatedThunkStarts, repeatedDirectTailStarts, incomplete: metadataIncomplete, truncationReason: metadataTruncationReason };
}

const __FUNCTION_DIRECT_BYTES = 24n * 1024n * 1024n;
const __FUNCTION_CHUNK_BYTES = 8n * 1024n * 1024n;
const __FUNCTION_CHUNK_OVERLAP = 1n * 1024n * 1024n;

function __minBigInt(a, b) { return a < b ? a : b; }

/*
 * #555 bounds the legacy candidate collections to protect iPad-class devices.
 * A single shared pool is intentionally fail-closed for adversarial dense code,
 * but a normal 25–40 MiB __text can contain enough legitimate ret/branch
 * boundaries to consume that pool even though each local neighbourhood is
 * ordinary compiler output.  Process large code regions in overlapping 8 MiB
 * windows so the same bounded algorithm can release its temporary JS objects
 * between windows.  Only the non-overlap core contributes results, preserving
 * one global 400k output cap without raising the per-window memory ceiling.
 */
async function __budgetedLegacyGuessFunctions(args) {
  const region = regions.get(args.regionId);
  if (!region || region.size <= __FUNCTION_DIRECT_BYTES) return guessFunctions(args);
  const slice = slices.find((s) => (s.regions || []).some((r) => r.id === args.regionId));
  if (!slice) return guessFunctions(args);

  const cap = Math.min(Number(args.limit) || 400_000, 400_000);
  const originalRegions = slice.regions;
  const merged = new Set();
  let incomplete = false;
  let truncationReason = null;

  for (let coreStart = 0n; coreStart < region.size && merged.size < cap; coreStart += __FUNCTION_CHUNK_BYTES) {
    if (cancelled(args.requestId, args.epoch)) return { starts: new BigUint64Array(0), cancelled: true };
    const coreEnd = __minBigInt(region.size, coreStart + __FUNCTION_CHUNK_BYTES);
    const scanStart = coreStart > __FUNCTION_CHUNK_OVERLAP ? coreStart - __FUNCTION_CHUNK_OVERLAP : 0n;
    const scanEnd = __minBigInt(region.size, coreEnd + __FUNCTION_CHUNK_OVERLAP);
    const temp = {
      ...region,
      id: region.id + ':fn:' + coreStart.toString(16),
      fileOffset: region.fileOffset + scanStart,
      vmAddr: region.vmAddr + scanStart,
      size: scanEnd - scanStart,
    };
    const tempSlice = { ...slice, regions: [...originalRegions, temp] };
    // REG-WORKER-SCOPE (worker-fixes-hardening.test.mjs): publishing
    // code:fn:0 used to overwrite and delete a real region with that id.
    const part = await guessFunctions(
      { ...args, regionId:temp.id, limit:cap }, { region:temp, slice:tempSlice });
    if (!part || part.cancelled) return part || { starts: new BigUint64Array(0), cancelled: true };

    const lo = region.vmAddr + coreStart;
    const hi = region.vmAddr + coreEnd;
    for (const addr of part.starts || []) {
      if (addr >= lo && addr < hi) merged.add(addr);
      if (merged.size >= cap) break;
    }
    if (part.complete === false || part.capped) {
      incomplete = true;
      truncationReason ||= part.truncationReason || part.completeness?.reason || 'candidate-memory-budget';
    }
    await yieldToQueue();
  }

  const list = Array.from(merged).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const starts = new BigUint64Array(list.length);
  for (let i = 0; i < list.length; i++) starts[i] = list[i];
  const outputCapped = merged.size >= cap;
  const capped = outputCapped || incomplete;
  const reason = outputCapped ? 'function-start-cap-reached' : truncationReason;
  return {
    starts,
    cancelled: false,
    capped,
    truncated: capped,
    complete: !capped,
    cap,
    truncationReason: reason,
    completeness: {
      complete: !capped,
      reason,
      discovered: list.length,
      cap,
      chunked: true,
      addressRange: { regionId: args.regionId, vmAddr: region.vmAddr, size: region.size, complete: !capped },
    },
    __transfer: [starts.buffer],
  };
}

function __strictlyInsideFunctionRange(ranges, addr) {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].start < addr) lo = mid + 1;
    else hi = mid;
  }
  // Only a range whose start is strictly before addr can contain it. Adjacent
  // FDEs are valid, so equality with the next start is never considered inside.
  for (let i = lo - 1; i >= 0 && i >= lo - 3; i--) {
    const r = ranges[i];
    if (addr > r.start && addr < r.end) return true;
  }
  return false;
}

/* Issue #288: a raw pointer into __text is candidate evidence, never proof of a
 * function boundary. Keep metadata-derived starts only when a second,
 * independent signal confirms them. A terminal boundary remains independent
 * evidence even when another branch also targets the same entry; branch-target
 * status must not negate stronger evidence. */
async function __precollectDataPointers(region, slice, requestId, epoch, autoWasm = false) {
  const imageBase = slice?.info?.textVM;
  if (!region || !slice || imageBase == null) return null;
  const lo = region.vmAddr, hi = region.vmAddr + region.size;
  const cap = typeof META_DATA_PTR_CAP === 'number' ? META_DATA_PTR_CAP : 1_000_000;
  const seen = new Set();
  const bridge = globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.();
  const readMeta = typeof readMetadataRange === 'function'
    ? (off, len) => readMetadataRange(off, len, requestId, epoch)
    : readRange;
  for (const r of slice.regions || []) {
    if (r.size <= 0n || r.size > 32n * 1024n * 1024n) continue;
    if (!/^__(const|data|objc_const|cfstring)$/.test(r.section || '')) continue;
    try {
      const buf = await readMeta(r.fileOffset, Number(r.size));
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      for (const p of functionMetadataSlots(bridge, buf, 0n, imageBase, lo, hi, 0, 0, autoWasm)) {
        const t = sanitizeStubPointer(dv.getBigUint64(p, true), imageBase);
        if (t == null || t < lo || t >= hi || (t & 3n)) continue;
        if (!seen.has(t)) {
          if (seen.size >= cap) return null;
          seen.add(t);
        }
      }
    } catch (error) { if (error?.code === 'AUTO_WASM_REQUIRED') throw error; /* unreadable section skipped */ }
    if (cancelled(requestId, epoch)) return null;
  }
  const out = new BigUint64Array(seen.size);
  let i = 0;
  for (const t of seen) out[i++] = t;
  return out;
}

// REG-DISCOVERY-TAIL. Pack evidence before borrowing engine memory. The
// worker owns BigInt addresses, the engine owns selection and propagation.
function __nativePromote(bridge,source,mode,flags,output) {
  if (!source.size) return;
  const keys=[], data=new Uint32Array(2*Math.min(32768,source.size));
  const flush=()=>{
    const result=bridge?.wasmDiscoveryDecisions?.(data,17,keys.length,mode);
    if (!result) throw new Error('AUTO_WASM_REQUIRED: function_promotion');
    for (let i=0;i<keys.length;++i) if (result[i]) output.add(keys[i]);
    keys.length=0;
  };
  for (const item of source) {
    const [addr,count]=Array.isArray(item)?item:[item,0];
    data[2*keys.length]=flags(addr,count);
    data[2*keys.length+1]=+count;
    keys.push(addr);
    if (keys.length===32768) flush();
  }
  if (keys.length) flush();
}

function __nativeGroups(bridge,ev,kept) {
  const groups=ev.adrpReturnGroups;
  if (groups.length) {
    let m=0;
    for (const group of groups) m+=group.length;
    const n=groups.length;
    if (n+m>262144) throw new Error('AUTO_WASM_REQUIRED: function_group_limit');
    const data=new Uint32Array(4*(n+m));
    let j=4*n;
    for (let i=0;i<n;++i) {
      data[2*i]=j/4-n;
      data[2*i+1]=groups[i].length;
      for (const {start,target} of groups[i]) {
        data[j++]=Number(target&0xffffffffn);
        data[j++]=Number((target>>32n)&0xffffffffn);
        data[j++]=Number(target>>64n);
        data[j++]=+ev.unwind.has(start) | (+ev.directCalls.has(start)<<1) | (+ev.exactMetadata.has(start)<<2);
      }
    }
    const result=bridge.wasmDiscoveryDecisions(data,18,n,m);
    if (!result) throw new Error('AUTO_WASM_REQUIRED: address_groups');
    for (let i=0;i<n;++i) if (!result[i]) for (const {start} of groups[i]) kept.delete(start);
  }
  // Groups may overlap. Apply each decision before reading the next seed.
  for (const groups of [ev.trapStrideGroups,ev.trapPeriodicGroups]) {
    for (const group of groups) {
      const flags=new Uint32Array([0,groups===ev.trapPeriodicGroups?group.length:0]);
      for (const a of group) flags[0]|=+kept.has(a);
      const result=bridge.wasmDiscoveryDecisions(flags,17,1,6);
      if (!result) throw new Error('AUTO_WASM_REQUIRED: trap_groups');
      if (result[0]) for (const a of group) kept.add(a);
    }
  }
}

function __selectNativeStarts(bridge, candidates, ev, kept) {
  let filtered = 0;
  for (let base=0; base<candidates.length; base+=32768) {
    const flags = new Uint32Array(Math.min(32768,candidates.length-base));
    for (let i=0; i<flags.length; ++i) {
      const a = candidates[base+i];
      flags[i] = +ev.unwind.has(a) | (+ev.directCalls.has(a)<<1) | (+ev.exactMetadata.has(a)<<2)
        | (+ev.structured.has(a)<<3) | (+ev.tailCalls.has(a)<<4)
        | (+ev.interiorFrameSetups.has(a)<<5) | (+ev.denseAddressLeafStarts.has(a)<<6)
        | (+ev.conditionalTargets.has(a)<<7) | (+(ev.prologues.has(a) && ev.prologues.has(a-4n))<<8)
        | (+(ev.exceptionLandingPads.has(a) || __strictlyInsideFunctionRange(ev.ehFrameRanges,a))<<9)
        | (+ev.data.has(a)<<10) | (+ev.prologues.has(a)<<11) | (+ev.terminalStarts.has(a)<<12);
    }
    const selected=bridge?.wasmDiscoveryDecisions?.(flags,16,flags.length);
    if (!selected) throw new Error('AUTO_WASM_REQUIRED: function_selection');
    for (let i=0; i<flags.length; ++i) {
      if (selected[i]===1) kept.add(candidates[base+i]);
      else if (selected[i]===2) ++filtered;
    }
  }
  return filtered;
}

function __propagateNativeTails(bridge, region, ev, kept) {
  const edges=ev.directBranches;
  if (!edges.length) return;
  const n=kept.size, m=edges.length/2, words=2+2*n+4*m;
  if (words>2097152 || region.size>0xffffffffn || m>200000 || !Number.isInteger(m))
    throw new Error('AUTO_WASM_REQUIRED: tail_budget');
  const data=new Uint32Array(words);
  const exact=a=>+(ev.unwind.has(a) || ev.directCalls.has(a) || ev.exactMetadata.has(a));
  for (let i=0; i<edges.length; i+=2) {
    const src=edges[i], dest=edges[i+1];
    if ((src&3) || (dest&3) || src<0 || dest<0 || src>=region.size || dest>=region.size)
      throw new Error('AUTO_WASM_REQUIRED: tail_edge');
    const a=region.vmAddr+BigInt(dest);
    data[2+i]=src;
    data[3+i]=dest | exact(a) | ((ev.terminalStarts.has(a) && !ev.exceptionLandingPads.has(a)
      && !__strictlyInsideFunctionRange(ev.ehFrameRanges,a)) ? 2:0);
  }
  let j=2+edges.length;
  for (const a of kept) {
    const off=a-region.vmAddr;
    if ((off&3n) || off<0n || off>=region.size) throw new Error('AUTO_WASM_REQUIRED: tail_address');
    data[j++]=Number(off) | exact(a);
  }
  const out=bridge?.wasmDiscoveryDecisions?.(data,15,n,m,Number(region.size));
  if (!out) throw new Error('AUTO_WASM_REQUIRED: tail_propagation');
  kept.clear();
  for (const off of out) kept.add(region.vmAddr+BigInt(off));
}

// REG-MACHO-DISCOVERY-BOUNDARIES (tests/wasm-function-discovery.test.mjs).
// On a complete LC_FUNCTION_STARTS stream, a table integer or a local label
// at 0x10006A5EC must not split 0x10006A590..0x10006CAB4. Reuse the loader's
// sorted starts for that region without claiming that they prove body ends.
// Stub sections are separate: dispatch stubs have recovered starts, while
// their trailing BRK padding (+20 in a 32-byte stub) is not another entry.
function __loaderRegionStarts(slice, region, limit) {
  if (!region?.exec || !slice) return null;
  const cap = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 400_000) : 400_000;
  // S_SYMBOL_STUBS defines its own width. For 21,216 bytes at stride
  // 12, enumerating only branch successors would lose record zero.
  if (region.section === '__stubs' && slice.info?.isArm64 && region.size > 0n) {
    for (const seg of slice.info.segments || []) {
      if (!seg.validMapping || seg.mappingConflict) continue;
      const sec = seg.sections?.find(s => s.validMapping && s.stubs && s.name === region.section
        && s.addr === region.vmAddr && s.size === region.size && slice.offset + s.offset === region.fileOffset);
      const width = sec?.reserved2;
      if (!Number.isSafeInteger(width) || width < 8 || width % 4 || region.size % BigInt(width)) continue;
      const count = region.size / BigInt(width);
      const starts = new BigUint64Array(Math.min(Number(count), cap));
      for (let i = 0; i < starts.length; i++) starts[i] = region.vmAddr + BigInt(i * width);
      return __loaderStartsResult(region, starts, cap, count > cap ? 'function-start-cap-reached' : null);
    }
  }
  const objc = region.section === '__objc_stubs';
  const entries = objc ? slice.objcStubStarts : slice.functionStartsExact ? slice.functionStarts : null;
  if (!entries?.length) return null;
  const lowerBound = (address) => {
    let lo = 0, hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (entries[mid] < address) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const first = lowerBound(region.vmAddr), end = lowerBound(region.vmAddr + region.size);
  if (first === end) return null;
  const starts = new BigUint64Array(entries.slice(first, Math.min(first + cap, end)));
  const truncationReason = end - first > cap ? 'function-start-cap-reached'
    : objc && slice.objcStubStartsTruncated ? 'objc-stubs-truncated' : null;
  return __loaderStartsResult(region, starts, cap, truncationReason);
}

function __loaderStartsResult(region, starts, cap, truncationReason) {
  const complete = !truncationReason;
  return {
    starts, cancelled:false, cap, capped:!complete, truncated:!complete, complete, truncationReason,
    completeness: { complete, reason:truncationReason, discovered:starts.length, cap,
      addressRange:{ regionId:region.id, vmAddr:region.vmAddr, size:region.size, complete } },
    __transfer:[starts.buffer],
  };
}

async function guessFunctionsHardened(args) {
  const region = regions.get(args.regionId);
  const slice = slices.find((s) => (s.regions || []).some((r) => r.id === args.regionId));
  const reqEpoch = args.epoch ?? (typeof currentEpoch !== 'undefined' ? currentEpoch : undefined);
  const declared = __loaderRegionStarts(slice, region, args.limit);
  if (declared) return cancelled(args.requestId, reqEpoch)
    ? { starts:new BigUint64Array(0), cancelled:true } : declared;
  let cacheKey = null;
  let guessKey = null;
  let reqIdKey = null;
  let epochKey = null;
  if (args.requestId != null) {
    guessKey = requestKey(reqEpoch, args.requestId);
    reqIdKey = String(args.requestId);
    epochKey = String(reqEpoch);
    __activeGuessEpochByReq.set(guessKey, reqEpoch);
    let activeEpochs = __activeGuessEpochsByReqId.get(reqIdKey);
    if (!activeEpochs) {
      activeEpochs = new Map();
      __activeGuessEpochsByReqId.set(reqIdKey, activeEpochs);
    }
    const prev = activeEpochs.get(epochKey);
    activeEpochs.set(epochKey, { epoch: prev ? prev.epoch : reqEpoch, count: (prev?.count ?? 0) + 1 });
    if (typeof __metaReadCacheByReq !== 'undefined') {
      cacheKey = guessKey;
      const existing = __metaReadCacheByReq.get(cacheKey);
      if (!existing || existing.file !== file || existing.epoch !== currentEpoch) {
        const metaEntry = {
          file,
          epoch: currentEpoch,
          buffers: new Map(),
          bytes: 0,
          unwind: new Map(),
          dataPointers: null,
        };
        __metaReadCacheByReq.set(cacheKey, metaEntry);
      }
    }
  }
  try {
    if (cacheKey != null && region && region.size > __FUNCTION_DIRECT_BYTES && slice && slice.info?.textVM != null) {
      const ptrs = await __precollectDataPointers(region, slice, args.requestId, reqEpoch, args.autoWasm);
      if (cancelled(args.requestId, reqEpoch)) return { starts: new BigUint64Array(0), cancelled: true };
      const entry = __metaReadCacheByReq.get(cacheKey);
      if (entry && entry.file === file && entry.epoch === currentEpoch && ptrs != null) {
        entry.dataPointers = ptrs;
      }
    }
    const result = await __budgetedLegacyGuessFunctions(args);
    if (!result || result.cancelled || !result.starts || !result.starts.length) return result;
    if (!region) return result;
    const ev = await __functionEvidence(region, slice, args.requestId, result.cap, reqEpoch, args.autoWasm, args.analysisPriority === 'background');
    if (!ev || ev.cancelled || cancelled(args.requestId, reqEpoch)) return { starts: new BigUint64Array(0), cancelled: true };

  const kept = new Set();
  let filteredDataCandidates = 0;
  const decisionBridge = args.autoWasm && (globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.());
  if (args.autoWasm) filteredDataCandidates = __selectNativeStarts(decisionBridge, result.starts, ev, kept);
  else for (const a of result.starts) {
    const exact = ev.unwind.has(a) || ev.directCalls.has(a) || ev.exactMetadata.has(a);
    const strong = exact || ev.structured.has(a) || ev.tailCalls.has(a);
    if (!strong && (ev.interiorFrameSetups.has(a) || ev.denseAddressLeafStarts.has(a))) {
      if (ev.data.has(a)) filteredDataCandidates++;
      continue;
    }
    if (!exact && (ev.exceptionLandingPads.has(a) || __strictlyInsideFunctionRange(ev.ehFrameRanges, a))) {
      if (ev.data.has(a)) filteredDataCandidates++;
      continue;
    }
    // A conditional branch target is ordinarily a Basic Block inside the same
    // function, not a new function entry. Preserve only independent metadata
    // or call evidence when those two roles intentionally coincide.
    if (ev.conditionalTargets.has(a) && !strong) {
      if (ev.data.has(a)) filteredDataCandidates++;
      continue;
    }
    // AArch64 prologues are often multi-instruction sequences (PAC/BTI,
    // stack save, stack allocation). A candidate at the second consecutive
    // prologue instruction is inside the already-started function, not a new
    // entry. Independent metadata/call evidence still wins.
    if (!strong && ev.prologues.has(a) && ev.prologues.has(a - 4n)) {
      if (ev.data.has(a)) filteredDataCandidates++;
      continue;
    }
    if (!ev.data.has(a)) { kept.add(a); continue; }
    const confirmed = strong || ev.prologues.has(a) || ev.terminalStarts.has(a);
    if (confirmed) kept.add(a);
    else filteredDataCandidates++;
  }
  // Runtime-defined Objective-C method lists are exact function-start metadata
  // even when their relative IMPs never appear as raw data pointers.
  if (args.autoWasm) __nativePromote(decisionBridge,ev.structured,5,a=>
    +(a>=region.vmAddr && a<region.vmAddr+region.size) | (+ev.exactMetadata.has(a)<<1) |
    (+ev.exceptionLandingPads.has(a)<<2) | (+__strictlyInsideFunctionRange(ev.ehFrameRanges,a)<<3),kept);
  else for (const a of ev.structured) {
    if (a < region.vmAddr || a >= region.vmAddr + region.size) continue;
    if (!ev.exactMetadata.has(a) && (ev.exceptionLandingPads.has(a) || __strictlyInsideFunctionRange(ev.ehFrameRanges, a))) continue;
    kept.add(a);
  }
  // Two or more independent epilogues restoring FP/LR and branching to the
  // same address are strong evidence of a shared tail-called function entry.
  for (const bm of [ev.tailCalls, ev.indirectThunkStarts, ev.repeatedThunkStarts, ev.repeatedDirectTailStarts]) {
    bm.forEach((a) => kept.add(a));
  }
  if (args.autoWasm) __propagateNativeTails(decisionBridge, region, ev, kept);
  else __propagateLegacyTails(region, ev, kept);

  // A run of tiny `adrp; add; ret` address getters is ambiguous without
  // entry metadata: the same three instructions also occur at case labels
  // inside larger functions. Duplicated target-vectors are strong evidence of
  // copied/inlined code islands, while a long unreferenced run has no external
  // entry evidence at all. Suppress only those two conservative cases. Exact
  // unwind/call/runtime metadata always wins.
  let starts;
  if (args.autoWasm) {
    __nativeGroups(decisionBridge,ev,kept);
    if (!kept.size) starts=new BigUint64Array();
    else {
      const data=new Uint32Array(4*kept.size);
      new BigUint64Array(data.buffer).set(Array.from(kept));
      const sorted=decisionBridge.wasmDiscoveryDecisions(data,20,kept.size);
      if (!sorted) throw new Error('AUTO_WASM_REQUIRED: sort_starts');
      starts=new BigUint64Array(sorted.buffer,sorted.byteOffset,kept.size).slice();
    }
  } else {
  const adrpRunByTargets = new Map();
  for (const group of ev.adrpReturnGroups || []) {
    const sig = group.map((x) => x.target.toString(16)).join(',');
    let list = adrpRunByTargets.get(sig);
    if (!list) adrpRunByTargets.set(sig, list = []);
    list.push(group);
  }
  for (const groups of adrpRunByTargets.values()) {
    const duplicated = groups.length > 1;
    for (const group of groups) {
      const exactSeed = group.some(({ start }) =>
        ev.unwind.has(start) || ev.directCalls.has(start) || ev.exactMetadata.has(start));
      if (exactSeed || (!duplicated && group.length < 10)) continue;
      for (const { start } of group) kept.delete(start);
    }
  }

  // Recover self-described fixed-width trap-stub tables.  The width is
  // learned from the run itself; a previously accepted entry fixes the phase
  // so a periodic value in the middle of a record cannot create false starts.
  for (const group of ev.trapStrideGroups || []) {
    if (!group.some((a) => kept.has(a))) continue;
    for (const a of group) kept.add(a);
  }

  // Recover periodic trap-stub tables only when one member of the same
  // inferred period is already a proven/accepted function start. The period
  // and marker value are learned from the run itself; no binary-specific UDF
  // immediate is baked into the recognizer.
  for (const group of ev.trapPeriodicGroups) {
    // A long, exactly periodic marker sequence inside a trap-only island is
    // itself strong layout evidence. Shorter sequences still need one already
    // proven member so random embedded data cannot manufacture boundaries.
    if (group.length < 6 && !group.some((a) => kept.has(a))) continue;
    for (const a of group) kept.add(a);
  }

  const ordered = Array.from(kept).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  starts = new BigUint64Array(ordered.length);
  for (let i = 0; i < ordered.length; i++) starts[i] = ordered[i];
  }
  const evidenceIncomplete = ev.incomplete === true;
  const capped = !!result.capped || evidenceIncomplete;
  const truncationReason = result.truncationReason || (evidenceIncomplete ? (ev.truncationReason || 'function-evidence-truncated') : null);
  const completeness = { ...(result.completeness || {}), complete: !capped, reason: truncationReason };
  if (completeness.addressRange) completeness.addressRange = { ...completeness.addressRange, complete: !capped };
  return {
    ...result,
    starts,
    filteredDataCandidates,
    dataPointerRequiresConfirmation: true,
    capped, truncated: capped, complete: !capped, truncationReason, completeness,
    __transfer: [starts.buffer],
  };
  } finally {
    if (args.requestId != null) {
      const activeEpochs = __activeGuessEpochsByReqId.get(reqIdKey);
      let remainingForEpoch = 0;
      if (activeEpochs) {
        const entry = activeEpochs.get(epochKey);
        remainingForEpoch = (entry?.count ?? 1) - 1;
        if (remainingForEpoch <= 0) activeEpochs.delete(epochKey);
        else activeEpochs.set(epochKey, { epoch: entry.epoch, count: remainingForEpoch });
        if (activeEpochs.size === 0) __activeGuessEpochsByReqId.delete(reqIdKey);
      }
      if (remainingForEpoch <= 0) {
        if (cacheKey != null && typeof __metaReadCacheByReq !== 'undefined') __metaReadCacheByReq.delete(cacheKey);
        if (guessKey != null) __activeGuessEpochByReq.delete(guessKey);
      }
    }
  }
}

function __propagateLegacyTails(region, ev, kept) {
  // Propagate function identity through short, independently proven tail
  // wrappers.  If an exact function is <=32 bytes and its final instruction
  // is an unconditional B immediately before the next known boundary, its
  // branch target is a function entry.  This is ABI/control-flow evidence,
  // not a target-address or binary-specific signature.
  let tailChanged = true, tailPasses = 0;
  while (tailChanged && tailPasses++ < 8) {
    tailChanged = false;
    const passStarts = Array.from(kept).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let si = 0;
    for (let e = 0; e + 1 < ev.directBranches.length; e += 2) {
      const src = region.vmAddr + BigInt(ev.directBranches[e]);
      const target = region.vmAddr + BigInt(ev.directBranches[e + 1]);
      const next = src + 4n;
      if (kept.has(target) || !kept.has(next)) continue;
      while (si + 1 < passStarts.length && passStarts[si + 1] < next) si++;
      if (si + 1 >= passStarts.length || passStarts[si + 1] !== next) continue;
      const start = passStarts[si];
      if (src < start || src - start + 4n > 32n) continue;
      if (!(ev.unwind.has(start) || ev.directCalls.has(start) || ev.exactMetadata.has(start))) continue;
      kept.add(target); tailChanged = true;
    }
  }

  // Recover terminal-separated entries reached by an unconditional branch
  // from outside the currently inferred function interval.  This is the
  // layout form produced by tail-called helpers that intentionally omit a
  // conventional prologue.  Requiring both a terminal predecessor and an
  // incoming edge from outside the interval avoids promoting ordinary local
  // basic-block labels.
  let externalTailChanged = true, externalTailPasses = 0;
  while (externalTailChanged && externalTailPasses++ < 4) {
    externalTailChanged = false;
    const passStarts = Array.from(kept).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const bounds = (target) => {
      let lo = 0, hi = passStarts.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (passStarts[mid] < target) lo = mid + 1;
        else hi = mid;
      }
      return {
        prev: lo > 0 ? passStarts[lo - 1] : region.vmAddr,
        next: lo < passStarts.length ? passStarts[lo] : region.vmAddr + region.size,
      };
    };
    for (let e = 0; e + 1 < ev.directBranches.length; e += 2) {
      const src = region.vmAddr + BigInt(ev.directBranches[e]);
      const target = region.vmAddr + BigInt(ev.directBranches[e + 1]);
      if (kept.has(target) || !ev.terminalStarts.has(target)) continue;
      if (ev.exceptionLandingPads.has(target) || __strictlyInsideFunctionRange(ev.ehFrameRanges, target)) continue;
      const { prev, next } = bounds(target);
      if (src >= prev && src < next) continue;
      kept.add(target);
      externalTailChanged = true;
    }
  }
}
