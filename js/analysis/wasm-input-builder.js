/*
 * Build WASM structural analysis inputs from production browser state
 * (`app.backend.file`, `app.store.get('regions')`, `app.currentSlice()`).
 *
 * Keeps memory bounded:
 *   - Slices <= 32 MiB are read in a single `file.slice()` call.
 *   - Slices > 32 MiB selectively read only const/vtable/ObjC/Swift/RTTI
 *     sections and pack them into a single virtual image buffer (<= 64 MiB),
 *     rewriting `fileOffset`/`foff` to packed offsets.
 *   - Executable code bytes are bounded to 32 MiB from the primary exec region.
 */

import { SYM_STUB, SYM_POINTER } from '../symbols.js';
import { RangeReader } from '../bytesource/range-reader.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { writeRelocatedPointers } from '../binary/relocated-slots.js';

export const MAX_CODE_BYTES = 32 * 1024 * 1024;
export const MAX_SECTION_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 64 * 1024 * 1024;
const WHOLE_SLICE_LIMIT = 32 * 1024 * 1024;
const MAX_API_EDGE_SCAN = 200_000;
const MAX_APIS_PER_FUNC = 16;
const U64_MAX = 0xffffffffffffffffn;

function toBigIntOrNull(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const b = BigInt(trimmed);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function toSafeNonNegInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  return null;
}

function toPositiveSafeInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'bigint') {
    if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  return null;
}

function resolvePointerFormat(...candidates) {
  for (const candidate of candidates) {
    const parsed = toPositiveSafeInt(candidate);
    if (parsed != null) return parsed;
  }
  return null;
}

function manualExecutableRegions(regions,override) {
  const execRegions = regions.filter((r) => {
    if (!r || r.exec !== true || r.zerofill === true) return false;
    const sz = toBigIntOrNull(r.size);
    return sz != null && sz > 0n;
  });

  let textLo = null;
  let textHi = null;
  for (const r of execRegions) {
    const vm = toBigIntOrNull(r.vmAddr ?? r.address ?? r.va);
    const sz = toBigIntOrNull(r.size);
    if (vm == null || vm < 0n || vm > U64_MAX || sz == null || sz <= 0n) continue;
    const rawHi = vm + sz;
    const hi = rawHi > U64_MAX ? U64_MAX : rawHi;
    if (textLo == null || vm < textLo) textLo = vm;
    if (textHi == null || hi > textHi) textHi = hi;
  }

  const defaultExec = execRegions.find((r) => r.section === '__text' || r.section === '.text') || execRegions[0];
  let primaryExec = null;
  if (override && override.exec === true && !override.zerofill && (toBigIntOrNull(override.size) ?? 0n) > 0n) {
    primaryExec = override;
  } else {
    primaryExec = defaultExec || (override && !override.zerofill ? override : null);
  }

  return {defaultExec,primaryExec,textLo,textHi};
}

function sectionNamesOf(region) {
  let seg = typeof region?.segment === 'string' ? region.segment : '';
  let sec = typeof region?.section === 'string' ? region.section : '';
  if (!sec && typeof region?.name === 'string') {
    const raw = region.name;
    if (seg && raw.startsWith(`${seg},`)) sec = raw.slice(seg.length + 1);
    else if (seg && raw.startsWith(`${seg}.`)) sec = raw.slice(seg.length + 1);
    else if (!seg && raw.includes(',')) {
      const commaIdx = raw.indexOf(',');
      seg = raw.slice(0, commaIdx);
      sec = raw.slice(commaIdx + 1);
    } else sec = raw;
  }
  const displayName = seg && sec && !sec.startsWith(`${seg}.`)
    ? `${seg}.${sec}`
    : (sec || seg || '');
  return { seg, sec, displayName };
}

function isConstOrVtableDataSection(seg, sec) {
  if (!sec) return false;
  if ((seg === '__DATA_CONST' || seg === '__DATA' || seg === '__TEXT') && sec === '__const') {
    return true;
  }
  if (seg === '__DATA' && sec === '__data') return true;
  if (
    sec === '__DATA_CONST.__const'
    || sec === '__DATA.__const'
    || sec === '__TEXT.__const'
    || sec === '__DATA.__data'
  ) {
    return true;
  }
  if (
    sec === '.rodata'
    || sec.startsWith('.rodata.')
    || sec === '.data.rel.ro'
    || sec.startsWith('.data.rel.ro.')
    || sec === '.rdata'
    || sec.startsWith('.rdata.')
  ) {
    return true;
  }
  return false;
}

function sectionPackPriority(seg, sec) {
  if (!sec) return -1;
  if ((seg === '__DATA_CONST' || seg === '__DATA' || seg === '__TEXT') && sec === '__const') return 0;
  if (sec === '__DATA_CONST.__const' || sec === '__DATA.__const' || sec === '__TEXT.__const') return 0;
  if (sec === '.data.rel.ro' || sec.startsWith('.data.rel.ro.') || sec === '.rodata' || sec.startsWith('.rodata.') || sec === '.rdata' || sec.startsWith('.rdata.')) return 1;
  if ((seg === '__TEXT' && sec === '__cstring') || sec === '__TEXT.__cstring' || sec === '__cstring') return 2;
  if (sec.startsWith('__objc_') || sec.startsWith('__swift5_')) return 3;
  if (seg === '__DATA' && sec === '__data') return 4;
  if (sec === '__DATA.__data') return 4;
  return -1;
}

async function readBlobSlice(file, start, length, signal = null, reader = null) {
  if (signal?.aborted) return null;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0) {
    return null;
  }
  const rr = reader instanceof RangeReader ? reader : (file instanceof RangeReader ? file : null);
  if (rr) {
    if (start >= rr.size) return null;
    const clampedLen = Math.min(length, rr.size - start);
    if (clampedLen <= 0) return null;
    try {
      return await rr.read(start, clampedLen, { signal });
    } catch (error) {
      if (signal?.aborted || error?.reason === 'aborted') return null;
      throw error;
    }
  }
  if (!file || typeof file.slice !== 'function') return null;
  const fileSize = toSafeNonNegInt(file.size);
  if (fileSize != null) {
    if (start >= fileSize) return null;
    const clampedLen = Math.min(length, fileSize - start);
    if (clampedLen <= 0) return null;
    const tempReader = RangeReader.fromBlob(file);
    try {
      return await tempReader.read(start, clampedLen, { signal });
    } catch (error) {
      if (signal?.aborted || error?.reason === 'aborted') return null;
      throw error;
    } finally {
      tempReader.clear();
    }
  }
  const blob = file.slice(start, start + length);
  const buf = await blob.arrayBuffer();
  if (signal?.aborted) return null;
  return new Uint8Array(buf);
}

// Code behind the shared 32 MiB projection that the stored-value evidence may read.
const MAX_CODE_TAIL_BYTES = 64 * 1024 * 1024;

/**
 * The rest of the code section at `textVa`, from byte `from` on.
 * REG-STATE-KEY-TAIL (tests/state-key-scan.test.mjs): one game has 39,959,492
 * bytes of code. Null when nothing follows or the section is not in the file.
 * @returns {Promise<Uint8Array|null>}
 */
export async function readCodeTail(app, textVa, from, signal = null) {
  const file = app?.backend?.file ?? null, region = codeRegionBehind(app, textVa, from);
  const start = toSafeNonNegInt(toBigIntOrNull(region?.fileOffset ?? region?.foff));
  const rest = codeBehind(app, textVa, from);
  if (!file || start == null || !rest) return null;
  const length = Math.min(rest, MAX_CODE_TAIL_BYTES);
  const tail = await readBlobSlice(file, start + from, length, signal);
  // A short read cannot stand for the section: the caller reports the gap.
  return tail?.length === length ? tail : null;
}

function codeRegionBehind(app, textVa, from) {
  const regions = app?.store?.get?.('regions');
  if (typeof textVa !== 'bigint' || !Array.isArray(regions)) return null;
  return regions.find(r => r?.exec === true && r.zerofill !== true && toBigIntOrNull(r.vmAddr ?? r.address ?? r.va) === textVa
    && (toBigIntOrNull(r.size) ?? 0n) > BigInt(from)) ?? null;
}

/** Bytes of the code section at `textVa` that follow its first `from` bytes. */
export function codeBehind(app, textVa, from) {
  const size = toSafeNonNegInt(toBigIntOrNull(codeRegionBehind(app, textVa, from)?.size));
  return size == null ? 0 : size - from;
}

function collectApisByFunc(program, symbols) {
  if (!program || !symbols) return null;
  const callFrom = program.callFrom;
  const callTo = program.callTo;
  if (!callFrom || !callTo || typeof callFrom.length !== 'number' || callFrom.length === 0) {
    return null;
  }
  if (typeof program.functionStartOf !== 'function') return null;

  const hasExact = typeof symbols.exact === 'function';
  const hasNameAt = typeof symbols.nameAt === 'function';
  if (!hasExact && !hasNameAt) return null;

  const len = Math.min(callFrom.length, callTo.length, MAX_API_EDGE_SCAN);
  const targetCache = new Map();
  const byFunc = new Map();

  for (let i = 0; i < len; i++) {
    const target = callTo[i];
    if (typeof target !== 'bigint') continue;

    let apiName = targetCache.get(target);
    if (apiName === undefined) {
      apiName = null;
      if (hasExact) {
        const entry = symbols.exact(target);
        if (entry && entry.name && (entry.kind === SYM_STUB || entry.kind === SYM_POINTER)) {
          apiName = entry.name;
        }
      } else if (hasNameAt) {
        const name = symbols.nameAt(target);
        if (typeof name === 'string' && name.length > 0) {
          const isLocalFn = typeof symbols.isFunctionStart === 'function' && symbols.isFunctionStart(target);
          if (!isLocalFn) apiName = name;
        }
      }
      targetCache.set(target, apiName);
    }
    if (!apiName) continue;

    const site = callFrom[i];
    if (typeof site !== 'bigint') continue;
    const fnStart = program.functionStartOf(site);
    if (typeof fnStart !== 'bigint') continue;

    let list = byFunc.get(fnStart);
    if (!list) {
      list = [];
      byFunc.set(fnStart, list);
    }
    if (list.length < MAX_APIS_PER_FUNC && !list.includes(apiName)) {
      list.push(apiName);
    }
  }

  return byFunc.size > 0 ? byFunc : null;
}

/**
 * Build WASM structural analysis inputs from `app` and optional overrides.
 *
 * @param {object} app
 * @param {{captureFileProjection?: boolean, autoWasm?: boolean, reader?: RangeReader, rttiOnly?: boolean, fileBackedOnly?: boolean, signal?: AbortSignal, region?: any, program?: any, symbols?: any, pointerFormat?: any}} [opts]
 * @returns {Promise<{
 *   image: object | null,
 *   dataSections: Array<{ name: string, bytes: Uint8Array, va: bigint | null, scanVtables?: boolean }> | null,
 *   codeBytes: Uint8Array | null,
 *   imageBase: bigint | null,
 *   textVa: bigint | null,
 *   textLo: bigint | null,
 *   textHi: bigint | null,
 *   apisByFunc: Map<bigint, string[]> | null,
 *   architecture: string | null,
 *   pointerFormat: number | null,
 *   dataSectionsTruncated: boolean,
 *   fileProjection?: { architecture:string|null, codeBytes:Uint8Array, textVa:bigint,
 *     dataSections:Array<{name:string, bytes:Uint8Array, va:bigint|null}>|null }|null,
 * }>}
 */
export async function buildWasmAnalysisInputs(app, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const signal = o.signal ?? null;
  const rttiOnly = o.rttiOnly === true;
  const fileBackedOnly = o.fileBackedOnly === true;
  let dataSectionsTruncated = false;
  let rttiImage = null;

  const slice = typeof app?.currentSlice === 'function' ? app.currentSlice() : null;
  const sliceInfo = slice?.info ?? null;
  const relocatedSlots = sliceInfo?.relocatedSlots ?? null;
  // What the loader knows about the words of a data section, for scanVtables().
  const loaderSlots = {
    ...(relocatedSlots ? { relocatedSlots } : {}),
    ...(sliceInfo?.cxxRuntimeSlots ? { cxxRuntimeSlots:sliceInfo.cxxRuntimeSlots } : {}),
  };
  const architecture = app?.store?.get?.('architecture')
    || slice?.capability?.architecture
    || sliceInfo?.architecture
    || null;

  const imageBase = toBigIntOrNull(
    app?.imageBase
    ?? app?.image?.imageBase
    ?? sliceInfo?.formatMetadata?.imageBase
    ?? sliceInfo?.textVM
    ?? null,
  );

  const pointerFormat = resolvePointerFormat(
    o.pointerFormat,
    app?.pointerFormat,
    app?.image?.pointerFormat,
    app?.backend?.image?.pointerFormat,
    sliceInfo?.pointerFormat,
    sliceInfo?.formatMetadata?.pointerFormat,
    sliceInfo?.formatMetadata?.chainedFixups?.pointerFormat,
    slice?.pointerFormat,
  );

  const rawRegions = app?.store?.get?.('regions');
  const regions = Array.isArray(rawRegions) ? rawRegions : [];

  let {defaultExec,primaryExec,textLo,textHi} = o.autoWasm
    ? (await import('./auto-structure-wasm.js')).executableRegions(regions,o.region,toBigIntOrNull)
    : manualExecutableRegions(regions,o.region);

  const primaryVm = toBigIntOrNull(primaryExec?.vmAddr ?? primaryExec?.address ?? primaryExec?.va);
  const primarySz = toBigIntOrNull(primaryExec?.size);
  if (textLo == null && primaryVm != null && primaryVm >= 0n && primaryVm <= U64_MAX) textLo = primaryVm;
  if (textHi == null && primaryVm != null && primaryVm >= 0n && primaryVm <= U64_MAX && primarySz != null && primarySz > 0n) {
    const rawHi = primaryVm + primarySz;
    textHi = rawHi > U64_MAX ? U64_MAX : rawHi;
  }
  const textVa = fileBackedOnly ? primaryVm : (primaryVm ?? textLo ?? null);

  const readApis = o.autoWasm ? (await import('./auto-control-wasm.js')).apiEdges : collectApisByFunc;
  const apisByFunc = rttiOnly || (o.autoWasm && fileBackedOnly) ? null : readApis(o.program ?? app?.program ?? null, o.symbols ?? app?.symbols ?? null);

  let image = fileBackedOnly ? null : (app?.image ?? app?.backend?.image ?? null);
  if (image && typeof image === 'object' && pointerFormat != null && toPositiveSafeInt(image.pointerFormat) == null) {
    image = { ...image, pointerFormat };
  }
  let dataSections = !fileBackedOnly && Array.isArray(app?.dataSections) && app.dataSections.length > 0
    ? app.dataSections
    : null;
  let codeBytes = rttiOnly || fileBackedOnly ? null : (app?.codeBytes instanceof Uint8Array
    ? app.codeBytes
    : (primaryExec?.bytes instanceof Uint8Array ? primaryExec.bytes : null));

  const file = app?.backend?.file ?? null;
  const callerReader = o.reader instanceof RangeReader
    ? o.reader
    : (file instanceof RangeReader ? file : null);
  const canSliceBlob = Boolean(file && typeof file.slice === 'function');
  if ((!callerReader && !canSliceBlob) || signal?.aborted) {
    return {
      image,
      dataSections,
      codeBytes,
      imageBase,
      textVa,
      textLo,
      textHi,
      apisByFunc,
      architecture,
      pointerFormat,
      dataSectionsTruncated,
      ...(rttiOnly ? { rttiImage } : {}),
    };
  }

  let ownedReader = null;
  // REG-INPUT-BULK. The overview streams code and adjacent data from
  // an immutable Blob. A 32 MiB section otherwise queues 512 Blob slices.
  // Bound cached pages independently of the section staging budget. Keep
  // caller-provided readers and sparse metadata-only requests untouched.
  const bulk = o.autoWasm && !rttiOnly && typeof Blob !== 'undefined' && file instanceof Blob &&
    file.size >= 1024 * 1024 && !callerReader;
  const readerOptions = bulk ? {pageSize: 1024 * 1024, maxCachedBytes: 4 * 1024 * 1024} : {};
  const activeReader = callerReader || (toSafeNonNegInt(file?.size) != null
    ? (ownedReader = RangeReader.fromBlob(file,readerOptions)) : null);
  try {
  const fileSizeBig = toBigIntOrNull(callerReader ? callerReader.size : file?.size) ?? 0n;
  const sliceOffsetBig = toBigIntOrNull(slice?.offset ?? sliceInfo?.sliceOffset) ?? 0n;
  let sliceSizeBig = toBigIntOrNull(slice?.size ?? sliceInfo?.sliceSize);
  if (sliceSizeBig == null || sliceSizeBig <= 0n) {
    sliceSizeBig = fileSizeBig > sliceOffsetBig ? (fileSizeBig - sliceOffsetBig) : 0n;
  }

  const selectedSliceEnd = sliceOffsetBig + sliceSizeBig;
  const liesInSelectedSlice = (offset, length) => offset >= sliceOffsetBig &&
    offset + length <= selectedSliceEnd && offset + length <= fileSizeBig;

  const fileBackedRegions = regions.filter((r) => {
    if (!r || r.zerofill === true) return false;
    const sz = toBigIntOrNull(r.size);
    const foff = toBigIntOrNull(r.fileOffset ?? r.foff);
    return sz != null && sz > 0n && foff != null &&
      (!fileBackedOnly || liesInSelectedSlice(foff, sz));
  });

  // REG-OVERVIEW-RAW (investigation-numeric-leads.test.mjs): a second
  // read of the same 32 MiB text window is avoidable. App overrides,
  // __stubs instead of .text, and sections crossing the selected slice
  // cannot supply evidence to the file-only threshold scan.
  const boundRegion = r => liesInSelectedSlice(toBigIntOrNull(r.fileOffset ?? r.foff),toBigIntOrNull(r.size));
  let rawSections = o.captureFileProjection && !rttiOnly && !fileBackedOnly &&
    !image && !codeBytes && !dataSections && !o.reader && primaryExec === defaultExec &&
    primaryVm != null && fileBackedRegions.includes(primaryExec) && boundRegion(primaryExec) ? [] : null;

  if ((!image || (rttiOnly && !dataSections)) && fileBackedRegions.length > 0 && sliceSizeBig > 0n) {
    const sectionsToRead = fileBackedRegions.map(region => ({region,...sectionNamesOf(region)}));
    const policies = o.autoWasm
      ? (await import('./auto-structure-wasm.js')).sectionPolicies(sectionsToRead,fileBackedOnly,rttiOnly)
      : null;
    if (!rttiOnly && sliceSizeBig <= BigInt(WHOLE_SLICE_LIMIT)) {
      const sliceStart = toSafeNonNegInt(sliceOffsetBig);
      const sliceLen = toSafeNonNegInt(sliceSizeBig);
      if (sliceStart != null && sliceLen != null && sliceLen > 0) {
        const fileBytes = await readBlobSlice(file, sliceStart, sliceLen, signal, activeReader);
        // A reader may hand out its cached page; copy before correcting words.
        const sliceBytes = relocatedSlots && fileBytes ? fileBytes.slice() : fileBytes;
        if (sliceBytes && sliceBytes.length > 0 && !signal?.aborted) {
          if (sliceBytes.length !== sliceLen) rawSections = null;
          const sections = [];
          const builtDataSections = [];
          for (const [i,{region:r,seg,sec,displayName}] of sectionsToRead.entries()) {
            const data = policies ? policies[i] & 8 : isConstOrVtableDataSection(seg,sec) &&
              (!fileBackedOnly || r.write !== true);
            const absOff = toBigIntOrNull(r.fileOffset ?? r.foff);
            const szBig = toBigIntOrNull(r.size);
            if (absOff == null || szBig == null || absOff < sliceOffsetBig) continue;
            const relOff = toSafeNonNegInt(absOff - sliceOffsetBig);
            const byteLen = toSafeNonNegInt(szBig);
            if (relOff == null || byteLen == null || byteLen <= 0) continue;
            if (relOff + byteLen > sliceBytes.length) {
              if (data && byteLen >= 16) {
                dataSectionsTruncated = true;
              }
              continue;
            }

            const vmAddr = toBigIntOrNull(r.vmAddr ?? r.address ?? r.va);
            if (relocatedSlots && r.exec !== true) {
              writeRelocatedPointers(sliceBytes.subarray(relOff, relOff + byteLen), vmAddr, relocatedSlots,
                fileBytes.subarray(relOff, relOff + byteLen));
            }
            sections.push({
              segment: seg,
              segname: seg,
              name: sec,
              address: vmAddr,
              va: vmAddr,
              fileOffset: relOff,
              foff: relOff,
              size: byteLen,
              fileSize: byteLen,
            });

            if (data && byteLen >= 16) {
              const cappedLen = Math.min(byteLen, MAX_SECTION_BYTES);
              if (cappedLen < byteLen) dataSectionsTruncated = true;
              builtDataSections.push({
                name: displayName || sec,
                bytes: sliceBytes.subarray(relOff, relOff + cappedLen),
                va: vmAddr,
                ...loaderSlots,
              });
              if (rawSections && r.write !== true && boundRegion(r)) rawSections.push(builtDataSections.at(-1));
            }
          }

          image = {
            bytes: sliceBytes,
            sections,
            imageBase,
            pointerFormat,
          };
          if (!dataSections && builtDataSections.length > 0) {
            dataSections = builtDataSections;
          }

          if (!codeBytes && primaryExec && (!fileBackedOnly || (primaryVm != null && fileBackedRegions.includes(primaryExec)))) {
            const absOff = toBigIntOrNull(primaryExec.fileOffset ?? primaryExec.foff);
            const szBig = toBigIntOrNull(primaryExec.size);
            if (absOff != null && szBig != null && absOff >= sliceOffsetBig) {
              const relOff = toSafeNonNegInt(absOff - sliceOffsetBig);
              const byteLen = toSafeNonNegInt(szBig);
              if (relOff != null && byteLen != null && relOff < sliceBytes.length) {
                const clamped = Math.min(byteLen, MAX_CODE_BYTES, sliceBytes.length - relOff);
                if (clamped > 0) {
                  codeBytes = sliceBytes.subarray(relOff, relOff + clamped);
                }
              }
            }
          }
        }
      }
    } else {
      // Large slices and RTTI-only requests read only relevant metadata/const/vtable sections.
      let candidates = [];
      for (const [i,{region:r,seg,sec,displayName}] of sectionsToRead.entries()) {
        const priority = policies ? (policies[i] & 7)-1 : sectionPackPriority(seg,sec);
        if (priority < 0 || (!policies && ((fileBackedOnly && r.write === true) ||
            (rttiOnly && (sec.startsWith('__objc_') || sec.startsWith('__swift5_')))))) continue;
        const absOff = toSafeNonNegInt(toBigIntOrNull(r.fileOffset ?? r.foff));
        const rawLen = toSafeNonNegInt(toBigIntOrNull(r.size));
        if (absOff == null || rawLen == null || rawLen <= 0) continue;
        const readLen = Math.min(rawLen, MAX_SECTION_BYTES);
        if (readLen < rawLen) dataSectionsTruncated = true;
        candidates.push({
          priority,
          data:policies ? policies[i] & 8 : isConstOrVtableDataSection(seg,sec),
          raw:rawSections && r.write !== true && boundRegion(r),
          seg,
          sec,
          displayName,
          absOff,
          readLen,
          vmAddr: toBigIntOrNull(r.vmAddr ?? r.address ?? r.va),
        });
      }

      if (o.autoWasm) {
        const { sortObjects } = await import('./auto-structure-wasm.js');
        candidates = sortObjects(candidates.map(item => ({ va:BigInt(item.absOff), value:-item.priority, group:0, item })), 2)
          .map(row => row.item);
      } else candidates.sort((a, b) => a.priority - b.priority || a.absOff - b.absOff);

      const loaded = [];
      let totalBytes = 0;
      for (const item of candidates) {
        if (signal?.aborted) { dataSectionsTruncated = true; break; }
        const remaining = MAX_TOTAL_IMAGE_BYTES - totalBytes;
        if (remaining <= 0) { dataSectionsTruncated = true; rawSections = null; break; }
        const want = Math.min(item.readLen, remaining);
        if (want <= 0) continue;
        const chunk = await readBlobSlice(file, item.absOff, want, signal, activeReader);
        if (signal?.aborted) {
          for (const prev of loaded) prev.chunk = null;
          loaded.length = 0;
          break;
        }
        // A writable section can displace a later read-only section at
        // the packing limit. Rebuild with the narrower filter in that case.
        if (!chunk || chunk.length < item.readLen) { dataSectionsTruncated = true; rawSections = null; }
        if (!chunk || chunk.length === 0) continue;
        loaded.push({ ...item, chunk, packedOff: totalBytes });
        totalBytes += chunk.length;
      }

      if (signal?.aborted) {
        for (const prev of loaded) prev.chunk = null;
        loaded.length = 0;
      } else if (loaded.length > 0) {
        const packed = new Uint8Array(totalBytes);
        const sections = [];
        const builtDataSections = [];
        for (const item of loaded) {
          packed.set(item.chunk, item.packedOff);
          const len = item.chunk.length;
          writeRelocatedPointers(packed.subarray(item.packedOff, item.packedOff + len), item.vmAddr, relocatedSlots);
          item.chunk = null;
          sections.push({
            segment: item.seg,
            segname: item.seg,
            name: item.sec,
            address: item.vmAddr,
            va: item.vmAddr,
            fileOffset: item.packedOff,
            foff: item.packedOff,
            size: len,
            fileSize: len,
          });
          if (item.data && len >= 16) {
            builtDataSections.push({
              name: item.displayName || item.sec,
              bytes: packed.subarray(item.packedOff, item.packedOff + len),
              va: item.vmAddr,
              ...loaderSlots,
            });
            if (item.raw) rawSections?.push(builtDataSections.at(-1));
          }
        }
        loaded.length = 0;
        const packedImage = {
          bytes: packed,
          sections,
          imageBase,
          pointerFormat,
        };
        if (rttiOnly) rttiImage = packedImage;
        if (!image) image = packedImage;
        if (!dataSections && builtDataSections.length > 0) {
          dataSections = builtDataSections;
        }
      }
    }
  }

  if (!rttiOnly && !codeBytes && primaryExec && !signal?.aborted &&
      (!fileBackedOnly || (primaryVm != null && fileBackedRegions.includes(primaryExec)))) {
    const absOff = toSafeNonNegInt(toBigIntOrNull(primaryExec.fileOffset ?? primaryExec.foff));
    const rawLen = toSafeNonNegInt(toBigIntOrNull(primaryExec.size));
    if (absOff != null && rawLen != null && rawLen > 0) {
      const readLen = Math.min(rawLen, MAX_CODE_BYTES);
      if (rawLen > MAX_CODE_BYTES) {
        recordFallback('wasm_input_builder:size-limit');
      }
      codeBytes = await readBlobSlice(file, absOff, readLen, signal, activeReader);
      if (signal?.aborted) codeBytes = null;
    }
  }

  if (dataSectionsTruncated) {
    recordFallback('wasm_input_builder:data-sections-truncated');
  }

  const fileProjection = rawSections && image && codeBytes && !signal?.aborted &&
    codeBytes.length === Math.min(Number(primarySz),MAX_CODE_BYTES)
    ? { architecture, codeBytes, textVa:primaryVm, dataSections:rawSections.length ? rawSections : null }
    : null;
  return {
    ...(o.captureFileProjection ? { fileProjection } : {}),
    image,
    dataSections,
    codeBytes,
    imageBase,
    textVa,
    textLo,
    textHi,
    apisByFunc,
    architecture,
    pointerFormat,
    dataSectionsTruncated,
    ...(rttiOnly ? { rttiImage } : {}),
  };
  } finally {
    ownedReader?.clear();
  }
}
