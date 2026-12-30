/**
 * Architecture-independent C++ Vtable / RTTI scanner (WASM-accelerated with
 * identical chunked JS fallback and strict-overlap interval merge).
 */
import { resolveRelative32Va, toU8, U64_MAX } from './common/scanner-input.js';
import { loaderVtables, mergeLoaderVtables } from './cxx/loader-vtables.js';
import { loaderVtablesWasm, mergeLoaderVtablesWasm } from './cxx/loader-vtables-wasm.js';
import { autoMerge, VTABLE } from './auto-scan-merge.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { isRetiredEngine, withScannerScratch } from '../core/wasm-scratch.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';

const SCRATCH_CHUNK_MAX = 960 * 1024;
const OVERLAP = 2048; // multiple of 8
const RECORD_BYTES = 32;
const CHUNK_MAX_OUT = 16384; // 512KB/chunk (16384 * 32B)
const MAX_BISECT_DEPTH = 12;
const SAFE_MAX_OUT = 262144;
const DEFAULT_MAX_OUT = 65536;
const PAC_MASK_48 = 0x0000ffffffffffffn;
const TARGET_MASK_36 = 0xfffffffffn;

function encodingFromFlags(flags) {
  if ((flags & 8) !== 0) return 'relative32';
  if ((flags & 4) !== 0) return 'chained_offset';
  return 'absolute';
}

function hasRequiredVtableExports(ex) {
  return Boolean(
    ex
    && !isRetiredEngine(ex)
    && ex.memory
    && typeof ex.hex_scan_vtables === 'function'
    && typeof ex.hex_engine_scratch_alloc === 'function'
    && typeof ex.hex_engine_scratch_reset === 'function',
  );
}

function resolveWasmExports(opts) {
  const engineOpt = opts && opts.engine != null ? opts.engine : (opts && opts._engine != null ? opts._engine : null);
  const modeOpts = engineOpt != null ? { _engine: engineOpt } : null;
  if (getEngineMode(modeOpts) === 'js') {
    recordFallback('vtable_scanner:wasm_disabled');
    return null;
  }
  if (opts && opts.wasmExports) {
    if (hasRequiredVtableExports(opts.wasmExports)) {
      return opts.wasmExports;
    }
    recordFallback('vtable_scanner:injected_exports_missing');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('vtable_scanner:no_bulk_memory');
    return null;
  }
  try {
    const ex = getHexEngineExports(modeOpts);
    if (!hasRequiredVtableExports(ex)) {
      recordFallback('vtable_scanner:exports_missing');
      return null;
    }
    return ex;
  } catch {
    recordFallback('vtable_scanner:init_error');
    return null;
  }
}

function decodeChainedOffset64Js(raw, imageBase) {
  if ((raw >> 63n) !== 0n) return null;
  if (((raw >> 44n) & 0x7fn) !== 0n) return null;
  if (((raw >> 36n) & 0xffn) !== 0n) return null;
  const target = raw & TARGET_MASK_36;
  if (target === 0n) return null;
  if (target > U64_MAX - imageBase) return null;
  return imageBase + target;
}

function scanChunkJs(
  chunk,
  chunkStart,
  textLo,
  textHi,
  imageBase,
  chunkDataVa,
  ptrSize,
  inFlags,
  minLen,
  chunkMaxOut,
) {
  const len = chunk.length;
  if (len < minLen || chunkMaxOut <= 0) return [];
  const dv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const effectiveStripPac = ((inFlags & 1) !== 0) && ptrSize === 8;
  const enableChainedOffset = ((inFlags & 2) !== 0) && ptrSize === 8 && imageBase > 0n;
  const enableRelative32 = ((inFlags & 4) !== 0) && chunkDataVa > 0n;
  const ptrMask = BigInt(ptrSize - 1);
  const out = [];

  const readRaw = (off) => (ptrSize === 8 ? dv.getBigUint64(off, true) : BigInt(dv.getUint32(off, true)));
  const normVa = (raw) => (effectiveStripPac ? (raw & PAC_MASK_48) : raw);
  const isCode = (va) => va >= textLo && va < textHi && (va & 3n) === 0n;

  // Pass 1: absolute pointers
  if (len >= ptrSize * 2 && out.length < chunkMaxOut) {
    const lastStart = len - ptrSize * 2;
    const lastSlot = len - ptrSize;
    let off = 0;

    while (off <= lastStart && out.length < chunkMaxOut) {
      const raw0 = readRaw(off);
      const va0 = normVa(raw0);
      if (!isCode(va0)) {
        off += ptrSize;
        continue;
      }

      let offsetToTop = 0;
      let rttiVa = 0n;
      let hasRtti = false;
      if (off >= 2 * ptrSize) {
        const offTop = ptrSize === 8
          ? dv.getBigInt64(off - 16, true)
          : BigInt(dv.getInt32(off - 8, true));
        const rttiRaw = readRaw(off - ptrSize);
        const candRtti = normVa(rttiRaw);
        const topOk = offTop >= -0x100000n && offTop <= 0n;
        const rttiOk = candRtti !== 0n
          && (candRtti & ptrMask) === 0n
          && !(candRtti >= textLo && candRtti < textHi);
        if (topOk && rttiOk) {
          hasRtti = true;
          offsetToTop = Number(offTop);
          rttiVa = candRtti;
        }
      }

      let entryCount = 1;
      let pacStripped = effectiveStripPac && (raw0 >> 48n) !== 0n;
      let runEnd = off + ptrSize;

      while (runEnd <= lastSlot) {
        const rawI = readRaw(runEnd);
        const vaI = normVa(rawI);
        if (isCode(vaI)) {
          if (effectiveStripPac && (rawI >> 48n) !== 0n) pacStripped = true;
          entryCount += 1;
          runEnd += ptrSize;
          continue;
        }
        if (hasRtti && rawI === 0n && runEnd + ptrSize <= lastSlot) {
          const rawNext = readRaw(runEnd + ptrSize);
          const vaNext = normVa(rawNext);
          if (isCode(vaNext)) {
            entryCount += 1;
            runEnd += ptrSize;
            continue;
          }
        }
        break;
      }

      if (entryCount >= 3 || (entryCount === 2 && hasRtti)) {
        const flags = (hasRtti ? 1 : 0) | (pacStripped ? 2 : 0);
        out.push({
          vtableOff: chunkStart + off,
          entryCount,
          offsetToTop,
          hasRtti,
          pacStripped,
          rttiVa,
          firstFnVa: va0,
          flags,
          encoding: 'absolute',
        });
      }

      off = runEnd;
    }
  }

  // #9993/B8: like native vtable_rtti_scanner.cpp, read RTTI before
  // the run. [offset, RTTI, fn, fn] is a table; [fn, fn] alone isn't.
  // One internal null needs RTTI and a following function (tests/wasm-vtable-scanner.test.mjs).
  // Pass 2: DYLD_CHAINED_PTR_64_OFFSET
  if (enableChainedOffset && len >= 16 && out.length < chunkMaxOut) {
    const lastStart = len - 16;
    const lastSlot = len - 8;
    let off = 0;

    const isChainedValid = (raw) => {
      const va = decodeChainedOffset64Js(raw, imageBase);
      return va !== null && isCode(va) && !isCode(normVa(raw)) ? va : null;
    };

    while (off <= lastStart && out.length < chunkMaxOut) {
      const raw0 = dv.getBigUint64(off, true);
      const va0 = isChainedValid(raw0);
      if (va0 === null) {
        off += 8;
        continue;
      }

      let offsetToTop = 0;
      let rttiVa = 0n;
      let hasRtti = false;
      if (off >= 16) {
        const offTop = dv.getBigInt64(off - 16, true);
        const rttiRaw = dv.getBigUint64(off - 8, true);
        const candRtti = decodeChainedOffset64Js(rttiRaw, imageBase);
        const topOk = offTop >= -0x100000n && offTop <= 0n;
        const rttiOk = candRtti !== null
          && (candRtti & 7n) === 0n
          && !(candRtti >= textLo && candRtti < textHi);
        if (topOk && rttiOk) {
          hasRtti = true;
          offsetToTop = Number(offTop);
          rttiVa = candRtti;
        }
      }

      let entryCount = 1;
      let runEnd = off + 8;

      while (runEnd <= lastSlot) {
        const rawI = dv.getBigUint64(runEnd, true);
        if (isChainedValid(rawI) !== null) {
          entryCount += 1;
          runEnd += 8;
          continue;
        }
        // #9993/B8: native counts [fn, bind, fn] as three slots, but
        // not a trailing bind or a gap longer than eight. See the bind-run regression.
        if ((rawI >> 63n) !== 0n) {
          let probe = runEnd + 8;
          let skipped = 1;
          let bridged = false;
          while (probe <= lastSlot && skipped <= 8) {
            const rp = dv.getBigUint64(probe, true);
            if (isChainedValid(rp) !== null) { bridged = true; break; }
            if ((rp >> 63n) === 0n) break;
            probe += 8;
            skipped += 1;
          }
          if (bridged) {
            entryCount += skipped;
            runEnd = probe;
            continue;
          }
        } else if (hasRtti && rawI === 0n && runEnd + 8 <= lastSlot) {
          if (isChainedValid(dv.getBigUint64(runEnd + 8, true)) !== null) {
            entryCount += 1;
            runEnd += 8;
            continue;
          }
        }
        break;
      }

      if (entryCount >= 3 || (entryCount === 2 && hasRtti)) {
        const flags = (hasRtti ? 1 : 0) | 4;
        out.push({
          vtableOff: chunkStart + off,
          entryCount,
          offsetToTop,
          hasRtti,
          pacStripped: false,
          rttiVa,
          firstFnVa: va0,
          flags,
          encoding: 'chained_offset',
        });
      }

      off = runEnd;
    }
  }

  // Pass 3: 32-bit relative vtables. #9993/B8: apply the same RTTI
  // checks to [fn, 0, fn] as in Pass 2 (see the relative32 regression).

  if (enableRelative32 && len >= 8 && out.length < chunkMaxOut) {
    const lastStart = len - 8;
    const lastSlot = len - 4;
    let off = 0;

    while (off <= lastStart && out.length < chunkMaxOut) {
      const disp0 = dv.getInt32(off, true);
      const va0 = resolveRelative32Va(chunkDataVa, off, disp0);
      if (va0 === null || !isCode(va0)) {
        off += 4;
        continue;
      }

      let offsetToTop = 0;
      let rttiVa = 0n;
      let hasRtti = false;
      if (off >= 8) {
        const offTop = dv.getInt32(off - 8, true);
        const rttiDisp = dv.getInt32(off - 4, true);
        const candRtti = resolveRelative32Va(chunkDataVa, off - 4, rttiDisp);
        const topOk = offTop >= -0x100000 && offTop <= 0;
        const rttiOk = candRtti !== null
          && candRtti !== 0n
          && (candRtti & 3n) === 0n
          && !(candRtti >= textLo && candRtti < textHi);
        if (topOk && rttiOk) {
          hasRtti = true;
          offsetToTop = offTop;
          rttiVa = candRtti;
        }
      }

      let entryCount = 1;
      let runEnd = off + 4;

      while (runEnd <= lastSlot) {
        const dispI = dv.getInt32(runEnd, true);
        const vaI = resolveRelative32Va(chunkDataVa, runEnd, dispI);
        if (vaI !== null && isCode(vaI)) {
          entryCount += 1;
          runEnd += 4;
          continue;
        }
        if (hasRtti && dispI === 0 && runEnd + 4 <= lastSlot) {
          const dispNext = dv.getInt32(runEnd + 4, true);
          const vaNext = resolveRelative32Va(chunkDataVa, runEnd + 4, dispNext);
          if (vaNext !== null && isCode(vaNext)) {
            entryCount += 1;
            runEnd += 4;
            continue;
          }
        }
        break;
      }

      if (entryCount >= 3 || (entryCount === 2 && hasRtti)) {
        const flags = (hasRtti ? 1 : 0) | 8;
        out.push({
          vtableOff: chunkStart + off,
          entryCount,
          offsetToTop,
          hasRtti,
          pacStripped: false,
          rttiVa,
          firstFnVa: va0,
          flags,
          encoding: 'relative32',
        });
      }

      off = runEnd;
    }
  }

  return out;
}

function decodeWasmRecords(memoryBuffer, outPtr, count, chunkStart) {
  if (count === 0) return [];
  const out = new Array(count);
  const u32 = new Uint32Array(memoryBuffer, outPtr, count * 8);
  const i32 = new Int32Array(memoryBuffer, outPtr, count * 8);
  for (let i = 0; i < count; i += 1) {
    const b = i * 8;
    const vtableOff = chunkStart + u32[b];
    const entryCount = u32[b + 1];
    const offsetToTop = i32[b + 2];
    const flags = u32[b + 3];
    const rttiLo = u32[b + 4];
    const rttiHi = u32[b + 5];
    const firstFnLo = u32[b + 6];
    const firstFnHi = u32[b + 7];
    out[i] = {
      vtableOff,
      entryCount,
      offsetToTop,
      hasRtti: (flags & 1) !== 0,
      pacStripped: (flags & 2) !== 0,
      rttiVa: (rttiLo === 0 && rttiHi === 0) ? 0n : ((BigInt(rttiHi) << 32n) | BigInt(rttiLo)),
      firstFnVa: (BigInt(firstFnHi) << 32n) | BigInt(firstFnLo),
      flags,
      encoding: encodingFromFlags(flags),
    };
  }
  return out;
}

function scanChunkWasm(
  ex,
  chunk,
  chunkStart,
  textLoLo,
  textLoHi,
  textHiLo,
  textHiHi,
  imageBaseLo,
  imageBaseHi,
  chunkDataVa,
  ptrSize,
  inFlags,
  useExt,
  minLen,
  chunkMaxOut,
) {
  const len = chunk.length;
  if (len < minLen || chunkMaxOut <= 0) return [];
  return withScannerScratch(ex, 'vtable_scanner', () => {
    const inPtr = ex.hex_engine_scratch_alloc(len) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(chunkMaxOut * RECORD_BYTES) >>> 0;
    if (!inPtr || !outPtr) {
      throw new Error('vtable_scanner:scratch_alloc_failed');
    }
    new Uint8Array(ex.memory.buffer, inPtr, len).set(chunk);

    let count;
    if (useExt) {
      const dataVaLo = Number(chunkDataVa & 0xffffffffn) >>> 0;
      const dataVaHi = Number((chunkDataVa >> 32n) & 0xffffffffn) >>> 0;
      count = ex.hex_scan_vtables_ext(
        inPtr,
        len,
        textLoLo,
        textLoHi,
        textHiLo,
        textHiHi,
        imageBaseLo,
        imageBaseHi,
        dataVaLo,
        dataVaHi,
        ptrSize,
        inFlags,
        outPtr,
        chunkMaxOut,
      ) >>> 0;
    } else {
      count = ex.hex_scan_vtables(
        inPtr,
        len,
        textLoLo,
        textLoHi,
        textHiLo,
        textHiHi,
        ptrSize,
        inFlags,
        outPtr,
        chunkMaxOut,
      ) >>> 0;
    }

    return decodeWasmRecords(ex.memory.buffer, outPtr, count, chunkStart);
  });
}

/**
 * Merge chunk-local vtable records across overlapping chunks.
 * Grouped by encoding (`absolute` / `chained_offset` / `relative32`).
 * Strictly overlapping intervals (`next.vtableOff < prevEnd`) are merged into
 * `[minStart, maxEnd)` preserving `minStart`-side metadata, OR-ing `pacStripped`,
 * and preserving encoding bits (`bit2`/`bit3`) in `flags`.
 * Adjacent intervals (`next.vtableOff === prevEnd`) are never merged.
 */
export function mergeVtableRuns(records, ptrSize, ownsRecords = false) {
  if (!Array.isArray(records) || records.length === 0) return [];

  const groups = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    const enc = r.encoding ?? ((r.flags & 8) ? 'relative32' : ((r.flags & 4) ? 'chained_offset' : 'absolute'));
    let list = groups.get(enc);
    if (!list) {
      list = [];
      groups.set(enc, list);
    }
    list.push(r);
  }

  const merged = [];
  for (const [enc, list] of groups.entries()) {
    const slotSize = enc === 'relative32' ? 4 : ptrSize;
    // Check if already sorted by vtableOff to avoid unnecessary O(N log N) sort
    let isSorted = true;
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].vtableOff < list[i - 1].vtableOff) {
        isSorted = false;
        break;
      }
    }
    if (!isSorted) {
      list.sort((a, b) => a.vtableOff - b.vtableOff);
    }

    let prev = ownsRecords ? list[0] : { ...list[0] };
    let prevEnd = prev.vtableOff + prev.entryCount * slotSize;
    merged.push(prev);

    for (let i = 1; i < list.length; i += 1) {
      const rec = list[i];
      const recEnd = rec.vtableOff + rec.entryCount * slotSize;
      if (rec.vtableOff < prevEnd) {
        const minStart = prev.vtableOff;
        const maxEnd = recEnd > prevEnd ? recEnd : prevEnd;
        prev.entryCount = Math.floor((maxEnd - minStart) / slotSize);
        prev.pacStripped = Boolean(prev.pacStripped || rec.pacStripped);
        const encBits = (prev.flags ?? 0) & 12;
        prev.flags = (prev.hasRtti ? 1 : 0) | (prev.pacStripped ? 2 : 0) | encBits;
        prevEnd = maxEnd;
      } else {
        prev = ownsRecords ? rec : { ...rec };
        prevEnd = recEnd;
        merged.push(prev);
      }
    }
  }

  if (groups.size > 1) {
    merged.sort((a, b) => (a.vtableOff - b.vtableOff) || ((a.flags ?? 0) - (b.flags ?? 0)));
  }
  return merged;
}

function computeChunkParams(requestedChunkSize, ptrSize, minLen) {
  const minChunk = minLen;
  let chunkSize = SCRATCH_CHUNK_MAX;
  if (requestedChunkSize != null && Number.isFinite(Number(requestedChunkSize))) {
    const req = Math.floor(Number(requestedChunkSize));
    if (req >= minChunk) {
      chunkSize = Math.min(SCRATCH_CHUNK_MAX, req);
    }
  }
  // Align chunkSize down to a multiple of 8 (or ptrSize when smaller) so chunk starts stay aligned.
  const align = chunkSize >= 8 ? 8 : ptrSize;
  const stepAlign = Math.min(ptrSize, minLen % 8 === 0 ? 8 : 4);
  chunkSize = Math.max(minChunk, Math.floor(chunkSize / align) * align);

  let overlap = OVERLAP;
  if (overlap >= chunkSize) {
    const minOverlap = Math.max(stepAlign, minLen - stepAlign);
    const maxOverlap = Math.max(0, chunkSize - stepAlign);
    overlap = Math.floor(Math.floor(chunkSize / 2) / align) * align;
    if (overlap < minOverlap) {
      overlap = Math.min(maxOverlap, Math.ceil(minOverlap / stepAlign) * stepAlign);
    }
    overlap = Math.floor(overlap / stepAlign) * stepAlign;
    if (overlap >= chunkSize) overlap = maxOverlap;
  }
  return { chunkSize, overlap };
}

function runChunkedScan(u8, chunkSize, effOverlap, ptrSize, minLen, maxOut, scanChunkFn, autoWasm=false) {
  const rawRecords = [];
  const chunkMaxOut = Math.min(CHUNK_MAX_OUT, maxOut + 1);
  const alignMask = ~7;
  const minBisectLen = Math.max((effOverlap * 4) & alignMask, 256);
  let truncated = false;

  function scanRange(start, end, depth) {
    const chunkLen = end - start;
    if (chunkLen < minLen) return;

    const chunkHits = scanChunkFn(u8.subarray(start, end), start, chunkMaxOut);
    if (chunkMaxOut === CHUNK_MAX_OUT && chunkHits.length >= CHUNK_MAX_OUT) {
      const mid = (start + Math.floor(chunkLen / 2)) & alignMask;
      const leftEnd = Math.min(end, (mid + effOverlap) & alignMask);
      const rightStart = Math.max(start, (mid - effOverlap) & alignMask);
      if (depth < MAX_BISECT_DEPTH && chunkLen > minBisectLen && leftEnd < end && rightStart > start) {
        scanRange(start, leftEnd, depth + 1);
        scanRange(rightStart, end, depth + 1);
        return;
      }
    }

    if (chunkHits.length >= chunkMaxOut) {
      truncated = true;
    }
    for (let i = 0; i < chunkHits.length; i += 1) {
      rawRecords.push(chunkHits[i]);
    }
  }

  let chunkStart = 0;
  while (chunkStart < u8.length) {
    const chunkEnd = Math.min(u8.length, chunkStart + chunkSize);
    const chunkLen = chunkEnd - chunkStart;
    if (chunkLen < minLen) break;

    scanRange(chunkStart, chunkEnd, 0);
    if (chunkEnd >= u8.length) break;
    chunkStart = chunkEnd - effOverlap;
  }

  const merged = autoWasm ? autoMerge(rawRecords, VTABLE, ptrSize) : mergeVtableRuns(rawRecords, ptrSize, true);
  if (merged.length > maxOut) {
    merged.length = maxOut;
    truncated = true;
  }
  return { vtables: merged, truncated };
}

/** Runs of code pointers in the bytes, joined with the tables the loader proves. */
export function scanVtables(bytes, opts = {}) {
  const result = scanVtableRuns(bytes, opts);
  const { relocatedSlots, cxxRuntimeSlots } = opts || {};
  if (!relocatedSlots && !cxxRuntimeSlots || opts.dataVa == null || opts.textLo == null || opts.textHi == null) return result;
  const width = Number(opts.ptrSize ?? 8);
  const maxOut = Math.max(0, Math.min(SAFE_MAX_OUT, Math.floor(Number(opts.maxOut ?? DEFAULT_MAX_OUT)) || 0));
  const u8 = toU8(bytes);
  if (!u8 || width !== 4 && width !== 8) return result;
  const va = BigInt(opts.dataVa), known = {
    relocatedSlots, cxxRuntimeSlots, width, maxOut,
    imageBase:BigInt(opts.imageBase ?? 0n), textLo:BigInt(opts.textLo), textHi:BigInt(opts.textHi),
  };
  let vtables = null, truncated = false, engine = result.engine;
  if (opts.autoWasm || engine === 'wasm') {
    const found = loaderVtablesWasm(u8, va, known, opts.autoWasm === true);
    if (found) {
      truncated = found.truncated;
      vtables = mergeLoaderVtablesWasm(result.vtables, found.tables, width, opts.autoWasm === true);
    }
  }
  if (!vtables) {
    // Manual tools only: automatic analysis has thrown AUTO_WASM_REQUIRED.
    const tables = loaderVtables(u8, va, known);
    truncated = tables.length >= maxOut;
    vtables = mergeLoaderVtables(result.vtables, tables, width);
    engine = 'js';
  }
  truncated ||= result.truncated || vtables.length > maxOut;
  if (vtables.length > maxOut) vtables.length = maxOut;
  return { ...result, vtables, truncated, engine };
}

function scanVtableRuns(bytes, opts = {}) {
  const {
    textLo: rawTextLo = 0n,
    textHi: rawTextHi = 0n,
    imageBase: rawImageBase = 0n,
    dataVa: rawDataVa = 0n,
    chainedOffset: rawChainedOffset,
    relative32: rawRelative32,
    ptrSize: rawPtrSize = 8,
    stripPac = true,
    maxOut: rawMaxOut = DEFAULT_MAX_OUT,
    chunkSize: rawChunkSize,
  } = opts || {};

  const u8 = toU8(bytes);
  const ptrSize = Number(rawPtrSize);
  const maxOutNum = Number(rawMaxOut);
  const maxOut = Number.isFinite(maxOutNum)
    ? Math.max(0, Math.min(SAFE_MAX_OUT, Math.floor(maxOutNum)))
    : DEFAULT_MAX_OUT;

  let textLo;
  let textHi;
  let imageBase;
  let dataVa;
  try {
    textLo = BigInt(rawTextLo ?? 0n);
    textHi = BigInt(rawTextHi ?? 0n);
    imageBase = BigInt(rawImageBase ?? 0n);
    dataVa = BigInt(rawDataVa ?? 0n);
  } catch {
    return { vtables: [], engine: 'js', truncated: false };
  }

  const hasValidImageBase = imageBase > 0n && imageBase <= U64_MAX;
  const hasValidDataVa = dataVa > 0n && dataVa <= U64_MAX;
  const enableChainedOffset = Boolean((rawChainedOffset ?? hasValidImageBase) && ptrSize === 8 && hasValidImageBase);
  const enableRelative32 = Boolean((rawRelative32 ?? hasValidDataVa) && hasValidDataVa);
  const useExt = enableChainedOffset || enableRelative32;

  let ex = resolveWasmExports(opts);
  if (ex && useExt && typeof ex.hex_scan_vtables_ext !== 'function') {
    recordFallback('vtable_scanner:ext_export_missing');
    ex = null;
  }

  const minLen = enableRelative32 ? 8 : (ptrSize * 2);
  const invalid = !u8
    || (ptrSize !== 4 && ptrSize !== 8)
    || u8.length < minLen
    || textLo < 0n || textLo > U64_MAX
    || textHi < 0n || textHi > U64_MAX
    || textHi <= textLo
    || imageBase < 0n || imageBase > U64_MAX
    || dataVa < 0n || dataVa > U64_MAX
    || maxOut <= 0;
  if (invalid) {
    return { vtables: [], engine: ex ? 'wasm' : 'js', truncated: false };
  }

  // #9993/B8: a relative headerless run still needs three slots.
  // Keep 8-byte chunk hints from splitting a 12-byte run (see tiny-chunk regression).
  const { chunkSize, overlap } = computeChunkParams(rawChunkSize, ptrSize, enableRelative32 ? 12 : minLen);
  const inFlags = ((stripPac && ptrSize === 8) ? 1 : 0)
    | (enableChainedOffset ? 2 : 0)
    | (enableRelative32 ? 4 : 0);

  const computeChunkDataVa = (chunkStart) => {
    if (!enableRelative32) return 0n;
    const va = dataVa + BigInt(chunkStart);
    return va <= U64_MAX ? va : 0n;
  };

  if (ex) {
    const textLoLo = Number(textLo & 0xffffffffn) >>> 0;
    const textLoHi = Number((textLo >> 32n) & 0xffffffffn) >>> 0;
    const textHiLo = Number(textHi & 0xffffffffn) >>> 0;
    const textHiHi = Number((textHi >> 32n) & 0xffffffffn) >>> 0;
    const imageBaseLo = Number(imageBase & 0xffffffffn) >>> 0;
    const imageBaseHi = Number((imageBase >> 32n) & 0xffffffffn) >>> 0;

    try {
      const { vtables, truncated } = runChunkedScan(
        u8,
        chunkSize,
        overlap,
        ptrSize,
        minLen,
        maxOut,
        (chunk, chunkStart, chunkMaxOut) => scanChunkWasm(
          ex,
          chunk,
          chunkStart,
          textLoLo,
          textLoHi,
          textHiLo,
          textHiHi,
          imageBaseLo,
          imageBaseHi,
          computeChunkDataVa(chunkStart),
          ptrSize,
          inFlags,
          useExt,
          minLen,
          chunkMaxOut,
        ),
        opts.autoWasm,
      );
      recordWasmCall('vtable_scanner');
      return { vtables, engine: 'wasm', truncated };
    } catch {
      recordFallback('vtable_scanner:scan_failed');
    }
  }
  if (opts.autoWasm) autoWasmRequired('vtable_scanner', 'scan');

  const { vtables, truncated } = runChunkedScan(
    u8,
    chunkSize,
    overlap,
    ptrSize,
    minLen,
    maxOut,
    (chunk, chunkStart, chunkMaxOut) => scanChunkJs(
      chunk,
      chunkStart,
      textLo,
      textHi,
      imageBase,
      computeChunkDataVa(chunkStart),
      ptrSize,
      inFlags,
      minLen,
      chunkMaxOut,
    ),
  );
  return { vtables, engine: 'js', truncated };
}
