import { functionSeed } from './model.js';
import { createDynamicSymbolBudget } from './dynamic-symbol-budget.js';
import { createRelocationBudget } from './relocation-budget.js';
import { collectAndroidPackedRelocations, collectRelrRelocations, parseDynamicSymbolVersions } from './elf-extended.js';
import { elfExactFunctionStartRejection, elfFunctionExtentRejection, elfInstructionStartAlignmentRejection, elfInstructionTargetRejection, elfLoaderEntrySectionAnalysisWindow, executableELFRange, mappedELFFileRangeForVa, mappedELFFileSpanForVa } from './elf-mapping.js';
import { relocationFieldWidth } from './elf-relocation-target.js';

const ET_REL = 1;
const PT_DYNAMIC = 2;
const DT_NULL = 0n;
const DT_NEEDED = 1n;
const DT_PLTRELSZ = 2n;
const DT_PLTGOT = 3n;
const DT_HASH = 4n;
const DT_STRTAB = 5n;
const DT_SYMTAB = 6n;
const DT_RELA = 7n;
const DT_RELASZ = 8n;
const DT_RELAENT = 9n;
const DT_STRSZ = 10n;
const DT_SYMENT = 11n;
const DT_INIT = 12n;
const DT_FINI = 13n;
const DT_SONAME = 14n;
const DT_RPATH = 15n;
const DT_RUNPATH = 29n;
const DT_CONFIG = 0x6ffffefan;
const DT_DEPAUDIT = 0x6ffffefbn;
const DT_AUDIT = 0x6ffffefcn;
const DT_AUXILIARY = 0x7ffffffdn;
const DT_FILTER = 0x7fffffffn;
const DT_SYMTAB_SHNDX = 34n;
const DT_SYMTABSZ = 39n;
const SHN_UNDEF = 0;
const SHN_LORESERVE = 0xff00;
const SHN_ABS = 0xfff1;
const SHN_COMMON = 0xfff2;
const SHN_XINDEX = 0xffff;
const STB_GNU_UNIQUE = 10;
const STT_GNU_IFUNC = 10;
export const STO_AARCH64_VARIANT_PCS = 0x80;
const DT_REL = 17n;
const DT_RELSZ = 18n;
const DT_RELENT = 19n;
const DT_PLTREL = 20n;
const DT_JMPREL = 23n;
const DT_GNU_HASH = 0x6ffffef5n;
const EM_AARCH64 = 183;
const R_AARCH64_JUMP_SLOT = 1026;
const R_AARCH64_TLSDESC = 1031;
const AAELF64_PLT_RESOLVER_BYTES = 32n;
const AAELF64_PLT_THUNK_BYTES = 16n;
const AAELF64_PLT_RELA_BYTES = 24n;

const AARCH64_STP_X16_X30_PRE = 0xa9bf7bf0;
const AARCH64_NOP = 0xd503201f;
const AARCH64_ADRP_MASK = 0x9f000000;
const AARCH64_ADRP = 0x90000000;
const AARCH64_LDR_X_UNSIGNED_MASK = 0xffc00000;
const AARCH64_LDR_X_UNSIGNED = 0xf9400000;
const AARCH64_ADD_X_IMM_MASK = 0xff800000;
const AARCH64_ADD_X_IMM = 0x91000000;
const AARCH64_BR_MASK = 0xfffffc1f;
const AARCH64_BR = 0xd61f0000;

export function parseProgramDynamic(r, programHeaders, image, bits, opts = {}, dynamicStrings = new Map()) {
  // parseELF's public cancellation contract must reach the PT_DYNAMIC path:
  // an aborted caller must not start (or keep funding) large dynamic decode
  // work (#5584). The check runs before the header lookup because program-header
  // decoding is itself budget-admitted and may legitimately yield no decoded
  // table at all once the caller has cancelled (#8714).
  const signal = opts.signal || null;
  const cancelled = () => signal?.aborted === true;
  if (cancelled()) {
    markDynamicPartial(image, 'PT_DYNAMIC parse was cancelled before it started');
    return { parsed: false };
  }
  const dyn = (programHeaders || []).find((p) => p.type === PT_DYNAMIC);
  if (!dyn || dyn.filesz <= 0n) return { parsed: false };
  const start = toSafeNumber(dyn.offset);
  const size = toSafeNumber(dyn.filesz);
  if (start == null || size == null || start < 0 || start + size > r.length) {
    image.warnings.push('PT_DYNAMIC is outside the file');
    return { parsed: false };
  }

  const entSize = bits === 64 ? 16 : 8;
  const tags = new Map();
  const ordered = [];
  const entrySpanRemainder = size % entSize;
  let guard = 0;
  let terminated = false;
  for (let p = start; p + entSize <= start + size && guard < 1_000_000; p += entSize, guard++) {
    if (cancelled()) {
      markDynamicPartial(image, 'PT_DYNAMIC entry scan was cancelled');
      return { parsed: false };
    }
    const tag = bits === 64 ? r.i64(p) : BigInt(r.i32(p));
    const value = bits === 64 ? r.u64(p + 8) : BigInt(r.u32(p + 4));
    if (tag === DT_NULL) {
      terminated = true;
      break;
    }
    if (!tags.has(tag)) tags.set(tag, []);
    tags.get(tag).push(value);
    ordered.push({ tag, value });
  }
  if (entrySpanRemainder !== 0) {
    markDynamicPartial(image, `PT_DYNAMIC size ${size} is not a multiple of entry size ${entSize}`);
  }
  if (!terminated) {
    const reason = guard >= 1_000_000
      ? 'PT_DYNAMIC entry scan exceeded parser guard before DT_NULL'
      : 'PT_DYNAMIC is not DT_NULL-terminated within its declared file span';
    markDynamicPartial(image, reason);
  }

  const one = (tag) => tags.get(tag)?.[0] ?? null;
  const strtab = one(DT_STRTAB);
  const strsz = one(DT_STRSZ);
  const symtab = one(DT_SYMTAB);
  const needsStringTable = (tags.get(DT_NEEDED)?.length || 0) > 0 || one(DT_SONAME) != null || symtab != null;
  const defaultSyment = BigInt(bits === 64 ? 24 : 16);
  const syment = one(DT_SYMENT) ?? defaultSyment;
  const symentValid = syment === defaultSyment;
  if (!symentValid) markDynamicPartial(image, `DT_SYMENT ${syment} does not match ${defaultSyment}`);
  if (needsStringTable && (strtab == null || strsz == null)) markDynamicPartial(image, 'dynamic string table address/size is missing');
  const strSizeRaw = strsz == null ? null : toSafeNumber(strsz);
  if (strsz != null && strSizeRaw == null) {
    markDynamicPartial(image, `DT_STRSZ ${strsz} is not a safely representable file span; dynamic string table skipped`);
  }
  const strSize = strSizeRaw ?? 0;
  const strSpan = strtab == null || strSize == null ? null : mappedELFFileSpanForVa(image, strtab, strSize);
  if (strtab != null && strSize > 0 && !strSpan) markDynamicPartial(image, 'DT_STRTAB/DT_STRSZ crosses a file-backed PT_LOAD boundary');
  const strOff = strSpan?.start ?? null;

  // String-table offsets are references, not ownership: a conforming ELF may
  // point every `st_name`, DT_NEEDED, and version field at one entry. Resolve
  // each distinct offset once — caching the invalid/unterminated results too —
  // and charge the decoded text against the caller's dynamic budget *before* the
  // string is retained, so repeated aliases cannot multiply heap (#8821).
  const stringAt = (offset, options = {}) => {
    if (strOff == null || strSize == null || !strSpan) return '';
    const budget = options.budget || null;
    const n = Number(offset);
    const cached = dynamicStrings.get(n);
    if (cached !== undefined) {
      if (budget && !cached.charged) {
        if (!budget.claimString(cached.chars, `dynamic string at offset ${n}`)) return '';
        cached.charged = true;
      }
      return cached.value;
    }
    const inRange = Number.isSafeInteger(n) && n >= 0 && n < strSize && strOff + n < strSpan.spanEnd;
    if (!inRange) {
      if (n === 0 && options.allowZeroOffset) return '';
      markDynamicPartial(image, 'dynamic string table reference is out of range');
      dynamicStrings.set(n, { value: null, chars: 0, charged: true });
      return null;
    }
    if (budget?.stopped) return '';
    const fileWindow = Math.min(strSize - n, strSpan.spanEnd - strOff - n, 1 << 20);
    const window = budget ? Math.min(fileWindow, budget.remainingStringChars) : fileWindow;
    const start = strOff + n;
    const hasFindZero = typeof r.findZero === 'function' && typeof r.decodeString === 'function';
    const nulOffset = hasFindZero ? (window > 0 ? r.findZero(start, start + window) : -1) : -1;
    const nul = hasFindZero
      ? (nulOffset < 0 ? -1 : Number(nulOffset) - start)
      : r.slice(start, window).indexOf(0);
    if (nul < 0) {
      // Either the entry has no terminator inside DT_STRSZ, or the remaining
      // aggregate string budget is smaller than the name. Both must yield no
      // name at all; only the first may be reported as a termination defect,
      // and the budget path never publishes a truncated name (#8821, #2167).
      if (window !== fileWindow) {
        dynamicStrings.set(n, { value: '', chars: window + 1, charged: true });
        budget.claimString(window + 1, `dynamic string at offset ${n}`);
        return '';
      }
      markDynamicPartial(image, `dynamic string at offset ${n} is not NUL-terminated within DT_STRSZ`);
      dynamicStrings.set(n, { value: '', chars: window, charged: !budget });
      if (budget) budget.claimString(window, `dynamic string at offset ${n}`);
      return '';
    }
    const chars = nul + 1;
    if (budget && !budget.claimString(chars, `dynamic string at offset ${n}`)) {
      dynamicStrings.set(n, { value: '', chars, charged: true });
      return '';
    }
    const value = hasFindZero ? r.decodeString(start, nulOffset) : r.cstring(start, window);
    dynamicStrings.set(n, { value, chars, charged: !!budget });
    return value;
  };

  // #8688 — DT_NEEDED/DT_SONAME names were decoded and retained with only a
  // per-string 1 MiB span cap, no aggregate decoded/output/heap bound, and no
  // string-offset cache. A valid ELF may hold thousands of DT_NEEDED entries,
  // each referencing a distinct long suffix of DT_STRTAB; on the ordinary parse
  // path that let a ~169 KiB input retain hundreds of MiB of dependency names
  // and deterministically abort a 512 MiB V8 heap. Charge every decode against
  // a shared aggregate budget (both the bytes scanned and the bytes retained),
  // cache identical offsets so repeated references cost once, and fail closed
  // to `dynamic strings:resource-budget` partiality instead of silently growing.
  const metaLimits = opts.metadataLimits && typeof opts.metadataLimits === 'object' ? opts.metadataLimits : null;
  const validMetaLimit = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const DYNAMIC_STRING_SCAN_BUDGET = validMetaLimit(metaLimits?.inputBytes) ? Math.min(8 * 1024 * 1024, metaLimits.inputBytes) : 8 * 1024 * 1024;
  const DYNAMIC_STRING_RETAINED_BUDGET = validMetaLimit(metaLimits?.stringBytes) ? Math.min(4 * 1024 * 1024, metaLimits.stringBytes) : 4 * 1024 * 1024;
  const DYNAMIC_STRING_MAX_REFS = validMetaLimit(metaLimits?.records) ? Math.min(100_000, metaLimits.records) : 100_000;
  let dynamicStringScanBytes = 0;
  let dynamicStringRetainedBytes = 0;
  let dynamicStringBudgetHit = false;
  const dynamicStringCache = new Map();
  const boundedStringAt = (offset, options = {}) => {
    const cacheKey = typeof offset === 'bigint' ? `b:${offset}` : `n:${offset}`;
    if (dynamicStringCache.has(cacheKey)) return dynamicStringCache.get(cacheKey);
    if (dynamicStringBudgetHit) {
      dynamicStringCache.set(cacheKey, null);
      return null;
    }
    if (dynamicStringScanBytes >= DYNAMIC_STRING_SCAN_BUDGET
      || dynamicStringRetainedBytes >= DYNAMIC_STRING_RETAINED_BUDGET
      || dynamicStringCache.size >= DYNAMIC_STRING_MAX_REFS) {
      dynamicStringBudgetHit = true;
      markDynamicPartial(image, 'dynamic strings:resource-budget exceeded before decoding DT_NEEDED/DT_SONAME name');
      dynamicStringCache.set(cacheKey, null);
      return null;
    }
    const name = stringAt(offset, options);
    if (name == null) {
      dynamicStringCache.set(cacheKey, null);
      return null;
    }
    // Charge the scan window actually decoded for this reference. When the
    // string table is absent/unmapped, stringAt() already short-circuited to an
    // empty string; there is no decoded window to charge.
    const decoded = name == null ? 0 : name.length;
    if (strSpan && strOff != null && strSize != null) {
      const n = Number(offset);
      if (Number.isSafeInteger(n) && n >= 0) {
        // The scan stops at the terminating NUL; charging the whole 1 MiB
        // window per name exhausted the budget after ~8 DT_NEEDED entries.
        const window = Math.min(strSize - n, strSpan.spanEnd - strOff - n, 1 << 20);
        const scanned = name === "" ? Math.min(window, 1) : Math.min(window, decoded + 1);
        dynamicStringScanBytes += Math.max(0, scanned);
      }
    }
    dynamicStringRetainedBytes += decoded;
    if (dynamicStringRetainedBytes > DYNAMIC_STRING_RETAINED_BUDGET || dynamicStringScanBytes > DYNAMIC_STRING_SCAN_BUDGET) {
      dynamicStringBudgetHit = true;
      markDynamicPartial(image, 'dynamic strings:resource-budget exceeded while decoding DT_NEEDED/DT_SONAME names');
    }
    dynamicStringCache.set(cacheKey, name);
    return name;
  };

  const neededEntries = tags.get(DT_NEEDED) || [];
  if (neededEntries.length > DYNAMIC_STRING_MAX_REFS) {
    markDynamicPartial(image, `DT_NEEDED count ${neededEntries.length} exceeds the dynamic-string reference limit ${DYNAMIC_STRING_MAX_REFS}; truncated`);
  }
  let neededEmitted = 0;
  for (const needed of neededEntries) {
    if (neededEmitted >= DYNAMIC_STRING_MAX_REFS || dynamicStringBudgetHit) break;
    const name = boundedStringAt(needed);
    if (!name) continue;
    neededEmitted++;
    image.libraries.push(name);
  }
  const soname = one(DT_SONAME);
  if (soname != null) {
    const name = boundedStringAt(soname);
    if (name) image.metadata.soname = name;
  }

  // REG-ELF-LOAD-STRINGS: resolve loader paths through the same bounded
  // cache as dependency names. Numeric tags are not string references.
  if (image.metadata.elfSectionTableAuthority?.declared === false) {
    for (const tag of [DT_RPATH, DT_RUNPATH, DT_CONFIG, DT_DEPAUDIT, DT_AUDIT, DT_AUXILIARY, DT_FILTER]) {
      const refs = tags.get(tag);
      if (!refs || (tag !== DT_AUXILIARY && refs.length !== 1)) continue;
      for (const offset of refs) {
        if (cancelled() || dynamicStringBudgetHit) break;
        boundedStringAt(offset);
      }
    }
  }

  const recordLoaderEntry = (tag, tagName, source) => {
    const rawAddress = one(tag);
    if (rawAddress == null || rawAddress === 0n || Number(image?.metadata?.type) === ET_REL) return;
    const isArm32 = Number(image?.metadata?.machine) === 40 || image?.arch === 'arm';
    const address = isArm32 && (rawAddress & 1n) === 1n ? (rawAddress & ~1n) : rawAddress;
    const rejection = elfInstructionTargetRejection(image, address);
    if (rejection != null) {
      markDynamicPartial(image, `${tagName} 0x${address.toString(16)} ${rejection}`);
      return;
    }
    const analysisWindow = elfLoaderEntrySectionAnalysisWindow(image, address);
    image.functions.push(functionSeed(address, {
      source,
      confidence: 0.9,
      exactFunctionStart: true,
      functionStartEvidence: `ELF PT_DYNAMIC ${tagName} loader-invoked runtime entry in validated executable mapping with file-backed instruction bytes`,
      loaderEntryContract: tagName,
      analysisWindow,
    }));
    image.metadata[tagName === 'DT_INIT' ? 'dtInit' : 'dtFini'] = { address, source: 'PT_DYNAMIC' };
  };
  recordLoaderEntry(DT_INIT, 'DT_INIT', 'dt-init');
  recordLoaderEntry(DT_FINI, 'DT_FINI', 'dt-fini');
  // i386 PIC stubs address their GOT slot relative to this value (%ebx).
  const pltGot = singletonDynamicTag(tags, DT_PLTGOT);
  if (pltGot != null) image.metadata.pltGot = pltGot;

  const derivedRelocationLimits = metaLimits ? {
    ...(metaLimits.records !== undefined ? { maxOutput: metaLimits.records } : {}),
    ...(metaLimits.inputBytes !== undefined ? { maxInputBytes: metaLimits.inputBytes } : {}),
    ...(metaLimits.operations !== undefined ? { maxOperations: metaLimits.operations } : {}),
    ...(metaLimits.wallClockMs !== undefined ? { maxWallMs: metaLimits.wallClockMs } : {}),
  } : {};
  const relocationBudget = createRelocationBudget({
    signal,
    limits: { ...derivedRelocationLimits, ...(opts.relocationLimits || {}) },
    onLimit(message) { markDynamicPartial(image, `relocation decode budget exceeded: ${message}`); },
  });
  const { relocs, jmprelDecodeComplete } = collectDynamicRelocations(r, tags, image, bits, relocationBudget);
  if (!relocationBudget.stopped) collectRelrRelocations(r, tags, image, bits, { budget: relocationBudget, out: relocs });
  if (!relocationBudget.stopped) collectAndroidPackedRelocations(r, tags, image, bits, { budget: relocationBudget, out: relocs });
  image.metadata.programDynamicRelocationBudget = relocationBudget.snapshot(relocs.length);
  const derivedDynamicSymbolLimits = metaLimits ? {
    ...(metaLimits.records !== undefined ? { maxSymbolRecords: metaLimits.records } : {}),
    ...(metaLimits.objects !== undefined ? { maxOutputObjects: metaLimits.objects } : {}),
    ...(metaLimits.inputBytes !== undefined ? { maxInputBytes: metaLimits.inputBytes } : {}),
    ...(metaLimits.operations !== undefined ? { maxOperations: metaLimits.operations } : {}),
    ...(metaLimits.wallClockMs !== undefined ? { maxWallMs: metaLimits.wallClockMs } : {}),
    ...(metaLimits.estimatedHeapBytes !== undefined ? { maxEstimatedBytes: metaLimits.estimatedHeapBytes } : {}),
    ...(metaLimits.stringBytes !== undefined ? { maxStringBytes: metaLimits.stringBytes } : {}),
  } : {};
  const symbolBudget = createDynamicSymbolBudget({
    signal,
    limits: { ...derivedDynamicSymbolLimits, ...(opts.dynamicSymbolLimits || {}) },
    onLimit(message) { markDynamicPartial(image, `dynamic symbol decode budget exceeded: ${message}`); },
  });
  let declaredSymbolCount = 0;
  let symbolCountSource = 'none';
  let minimumSymbolCount = 0;
  const symbolFileCapacity = symtab != null && symentValid
    ? dynamicSymbolFileCapacity(r, image, tags, symtab, syment)
    : 0;
  let sysvCount = 0;
  let gnuCount = 0;
  let gnuHashMalformed = false;
  let gnuHashEmptyBuckets = false;
  if (one(DT_HASH) != null) sysvCount = symbolCountFromHash(r, one(DT_HASH), image);
  if (one(DT_GNU_HASH) != null) gnuCount = symbolCountFromGnuHash(r, one(DT_GNU_HASH), image, bits, {
    signal,
    onMalformed: () => { gnuHashMalformed = true; },
    onEmptyBuckets: () => { gnuHashEmptyBuckets = true; },
  });
  if (symtab != null && symentValid) {
    const sizeCount = symbolCountFromSymtabSize(one(DT_SYMTABSZ), symtab, syment, image);
    minimumSymbolCount = symbolCountFromRelocations(relocs);
    // When DT_GNU_HASH has all-empty buckets (max == null), symoffset only marks the start of
    // hashed entries (a lower bound), not an exact upper bound on unhashed dynamic symbols.
    // Check if a verified SHT_DYNSYM (.dynsym) section matches symtab VA and provides exact count.
    let dynsymSectionCount = 0;
    if (gnuHashEmptyBuckets && Array.isArray(image.sections) && image.sections.length) {
      for (const sec of image.sections) {
        if (!sec || sec.size == null) continue;
        const isDynsym = sec.type === 11 || sec.name === '.dynsym';
        if (!isDynsym) continue;
        const secVa = sec.address != null ? BigInt(sec.address) : (sec.addr != null ? BigInt(sec.addr) : null);
        if (secVa == null || secVa !== BigInt(symtab)) continue;
        const symentNum = Number(syment);
        const secEnt = Number(sec.entsize || symentNum);
        const secSize = Number(sec.size);
        if (symentNum > 0 && secEnt === symentNum && Number.isSafeInteger(secSize) && secSize > 0 && secSize % symentNum === 0) {
          dynsymSectionCount = Math.floor(secSize / symentNum);
          break;
        }
      }
    }
    const gnuCountIsLowerBoundOnly = gnuHashEmptyBuckets
      && (dynsymSectionCount > gnuCount || minimumSymbolCount > gnuCount);
    const exact = [
      ['sysv-hash', sysvCount],
      ...(gnuCountIsLowerBoundOnly ? [] : [['gnu-hash', gnuCount]]),
      ['dt-symtabsz', sizeCount],
      ...(dynsymSectionCount > gnuCount ? [['dynsym-section', dynsymSectionCount]] : []),
    ].filter(([, count]) => count > 0);
    if (exact.length) {
      const distinct = new Set(exact.map(([, count]) => count));
      if (distinct.size > 1) markDynamicPartial(image, `dynamic symbol count evidence disagrees: ${exact.map(([source,count]) => `${source}=${count}`).join(', ')}`);
      declaredSymbolCount = Math.min(...exact.map(([, count]) => count));
      symbolCountSource = exact.length === 1 ? exact[0][0] : 'multiple-exact-evidence';
    } else if (gnuCountIsLowerBoundOnly && minimumSymbolCount > gnuCount) {
      declaredSymbolCount = minimumSymbolCount;
      symbolCountSource = 'relocation-lower-bound';
    } else {
      // #5520: a structurally malformed DT_GNU_HASH table cannot ground
      // symbol-count evidence; the layout heuristic must not paper over it.
      declaredSymbolCount = gnuHashMalformed ? 0 : symbolCountFromLayout(symtab, strtab, syment, image, r);
      if (declaredSymbolCount) {
        symbolCountSource = 'layout-heuristic';
        markExtendedPartial(image, 'dynamic symbol count was inferred from bounded SYMTAB/STRTAB layout');
      } else if (minimumSymbolCount) {
        declaredSymbolCount = minimumSymbolCount;
        symbolCountSource = 'relocation-lower-bound';
        markExtendedPartial(image, 'dynamic symbol count is only a relocation-derived lower bound');
      }
    }
    if (minimumSymbolCount > declaredSymbolCount && declaredSymbolCount > 0) {
      markDynamicPartial(image, `relocation symbol index requires at least ${minimumSymbolCount} symbols but count evidence permits ${declaredSymbolCount}`);
    }
  }
  let symbolCount = Math.min(declaredSymbolCount, symbolFileCapacity, symbolBudget.limits.maxSymbolRecords);
  if (declaredSymbolCount > symbolFileCapacity) {
    markDynamicPartial(image, `dynamic symbol count ${declaredSymbolCount} exceeds file-backed SYMTAB capacity ${symbolFileCapacity}; clamped`);
  }
  if (declaredSymbolCount > symbolBudget.limits.maxSymbolRecords) {
    markDynamicPartial(image, `dynamic symbol count ${declaredSymbolCount} exceeds symbol record limit ${symbolBudget.limits.maxSymbolRecords}; clamped`);
  }

  const budgetedStringAt = (offset, options = {}) => stringAt(offset, { ...options, budget: symbolBudget });
  const versions = parseDynamicSymbolVersions(r, tags, image, symbolCount, budgetedStringAt, { budget: symbolBudget });
  let symbols = [];
  if (!symbolBudget.stopped && opts.symbols !== false && symtab != null && symbolCount > 0) {
    symbols = parseDynamicSymbols(r, image, bits, symtab, syment, symbolCount, budgetedStringAt, tags, versions, symbolBudget);
  } else if (symtab != null && symbolCount > 0) {
    symbols = dynamicSymbolsFromImage(image, symbolCount);
  }

  applyVersionMetadata(image, versions, symbolBudget);
  image.metadata.programDynamicSymbolBudget = symbolBudget.snapshot();
  if (opts.relocations !== false) {
    attachDynamicRelocations(image, relocs, symbols, { hasSymtab: symtab != null, symbolCount });
  } else if (opts.relrRelocations === true) {
    const extendedRelocs = relocs.filter((rel) =>
      rel.source === 'PT_DYNAMIC-RELR'
      || rel.source === 'PT_DYNAMIC-ANDROID-REL'
      || rel.source === 'PT_DYNAMIC-ANDROID-RELA');
    if (extendedRelocs.length > 0) attachDynamicRelocations(image, extendedRelocs, symbols, { hasSymtab: symtab != null, symbolCount });
  }
  checkRiscvVariantCcTag(image, tags, relocs, symbols);
  attachAarch64StructuralPltResolver(r, tags, image, bits, relocs, jmprelDecodeComplete, symbols, symbolBudget);
  attachX86_64StructuralPltResolver(r, tags, image, bits, relocs, symbols, symbolBudget);

  image.metadata.programDynamic = {
    entries: ordered.length,
    entrySize: entSize,
    entrySpanAligned: entrySpanRemainder === 0,
    terminated,
    symbols: symbols.length,
    symbolsExpected: symbolCount,
    symbolsDeclared: declaredSymbolCount,
    symbolFileCapacity,
    symbolCountSource,
    minimumSymbolCount,
    relocations: relocs.length,
    sectionless: image.sections.length === 0,
    hasSysvHash: one(DT_HASH) != null,
    hasGnuHash: one(DT_GNU_HASH) != null,
  };
  return { parsed: true, tags, symbols: symbols.length, relocations: relocs.length };
}

function singletonDynamicTag(tags, tag) {
  const values = tags?.get(tag);
  return Array.isArray(values) && values.length === 1 ? values[0] : null;
}

function decodeAarch64AdrpPageDelta(word) {
  const immlo = BigInt((word >>> 29) & 0x3);
  const immhi = BigInt((word >>> 5) & 0x7ffff);
  let imm = (immhi << 2n) | immlo;
  if ((imm & 0x100000n) !== 0n) imm -= 0x200000n;
  return imm << 12n;
}

function decodeAarch64PltTail(r, image, address) {
  if (!executableELFRange(image, address, 16n)) return null;
  const span = mappedELFFileSpanForVa(image, address, 16n);
  if (!span) return null;
  const w0 = r.u32(span.start);
  const w1 = r.u32(span.start + 4);
  const w2 = r.u32(span.start + 8);
  const w3 = r.u32(span.start + 12);
  if (((w0 & AARCH64_ADRP_MASK) >>> 0) !== AARCH64_ADRP || (w0 & 0x1f) !== 16) return null;
  if (((w1 & AARCH64_LDR_X_UNSIGNED_MASK) >>> 0) !== AARCH64_LDR_X_UNSIGNED
    || ((w1 >>> 5) & 0x1f) !== 16 || (w1 & 0x1f) !== 17) return null;
  if (((w2 & AARCH64_ADD_X_IMM_MASK) >>> 0) !== AARCH64_ADD_X_IMM
    || ((w2 >>> 5) & 0x1f) !== 16 || (w2 & 0x1f) !== 16) return null;
  if (((w3 & AARCH64_BR_MASK) >>> 0) !== AARCH64_BR || ((w3 >>> 5) & 0x1f) !== 17) return null;

  const page = BigInt.asUintN(64, (address & ~0xfffn) + decodeAarch64AdrpPageDelta(w0));
  const ldrOffset = BigInt((w1 >>> 10) & 0xfff) * 8n;
  const shift = ((w2 >>> 22) & 1) === 1 ? 12n : 0n;
  const addOffset = BigInt((w2 >>> 10) & 0xfff) << shift;
  return { gotSlot: BigInt.asUintN(64, page + ldrOffset), addTarget: BigInt.asUintN(64, page + addOffset) };
}

function decodeAarch64PltResolver(r, image, address) {
  // AAELF64 PLT0 is exactly 32 bytes: STP + 16-byte resolver tail + 3x NOP
  // padding. The trailing padding is validated explicitly so the 32-byte
  // extent claim below never covers unproven bytes, and thunk bytes at
  // address+32 are never owned by this extent.
  if (!executableELFRange(image, address, AAELF64_PLT_RESOLVER_BYTES)) return null;
  const span = mappedELFFileSpanForVa(image, address, AAELF64_PLT_RESOLVER_BYTES);
  if (!span || r.u32(span.start) !== AARCH64_STP_X16_X30_PRE) return null;
  if (r.u32(span.start + 20) !== AARCH64_NOP
    || r.u32(span.start + 24) !== AARCH64_NOP
    || r.u32(span.start + 28) !== AARCH64_NOP) return null;
  return decodeAarch64PltTail(r, image, address + 4n);
}

function dynamicAarch64JumpSlots(tags, image, bits, relocs, relocationDecodeComplete) {
  if (!relocationDecodeComplete || bits !== 64 || Number(image?.metadata?.machine) !== EM_AARCH64 || image?.endian !== 'little') return null;
  const dtPltgot = singletonDynamicTag(tags, DT_PLTGOT);
  const dtJmprel = singletonDynamicTag(tags, DT_JMPREL);
  const dtPltrelsz = singletonDynamicTag(tags, DT_PLTRELSZ);
  const dtPltrel = singletonDynamicTag(tags, DT_PLTREL);
  if (dtPltgot == null || dtJmprel == null || dtPltrelsz == null || dtPltrel !== DT_RELA) return null;
  if (dtPltrelsz <= 0n || dtPltrelsz % AAELF64_PLT_RELA_BYTES !== 0n) return null;
  const countBig = dtPltrelsz / AAELF64_PLT_RELA_BYTES;
  if (countBig <= 0n || countBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const span = mappedELFFileSpanForVa(image, dtJmprel, dtPltrelsz);
  if (!span) return null;

  // Reuse the budgeted PT_DYNAMIC relocation decode rather than independently
  // walking an attacker-controlled table a second time. Physical record offsets
  // keep this valid even when DT_RELA aliases DT_JMPREL and the collector has
  // already deduplicated the record under a different source label.
  const byRecordOffset = new Map();
  const spanStart = BigInt(span.start);
  const spanEnd = spanStart + dtPltrelsz;
  for (const rel of relocs || []) {
    if (rel?.recordEncoding !== 'RELA' || rel.recordFileOffset == null) continue;
    const recordOffset = BigInt(rel.recordFileOffset);
    if (recordOffset < spanStart || recordOffset >= spanEnd) continue;
    const key = recordOffset.toString();
    if (byRecordOffset.has(key)) return null;
    byRecordOffset.set(key, rel);
  }

  const jumpSlots = [];
  const jumpEntries = [];
  const seen = new Set();
  const count = Number(countBig);
  for (let i = 0; i < count; i++) {
    const recordOffset = spanStart + AAELF64_PLT_RELA_BYTES * BigInt(i);
    const rel = byRecordOffset.get(recordOffset.toString());
    if (!rel) return null;
    const rtype = Number(rel.type);
    if (rtype === R_AARCH64_TLSDESC) continue;
    if (rtype !== R_AARCH64_JUMP_SLOT) return null;
    const offset = BigInt(rel.address);
    const key = offset.toString();
    if (seen.has(key)) return null;
    seen.add(key);
    jumpSlots.push(offset);
    jumpEntries.push({ gotSlot: offset, symIndex: rel.symIndex });
  }
  if (jumpSlots.length === 0) return null;
  return { dtPltgot, jumpSlots, jumpEntries };
}

// Exhaustive uniqueness scanning reads every executable file byte. That is
// cheap for small images, but in source-backed parsing it turns an optional
// function seed into whole-.text metadata reads (and a failed open once the
// metadata budget is exceeded). Above this bound only the GOT-anchored
// candidate is verified.
const AAELF64_PLT_RESOLVER_SCAN_LIMIT_BYTES = 1n << 20n;

function findAarch64StructuralPltResolver(r, tags, image, bits, relocs, relocationDecodeComplete) {
  const dynamic = dynamicAarch64JumpSlots(tags, image, bits, relocs, relocationDecodeComplete);
  if (!dynamic) return null;
  const expectedBytes = AAELF64_PLT_RESOLVER_BYTES
    + AAELF64_PLT_THUNK_BYTES * BigInt(dynamic.jumpSlots.length);
  const jumpSlotSet = new Set(dynamic.jumpSlots.map((address) => address.toString()));

  const structurallyMatches = (address) => {
    if (!executableELFRange(image, address, expectedBytes)
      || !mappedELFFileSpanForVa(image, address, expectedBytes)) return false;
    const resolver = decodeAarch64PltResolver(r, image, address);
    if (!resolver || resolver.gotSlot !== dynamic.dtPltgot + 16n
      || resolver.addTarget !== resolver.gotSlot
      || jumpSlotSet.has(resolver.gotSlot.toString())) return false;
    for (let i = 0; i < dynamic.jumpSlots.length; i++) {
      const thunkAddress = address + AAELF64_PLT_RESOLVER_BYTES
        + AAELF64_PLT_THUNK_BYTES * BigInt(i);
      const thunk = decodeAarch64PltTail(r, image, thunkAddress);
      if (!thunk || thunk.gotSlot !== thunk.addTarget || thunk.gotSlot !== dynamic.jumpSlots[i]) return false;
    }
    return true;
  };

  const buildMatch = (address, gotAnchored) => ({
    address,
    gotAnchored,
    thunks: dynamic.jumpEntries.map((entry, i) => ({
      address: address + AAELF64_PLT_RESOLVER_BYTES + AAELF64_PLT_THUNK_BYTES * BigInt(i),
      gotSlot: entry.gotSlot,
      symIndex: entry.symIndex,
    })),
  });

  const executableSegments = [];
  let executableFileBytes = 0n;
  for (const segment of image.segments || []) {
    if (segment?.source !== 'PT_LOAD' || segment?.perms?.execute !== true) continue;
    const fileSize = BigInt(segment.fileSize ?? 0n);
    if (fileSize < expectedBytes || fileSize > BigInt(Number.MAX_SAFE_INTEGER)) continue;
    const fileOffset = BigInt(segment.fileOffset ?? 0n);
    if (fileOffset > BigInt(Number.MAX_SAFE_INTEGER)) continue;
    executableSegments.push({ segment, fileSize, fileOffset });
    executableFileBytes += fileSize;
  }

  if (executableFileBytes > AAELF64_PLT_RESOLVER_SCAN_LIMIT_BYTES) {
    // Lazy-binding GOT slots are initialised with the PLT0 address. Every
    // R_AARCH64_JUMP_SLOT slot must name the same file-backed value, and that
    // value must pass the full structural proof; any disagreement fails closed.
    let anchor = null;
    for (const slot of dynamic.jumpSlots) {
      const span = mappedELFFileSpanForVa(image, slot, 8n);
      if (!span) return null;
      const value = r.u64(span.start);
      if (anchor == null) anchor = value;
      else if (value !== anchor) return null;
    }
    if (anchor == null || anchor === 0n || (anchor & 3n) !== 0n) return null;
    return structurallyMatches(anchor) ? buildMatch(anchor, true) : null;
  }

  // PT_LOAD is the runtime authority. We inspect every aligned address in its
  // file-backed executable span, rather than promoting the segment/section
  // boundary itself to a function start.
  const matches = new Map();
  const needed = Number(expectedBytes);
  for (const { segment, fileSize, fileOffset } of executableSegments) {
    const firstDelta = (4n - (BigInt(segment.address) & 3n)) & 3n;
    const first = Number(fileOffset + firstDelta);
    const fileEnd = Number(fileOffset + fileSize);
    for (let p = first; p + needed <= fileEnd; p += 4) {
      if (r.u32(p) !== AARCH64_STP_X16_X30_PRE) continue;
      const address = BigInt(segment.address) + BigInt(p - Number(fileOffset));
      if (!structurallyMatches(address)) continue;
      matches.set(address.toString(), address);
      if (matches.size > 1) return null;
    }
  }
  return matches.size === 1 ? buildMatch(matches.values().next().value, false) : null;
}

function attachAarch64StructuralPltResolver(r, tags, image, bits, relocs, relocationDecodeComplete, symbols = [], symbolBudget = null) {
  const match = findAarch64StructuralPltResolver(r, tags, image, bits, relocs, relocationDecodeComplete);
  if (match == null) return;
  const { address, gotAnchored, thunks } = match;
  // The finder proves the full 32-byte PLT0 extent: STP head, GOT-linked
  // resolver tail (DT_PLTGOT+16), 3x NOP padding, ordered R_AARCH64_JUMP_SLOT
  // thunks immediately following, a single candidate (unique executable
  // PT_LOAD match, or for large images the one address every lazy GOT slot is
  // initialised with), and file-backed bytes. That is exact-extent authority
  // for these 32 bytes only — never for the following thunks, never from
  // section names.
  image.functions.push(functionSeed(address, {
    size: AAELF64_PLT_RESOLVER_BYTES,
    source: 'elf-plt-structure',
    confidence: 0.95,
    kind: 'stub',
    exactFunctionStart: true,
    functionStartEvidence: gotAnchored
      ? 'AAELF64 PLT resolver matched from DT_PLTGOT, DT_JMPREL, ordered R_AARCH64_JUMP_SLOT GOT slots whose file-backed initial values all name this address, resolver/thunk instruction structure, 32-byte NOP-padded extent, and file-backed executable PT_LOAD bytes'
      : 'AAELF64 PLT resolver matched from DT_PLTGOT, DT_JMPREL, ordered R_AARCH64_JUMP_SLOT GOT slots, resolver/thunk instruction structure, 32-byte NOP-padded extent, and unique executable PT_LOAD match',
  }));
  image.metadata.aarch64PltResolver = {
    address,
    source: 'elf-plt-structure',
    ...(gotAnchored ? { candidate: 'got-initial-value' } : {}),
  };
  if (symbolBudget?.stopped || !Array.isArray(thunks) || !thunks.length) return;
  const byIndex = new Map();
  const addDynSymbol = (sym) => {
    if (sym && Number.isSafeInteger(sym.index) && sym.index > 0 && !byIndex.has(sym.index)) {
      byIndex.set(sym.index, sym);
    }
  };
  for (const sym of symbols || []) addDynSymbol(sym);
  for (const sym of image.symbols || []) {
    if (sym?.source === 'dynsym' || sym?.source === 'PT_DYNAMIC') addDynSymbol(sym);
  }
  if (!byIndex.size) return;
  const existingPltStubs = new Set();
  for (const sym of image.symbols || []) {
    if (sym?.source === 'elf-plt-structure' && sym.address != null && sym.name) {
      existingPltStubs.add(`${sym.address}:${sym.name}`);
    }
  }
  for (const thunk of thunks) {
    if (!Number.isSafeInteger(thunk.symIndex) || thunk.symIndex <= 0) continue;
    const sym = byIndex.get(thunk.symIndex);
    if (!sym || sym.kind === 'file' || typeof sym.name !== 'string' || !sym.name) continue;
    const dedupeKey = `${thunk.address}:${sym.name}`;
    if (existingPltStubs.has(dedupeKey)) continue;
    existingPltStubs.add(dedupeKey);
    image.symbols.push({
      name: sym.name,
      address: thunk.address,
      size: AAELF64_PLT_THUNK_BYTES,
      kind: 'stub',
      stub: true,
      binding: sym.binding ?? 'global',
      defined: true,
      sectionIndex: null,
      source: 'elf-plt-structure',
      symbolIndex: sym.index,
      gotAddress: thunk.gotSlot,
      version: sym.version ?? null,
      versionLibrary: sym.versionLibrary ?? null,
      addressDomain: 'virtual',
    });
  }
}

function attachX86_64StructuralPltResolver(r, tags, image, bits, relocs, symbols = [], symbolBudget = null) {
  const isX86_64 = image?.metadata?.machine === 62 || image?.architecture === 'x86_64' || image?.arch === 'x86_64';
  if (bits !== 64 || !isX86_64 || symbolBudget?.stopped) return;
  const allRelocs = [...(Array.isArray(relocs) ? relocs : []), ...(Array.isArray(image?.relocations) ? image.relocations : [])];
  if (!allRelocs.length) return;
  const gotSlotToReloc = new Map();
  for (const rel of allRelocs) {
    if (!rel || (rel.type !== 7 && rel.type !== 6)) continue; // R_X86_64_JUMP_SLOT (7), R_X86_64_GLOB_DAT (6)
    const symIdx = rel.symbolIndex ?? rel.symIndex;
    const gotAddr = rel.address ?? rel.offset;
    if (!Number.isSafeInteger(symIdx) || symIdx <= 0 || gotAddr == null) continue;
    const slotKey = BigInt(gotAddr).toString();
    if (!gotSlotToReloc.has(slotKey) || rel.type === 7) {
      gotSlotToReloc.set(slotKey, { gotSlot: BigInt(gotAddr), symIndex: symIdx, type: rel.type });
    }
  }
  if (!gotSlotToReloc.size) return;

  const byIndex = new Map();
  const addDynSymbol = (sym) => {
    if (sym && Number.isSafeInteger(sym.index) && sym.index > 0 && !byIndex.has(sym.index)) {
      byIndex.set(sym.index, sym);
    }
  };
  for (const sym of symbols || []) addDynSymbol(sym);
  for (const sym of image.symbols || []) {
    if (sym?.source === 'dynsym' || sym?.source === 'PT_DYNAMIC') addDynSymbol(sym);
  }
  if (!byIndex.size) return;

  // Prefer explicit PLT sections when present; fall back to executable PT_LOAD segments when sectionless.
  const scanRanges = [];
  const pltSections = (image.sections || []).filter((sec) => {
    if (!sec || !sec.size || sec.address == null) return false;
    const name = String(sec.name || '');
    return (name === '.plt' || name === '.plt.sec' || name === '.plt.got')
      && (sec.flags == null || (BigInt(sec.flags) & 0x4n) !== 0n);
  });
  if (pltSections.length > 0) {
    // Prioritize .plt.sec before .plt so IBT/CET binaries map direct call targets first.
    pltSections.sort((a, b) => {
      const rank = (n) => (n === '.plt.sec' ? 0 : n === '.plt.got' ? 1 : 2);
      return rank(String(a.name || '')) - rank(String(b.name || ''));
    });
    for (const sec of pltSections) {
      const span = mappedELFFileSpanForVa(image, BigInt(sec.address), BigInt(sec.size));
      if (span) scanRanges.push({ va: BigInt(sec.address), start: span.start, size: Number(sec.size), pltSec: true });
    }
  } else {
    const maxExecScan = 16 * 1024 * 1024;
    for (const seg of image.segments || []) {
      if (!seg || !seg.exec || !seg.fileSize || seg.address == null) continue;
      const sz = Math.min(Number(seg.fileSize), maxExecScan);
      if (sz < 6) continue;
      scanRanges.push({ va: BigInt(seg.address), start: Number(seg.fileOffset), size: sz, pltSec: false });
    }
  }

  const existingPltStubs = new Set();
  for (const sym of image.symbols || []) {
    if (sym?.source === 'elf-plt-structure' && sym.address != null && sym.name) {
      existingPltStubs.add(`${sym.address}:${sym.name}`);
    }
  }

  const fileLen = Number(r?.length ?? r?.bytes?.length ?? image?.size ?? 0);
  const resolvedSlots = new Set();
  for (const range of scanRanges) {
    if (symbolBudget?.stopped) break;
    if (range.start < 0 || range.start >= fileLen) continue;
    const end = Math.min(range.start + range.size, fileLen);
    let p = range.start;
    while (p + 6 <= end) {
      if (symbolBudget?.stopped) break;
      const b0 = r.u8(p);
      let jmpOff = -1;
      let stubSize = 16;
      // Pattern 1: endbr64 (f3 0f 1e fa) + [bnd (f2)]? + jmp qword ptr [rip + disp32] (ff 25)
      if (b0 === 0xf3 && p + 10 <= end && r.u8(p + 1) === 0x0f && r.u8(p + 2) === 0x1e && r.u8(p + 3) === 0xfa) {
        if (r.u8(p + 4) === 0xff && r.u8(p + 5) === 0x25) {
          jmpOff = p + 4;
        } else if (p + 11 <= end && r.u8(p + 4) === 0xf2 && r.u8(p + 5) === 0xff && r.u8(p + 6) === 0x25) {
          jmpOff = p + 5;
        }
      } else if (b0 === 0xf2 && p + 7 <= end && r.u8(p + 1) === 0xff && r.u8(p + 2) === 0x25) {
        // Pattern 2: bnd jmp qword ptr [rip + disp32]
        jmpOff = p + 1;
      } else if (b0 === 0xff && r.u8(p + 1) === 0x25) {
        // Pattern 3: classic jmp qword ptr [rip + disp32]
        jmpOff = p;
      }
      if (jmpOff >= 0 && jmpOff + 6 <= end) {
        const disp = r.i32(jmpOff + 2);
        const ripAfter = range.va + BigInt((jmpOff + 6) - range.start);
        const targetGot = BigInt.asUintN(64, ripAfter + BigInt(disp));
        const rel = gotSlotToReloc.get(targetGot.toString());
        if (rel) {
          const entryVa = range.va + BigInt(p - range.start);
          const sym = byIndex.get(rel.symIndex);
          if (sym && sym.kind !== 'file' && typeof sym.name === 'string' && sym.name) {
            const dedupeKey = `${entryVa}:${sym.name}`;
            const slotKeyStr = targetGot.toString();
            if (!existingPltStubs.has(dedupeKey) && (range.pltSec || !resolvedSlots.has(slotKeyStr))) {
              if (symbolBudget && typeof symbolBudget.take === 'function' && !symbolBudget.take(1)) break;
              existingPltStubs.add(dedupeKey);
              resolvedSlots.add(slotKeyStr);
              image.symbols.push({
                name: sym.name,
                address: entryVa,
                size: BigInt(stubSize),
                kind: 'stub',
                stub: true,
                binding: sym.binding ?? 'global',
                defined: true,
                sectionIndex: null,
                source: 'elf-plt-structure',
                symbolIndex: sym.index,
                gotAddress: rel.gotSlot,
                version: sym.version ?? null,
                versionLibrary: sym.versionLibrary ?? null,
                addressDomain: 'virtual',
              });
            }
          }
          p = jmpOff + 6;
          continue;
        }
      }
      p += 1;
    }
  }
}

function parseDynamicSymbols(r, image, bits, symtabVa, syment, count, stringAt, tags, versions = new Map(), budget = null) {
  const ent = toSafeNumber(syment);
  if (ent == null || ent <= 0) return [];
  const requested = count * ent;
  const span = Number.isSafeInteger(requested) ? mappedELFFileSpanForVa(image, symtabVa, requested) : null;
  if (!span) { markDynamicPartial(image, 'DT_SYMTAB records cross a file-backed PT_LOAD boundary'); return []; }
  const off = span.start;
  const max = count;
  if (budget && !budget.claimInput(max * ent, 'DT_SYMTAB')) return [];
  const out = [];
  for (let i = 0; i < max; i++) {
    if (budget && !budget.step(1, 'DT_SYMTAB decode')) break;
    const p = off + i * ent;
    let nameOff, info, other, shndx, value, size;
    if (bits === 64) {
      if (p + 24 > r.length) break;
      nameOff = r.u32(p); info = r.u8(p + 4); other = r.u8(p + 5); shndx = r.u16(p + 6);
      value = r.u64(p + 8); size = r.u64(p + 16);
    } else {
      if (p + 16 > r.length) break;
      nameOff = r.u32(p); value = BigInt(r.u32(p + 4)); size = BigInt(r.u32(p + 8));
      info = r.u8(p + 12); other = r.u8(p + 13); shndx = r.u16(p + 14);
    }
    if (budget && !budget.claimOutput(1, 224, 'DT_SYMTAB symbols')) break;
    const name = stringAt(BigInt(nameOff), { allowZeroOffset: i === 0 }) ?? '';
    const bind = info >>> 4;
    const type = info & 0xf;
    const sectionIdentity = resolveDynamicSectionIndex(r, image, tags, i, shndx);
    const defined = sectionIdentity.known ? sectionIdentity.index !== SHN_UNDEF : null;
    const common = sectionIdentity.known
      && sectionIdentity.source === 'st_shndx'
      && sectionIdentity.index === SHN_COMMON;
    const unallocatedOrUndefined = common || defined === false;
    if (!sectionIdentity.known) markDynamicPartial(image, `dynamic symbol ${i} has unresolved section identity (${sectionIdentity.reason})`);
    // STB_GNU_UNIQUE (10) is a process-wide unique global binding (GNU ELF
    // ABI): it must stay in the export/linkage truth, not be lumped into an
    // anonymous `bind-N` bucket (#5844).
    const binding = bind === 0 ? 'local' : bind === 1 ? 'global' : bind === 2 ? 'weak' : bind === STB_GNU_UNIQUE ? 'gnu-unique' : `bind-${bind}`;
    const kind = dynamicSymbolKind(type);
    // REG-ELF-STT-FILE (tests/issue-8096-elf-unmapped-relocation-target.mjs):
    // even malformed global DT_SYMTAB file records cannot name a VA or import.
    const file = kind === 'file';
    const ver = versions.get(i) || null;
    const ifunc = type === STT_GNU_IFUNC && defined === true && !common;
    const riscvVariantCcFlag = Number(image?.metadata?.machine) === 243 && (other & 0x80) !== 0;
    const riscvVariantCc = riscvVariantCcFlag && type === 2;
    const aarch64VariantPcsFlag = Number(image?.metadata?.machine) === 183 && (other & 0x80) !== 0;
    const aarch64VariantPcs = aarch64VariantPcsFlag && type === 2;
    // STT_TLS: a defined TLS symbol's st_value is its TLS offset, not a
    // virtual address (ELF gABI). Keep it out of the VA domain and
    // image.exports as a canonical address (#5843).
    const tls = type === 6;
    const isArm32 = Number(image?.metadata?.machine) === 40 || image?.arch === 'arm';
    const isThumb = isArm32 && (type === 2 || type === STT_GNU_IFUNC) && (value & 1n) === 1n;
    const effectiveValue = isThumb ? (value & ~1n) : value;
    const sym = { name, address: tls || file ? null : unallocatedOrUndefined ? 0n : sectionIdentity.known ? effectiveValue : null, originalValue: value, isThumb, size, kind, binding, defined, sectionIndex: sectionIdentity.known ? sectionIdentity.index : null, visibility: other & 3, stOther: other, processorSpecificOther: other & ~3, riscvVariantCcFlag, riscvVariantCc, aarch64VariantPcsFlag, aarch64VariantPcs, callingConvention: aarch64VariantPcs ? 'aarch64-variant-pcs' : riscvVariantCc ? 'riscv-vector-variant' : null, source: 'PT_DYNAMIC', index: i, tableIndex: -1, versionIndex: ver?.index ?? null, version: ver?.name ?? null, versionHidden: ver?.hidden ?? false, versionLibrary: ver?.library ?? null, ...(tls ? { tlsOffset: value } : {}), ...(common ? { commonAlignment: value, commonSize: size, allocation: 'common-unallocated' } : {}), addressDomain: file ? 'file' : tls ? 'tls-offset' : common ? 'common-unallocated' : 'virtual', ...(ifunc ? { resolverAddress:effectiveValue, resolution:'runtime-resolver' } : {}) };
    out.push(sym);
    if (!name) continue;
    image.symbols.push(sym);
    if (file) continue;
    const externallyVisible = bind === 1 || bind === 2 || bind === STB_GNU_UNIQUE;
    if (defined === false && externallyVisible) {
      if (budget && !budget.claimOutput(1, 160, 'PT_DYNAMIC imports')) break;
      image.imports.push({ name, library: null, ordinal: null, weak: bind === 2, version: ver?.name ?? null, versionLibrary: ver?.library ?? null, versionIndex: ver?.index ?? null, symbolIndex: i, source: 'PT_DYNAMIC', sites: [] });
    }
    if (defined === true && !common && externallyVisible && (sym.visibility === 0 || sym.visibility === 3)) {
      if (budget && !budget.claimOutput(1, 144, 'PT_DYNAMIC exports')) break;
      // TLS exports keep their name/visibility fact but never mint a VA (#5843).
      image.exports.push(tls
        ? { name, address: null, kind, tlsOffset: value, version: ver?.name ?? null, versionIndex: ver?.index ?? null, symbolIndex: i, source: 'PT_DYNAMIC' }
        : { name, address: effectiveValue, kind, version: ver?.name ?? null, versionIndex: ver?.index ?? null, symbolIndex: i, source: 'PT_DYNAMIC' });
    }
    if (defined === true && !common && (type === 2 || type === STT_GNU_IFUNC) && effectiveValue !== 0n) {
      if (budget && !budget.claimOutput(1, 128, 'PT_DYNAMIC function seeds')) break;
      const owner = (() => {
        const start=effectiveValue, extent=size||0n;
        const section=typeof image.sectionAt==='function'?image.sectionAt(start):null;
        if(section?.perms?.execute && (extent===0n || extent<=section.address+section.size-start))return section;
        const segment=typeof image.segmentAt==='function'?image.segmentAt(start):null;
        if(segment?.perms?.execute && (extent===0n || extent<=segment.address+segment.size-start))return segment;
        return null;
      })();
      if (owner) {
        const alignmentRejection = elfInstructionStartAlignmentRejection(image, effectiveValue);
        if (alignmentRejection) {
          markDynamicPartial(image, `ignored PT_DYNAMIC ${type === STT_GNU_IFUNC ? 'STT_GNU_IFUNC resolver' : 'STT_FUNC'} ${name}: ${alignmentRejection}`);
          continue;
        }
        const startRejection = elfExactFunctionStartRejection(image, effectiveValue);
        if (startRejection) {
          markDynamicPartial(image, `ignored PT_DYNAMIC ${type === STT_GNU_IFUNC ? 'STT_GNU_IFUNC resolver' : 'STT_FUNC'} ${name}: ${startRejection}`);
          continue;
        }
        const extentRejection = elfFunctionExtentRejection(image, effectiveValue, size);
        if (extentRejection) markDynamicPartial(image, `PT_DYNAMIC ${type === STT_GNU_IFUNC ? 'STT_GNU_IFUNC resolver' : 'STT_FUNC'} ${name}: ${extentRejection}`);
        image.functions.push(functionSeed(effectiveValue, {
          size: extentRejection ? null : (size || null),
          name: type === STT_GNU_IFUNC ? `${name}$resolver` : name,
          source: type === STT_GNU_IFUNC ? 'ifunc-resolver' : 'symbol',
          confidence: 0.995,
          exactFunctionStart: true,
          functionStartEvidence: (type === STT_GNU_IFUNC
            ? 'ELF PT_DYNAMIC STT_GNU_IFUNC resolver in validated executable mapping and extent'
            : 'ELF PT_DYNAMIC STT_FUNC in validated executable mapping and extent')
            + (extentRejection ? '; published st_size is not file-backed and is not retained as extent authority' : ''),
          // #6061: the section-backed symbol parser propagates the RISC-V
          // variant-cc calling-convention evidence into function seeds; the
          // PT_DYNAMIC path must mint identical evidence for the same byte.
          callingConvention: aarch64VariantPcs ? 'aarch64-variant-pcs' : riscvVariantCc ? 'riscv-vector-variant' : null,
          abiMetadata: aarch64VariantPcs ? { aarch64VariantPcs: true, stOther: other } : riscvVariantCc ? { riscvVariantCc: true, stOther: other } : null,
        }));
        if (riscvVariantCc) {
          if (!Array.isArray(image.metadata.riscvVariantCcFunctions)) image.metadata.riscvVariantCcFunctions = [];
          image.metadata.riscvVariantCcFunctions.push({ name, address: effectiveValue, symbolIndex: i, tableIndex: -1, stOther: other, callingConvention: 'riscv-vector-variant' });
        }
        if (aarch64VariantPcs) {
          if (!Array.isArray(image.metadata.aarch64VariantPcsFunctions)) image.metadata.aarch64VariantPcsFunctions = [];
          image.metadata.aarch64VariantPcsFunctions.push({ name, address: value, symbolIndex: i, tableIndex: -1, stOther: other, callingConvention: 'aarch64-variant-pcs' });
        }
      }
      else markDynamicPartial(image, `ignored PT_DYNAMIC ${type === STT_GNU_IFUNC ? 'STT_GNU_IFUNC resolver' : 'STT_FUNC'} ${name} outside executable mapping/extent`);
    }
  }
  return out;
}

export function applyVersionMetadata(image, versions, budget = null) {
  if (!versions?.size || budget?.stopped) return;
  const importByIndex = new Map();
  const exportByIndex = new Map();
  const keyOf = (tableIndex, symbolIndex) => `${tableIndex ?? ''}:${symbolIndex}`;
  for (const imp of image.imports || []) {
    if (imp.symbolIndex == null) continue;
    if (budget && (!budget.step(1, 'version import index') || !budget.claimOutput(1, 48, 'version import index'))) return;
    const key = keyOf(imp.tableIndex, imp.symbolIndex);
    if (!importByIndex.has(key)) importByIndex.set(key, imp);
    if ((imp.tableIndex == null || imp.tableIndex === -1) && !importByIndex.has(String(imp.symbolIndex))) {
      importByIndex.set(String(imp.symbolIndex), imp);
    }
  }
  for (const ex of image.exports || []) {
    if (ex.symbolIndex == null) continue;
    if (budget && (!budget.step(1, 'version export index') || !budget.claimOutput(1, 48, 'version export index'))) return;
    const key = keyOf(ex.tableIndex, ex.symbolIndex);
    if (!exportByIndex.has(key)) exportByIndex.set(key, ex);
    if ((ex.tableIndex == null || ex.tableIndex === -1) && !exportByIndex.has(String(ex.symbolIndex))) {
      exportByIndex.set(String(ex.symbolIndex), ex);
    }
  }
  for (const sym of image.symbols || []) {
    if (budget && !budget.step(1, 'version metadata apply')) return;
    if (sym.source !== 'dynsym' && sym.source !== 'PT_DYNAMIC') continue;
    const ver = versions.get(sym.index);
    if (!ver) continue;
    sym.versionIndex = ver.index; sym.version = ver.name; sym.versionHidden = ver.hidden; sym.versionLibrary = ver.library;
    if (sym.defined === false && sym.name) {
      const imp = importByIndex.get(keyOf(sym.tableIndex, sym.index)) || ((sym.tableIndex == null || sym.tableIndex === -1) ? importByIndex.get(String(sym.index)) : null);
      if (imp && imp.name === sym.name && imp.version == null) { imp.version = ver.name; imp.versionLibrary = ver.library; imp.versionIndex = ver.index; }
    } else if (sym.defined === true && sym.name) {
      const ex = exportByIndex.get(keyOf(sym.tableIndex, sym.index)) || ((sym.tableIndex == null || sym.tableIndex === -1) ? exportByIndex.get(String(sym.index)) : null);
      if (ex && ex.name === sym.name && ex.address === sym.address && ex.version == null) { ex.version = ver.name; ex.versionIndex = ver.index; }
    }
  }
}

function collectDynamicRelocations(r, tags, image, bits, budget) {
  const out = [];
  // Dynamic tags can alias the exact same physical relocation table.
  // Deduplicate only physical record identity; equal contents at distinct
  // records must survive because ELF relocation composition is ordered.
  const seenPhysicalRecords = new Set();
  const one = (tag) => tags.get(tag)?.[0] ?? null;
  const addTable = (va, size, ent, rela, source) => {
    if (budget.stopped || va == null || size == null || size <= 0n) return false;
    const n = toSafeNumber(size);
    const standard = BigInt(bits === 64 ? (rela ? 24 : 16) : (rela ? 12 : 8));
    const requested = ent ?? standard;
    if (requested !== standard) { markDynamicPartial(image, `${source} entry size ${requested} does not match the supported ${standard}-byte ${rela ? 'Rela' : 'Rel'} layout`); return false; }
    const e = toSafeNumber(requested);
    const span = n == null ? null : mappedELFFileSpanForVa(image, va, n);
    if (!span || e == null || e <= 0) { markDynamicPartial(image, `${source} table crosses a file-backed PT_LOAD boundary`); return false; }
    const off = span.start;
    if (!budget.claimInput(n, source)) return false;
    if (n % e !== 0) {
      markDynamicPartial(image, `${source} size ${n} is not a multiple of entry size ${e}`);
    }
    const count = Math.floor(n / e);
    let completed = true;
    for (let i = 0; i < count; i++) {
      if (budget.stopped || !budget.step()) { completed = false; break; }
      const q = off + i * e;
      let address, addend = null, symIndex, type;
      if (bits === 64) {
        address = r.u64(q); const info = r.u64(q + 8); symIndex = Number(info >> 32n); type = Number(info & 0xffffffffn);
        if (rela) addend = r.i64(q + 16);
      } else {
        address = BigInt(r.u32(q)); const raw = r.u32(q + 4); symIndex = raw >>> 8; type = raw & 0xff;
        if (rela) addend = BigInt(r.i32(q + 8));
      }
      const physicalKey = `${q}:${e}:${rela ? 'rela' : 'rel'}`;
      if (seenPhysicalRecords.has(physicalKey)) continue;
      seenPhysicalRecords.add(physicalKey);
      if (!budget.push(out, {
        address, symIndex, type, addend, source,
        recordIndex: i,
        recordFileOffset: BigInt(q),
        recordEncoding: rela ? 'RELA' : 'REL',
      }, source)) { completed = false; break; }
    }
    return completed && !budget.stopped;
  };

  let jmprelDecodeComplete = false;
  const jmprel = one(DT_JMPREL), pltsz = one(DT_PLTRELSZ), pltrel = one(DT_PLTREL);
  if (!budget.stopped && jmprel != null && pltsz != null) {
    if (pltrel === DT_RELA) jmprelDecodeComplete = addTable(jmprel, pltsz, one(DT_RELAENT), true, 'PT_DYNAMIC-JMPREL-RELA');
    else if (pltrel === DT_REL) jmprelDecodeComplete = addTable(jmprel, pltsz, one(DT_RELENT), false, 'PT_DYNAMIC-JMPREL-REL');
    else markDynamicPartial(image, `DT_PLTREL has unsupported value ${pltrel == null ? '<missing>' : pltrel}; JMPREL was not decoded`);
  }
  if (!budget.stopped) addTable(one(DT_RELA), one(DT_RELASZ), one(DT_RELAENT), true, 'PT_DYNAMIC-RELA');
  if (!budget.stopped) addTable(one(DT_REL), one(DT_RELSZ), one(DT_RELENT), false, 'PT_DYNAMIC-REL');
  // JMPREL is decoded first so a relocation budget keeps import (PLT) records,
  // but the published order stays the ELF composition order: DT_RELA, DT_REL,
  // then DT_JMPREL. The sort is stable, so record order inside a table holds.
  const tableRank = (source) => (source === 'PT_DYNAMIC-RELA' ? 0 : source === 'PT_DYNAMIC-REL' ? 1 : 2);
  out.sort((left, right) => tableRank(left.source) - tableRank(right.source));
  return { relocs: out, jmprelDecodeComplete };
}

const EM_RISCV = 243;
const R_RISCV_JUMP_SLOT = 5;
const DT_RISCV_VARIANT_CC = 0x70000001n;

function checkRiscvVariantCcTag(image, tags, relocs, symbols) {
  if (Number(image?.metadata?.machine) !== EM_RISCV) return;
  const hasVariantCcTag = (tags?.get(DT_RISCV_VARIANT_CC) || []).length > 0;
  if (hasVariantCcTag) {
    image.metadata.riscvVariantCcTagPresent = true;
    return;
  }
  const byIndex = new Map((symbols || []).map((s) => [s.index, s]));
  const missing = (relocs || []).some((rel) =>
    Number(rel?.type) === R_RISCV_JUMP_SLOT && byIndex.get(rel.symIndex)?.riscvVariantCcFlag === true);
  if (missing) markDynamicPartial(image, 'RISC-V variant-cc JUMP_SLOT requires DT_RISCV_VARIANT_CC');
}

function attachDynamicRelocations(image, relocs, symbols, symtabInfo = null) {  const byIndex = new Map((symbols || []).map((s) => [s.index, s]));
  const hasSymtab = symtabInfo ? symtabInfo.hasSymtab : true;
  const symbolCount = symtabInfo ? symtabInfo.symbolCount : null;
  const importKey = (name, version, library) => [name || '', version || '', library || ''].join('\0');
  const importByName = new Map(image.imports.filter((x) => x.name).map((x) => [importKey(x.name, x.version, x.versionLibrary), x]));
  for (const rel of relocs) {
    const owner = image.segmentAt(rel.address);
    if (!owner) { markDynamicPartial(image, `${rel.source} relocation target is outside every loaded PT_LOAD memory span`); continue; }
    if (rel.symIndex != null && rel.symIndex !== 0) {
      if (!hasSymtab) { markDynamicPartial(image, `${rel.source} relocation references symbol index ${rel.symIndex} without DT_SYMTAB`); continue; }
      if (rel.symIndex < 0 || (symbolCount != null && rel.symIndex >= symbolCount)) { markDynamicPartial(image, `${rel.source} relocation symbol index ${rel.symIndex} is out of range (symbol count ${symbolCount})`); continue; }
    }
    // RELR carries no machine relocation type; its implicit relative relocation
    // remains governed by the RELR decoder/mapping checks rather than this
    // type-width table. Explicit REL/RELA-style records must have known width
    // on recognized machines.
    // REG-ELF-STT-FILE (issue-8096): STN_UNDEF never references slot zero.
    const sym = rel.symIndex === 0 ? null : byIndex.get(rel.symIndex) || null;
    // REG-ELF-STT-FILE: a malformed JUMP_SLOT must not synthesize an
    // import for a filename (tests/issue-8096-elf-unmapped-relocation-target.mjs).
    if (sym?.kind === 'file') {
      markDynamicPartial(image, `${rel.source} relocation references STT_FILE symbol ${rel.symIndex}`);
      continue;
    }
    let width = rel.type == null
      ? (rel.relative === true || rel.source === 'PT_DYNAMIC-RELR' ? BigInt(image.bits === 64 ? 8 : 4) : undefined)
      : relocationFieldWidth(Number(image.metadata.machine), rel.type, image.bits);
    if (width === null && Number(image.metadata.machine) === 183 && image.bits === 64 && rel.type === 1024 && rel.symIndex !== 0 && typeof sym?.size === 'bigint' && sym.size > 0n) {
      width = sym.size;
    }
    if (width === null) { markDynamicPartial(image, `${rel.source} relocation type ${rel.type} has no supported target-field width for machine ${image.metadata.machine}`); continue; }
    if (typeof width === 'bigint' && width > 0n && rel.address + width > owner.address + owner.size) { markDynamicPartial(image, `${rel.source} relocation target field crosses the end of its loaded PT_LOAD memory span`); continue; }
    const item = {
      address: rel.address,
      fileOffset: image.addressToOffset(rel.address),
      type: rel.type,
      symbol: sym?.name || null,
      symbolIndex: rel.symIndex,
      addend: rel.addend,
      section: null,
      source: rel.source,
      recordIndex: rel.recordIndex ?? null,
      recordFileOffset: rel.recordFileOffset ?? null,
      recordEncoding: rel.recordEncoding ?? null,
      ...dynamicRelocationResolutionMetadata(image, rel, sym),
    };
    image.relocations.push(item);
    if (sym?.defined === false && sym.name) {
      const key = importKey(sym.name, sym.version, sym.versionLibrary);
      let imp = importByName.get(key);
      if (!imp) {
        imp = { name: sym.name, library: null, ordinal: null, weak: sym.binding === 'weak', version: sym.version ?? null, versionLibrary: sym.versionLibrary ?? null, versionIndex: sym.versionIndex ?? null, symbolIndex: sym.index, source: 'PT_DYNAMIC', sites: [] };
        image.imports.push(imp); importByName.set(key, imp);
      }
      imp.sites.push({
        address: rel.address,
        offset: item.fileOffset,
        kind: 'relocation',
        type: rel.type,
        addend: rel.addend,
        source: rel.source,
        recordIndex: rel.recordIndex ?? null,
        recordFileOffset: rel.recordFileOffset ?? null,
        recordEncoding: rel.recordEncoding ?? null,
      });
    }
  }
}

function dynamicSymbolsFromImage(image, limit = Number.MAX_SAFE_INTEGER) {
  const out = [];
  for (const s of image.symbols) {
    if (s.source !== 'dynsym' && s.source !== 'PT_DYNAMIC') continue;
    if (out.length >= limit) break;
    if (s.index == null) s.index = out.length;
    out.push(s);
  }
  return out;
}

export function dynamicSymbolFileCapacity(r, image, tags, symtabVa, syment) {
  const range=mappedELFFileRangeForVa(image,symtabVa),ent=toSafeNumber(syment);if(!range||ent==null||ent<=0)return 0;
  let end=range.end;
  const pointerTags=[4n,5n,7n,17n,23n,DT_SYMTAB_SHNDX,36n,0x6000000fn,0x60000011n,0x6ffffef5n,0x6ffffff0n,0x6ffffffcn,0x6ffffffen];
  for(const tag of pointerTags)for(const va of tags.get(tag)||[]){if(va===symtabVa)continue;const candidate=mappedELFFileRangeForVa(image,va);if(candidate&&candidate.segment===range.segment&&candidate.start>range.start&&candidate.start<end)end=candidate.start;}
  return Math.max(0,Math.floor((end-range.start)/ent));
}

function symbolCountFromHash(r, hashVa, image) {
  if(hashVa==null)return 0;
  const range=mappedELFFileRangeForVa(image,hashVa);
  const end=range ? Math.min(range.end,r.length) : 0;
  if(!range||range.start+8>end){markDynamicPartial(image,'DT_HASH header is not fully file-backed');return 0;}
  const nbucket=r.u32(range.start),nchain=r.u32(range.start+4);if(!nchain||nchain>10_000_000)return 0;
  const bytes=8n+BigInt(nbucket+nchain)*4n;if(bytes>BigInt(end-range.start)){markDynamicPartial(image,'DT_HASH table crosses a file-backed PT_LOAD boundary');return 0;}return nchain;
}

function symbolCountFromGnuHash(r, hashVa, image, bits, { signal = null, onMalformed = null, onEmptyBuckets = null } = {}) {
  if(hashVa==null)return 0;
  const cancelled=()=>signal?.aborted===true;
  const range=mappedELFFileRangeForVa(image,hashVa);
  const end=range ? Math.min(range.end,r.length) : 0;
  if(!range||range.start+16>end){markDynamicPartial(image,'DT_GNU_HASH header is not fully file-backed');onMalformed?.();return 0;}
  const off=range.start;
  const nbuckets=r.u32(off),symOffset=r.u32(off+4),bloomSize=r.u32(off+8);
  const bloomSizeBig=BigInt(bloomSize);
  if(!bloomSize||(bloomSizeBig&(bloomSizeBig-1n))!==0n){markDynamicPartial(image,`DT_GNU_HASH bloom_size ${bloomSize} is not a non-zero power of two`);onMalformed?.();return 0;}
  if(!nbuckets||nbuckets>10_000_000||bloomSize>10_000_000){markDynamicPartial(image,`DT_GNU_HASH header has invalid nbuckets=${nbuckets} or bloom_size=${bloomSize}`);onMalformed?.();return 0;}const word=bits===64?8:4;
  const bucketsOff=off+16+bloomSize*word,chainsOff=bucketsOff+nbuckets*4;if(!Number.isSafeInteger(bucketsOff)||!Number.isSafeInteger(chainsOff)||chainsOff>end){markDynamicPartial(image,'DT_GNU_HASH header/buckets cross a file-backed PT_LOAD boundary');onMalformed?.();return 0;}
  let max=null,malformedBucket=false,chainCapacity=Math.max(0,Math.floor((end-chainsOff)/4)),remainingSteps=Math.min(10_000_000,chainCapacity);
  for(let i=0;i<nbuckets;i++){if(cancelled()){markDynamicPartial(image,'DT_GNU_HASH traversal was cancelled');onMalformed?.();return 0;}const bucket=r.u32(bucketsOff+i*4);if(!bucket)continue;if(bucket<symOffset){malformedBucket=true;continue;}let idx=bucket,p=chainsOff+(idx-symOffset)*4;for(;p+4<=end;idx++,p+=4){if(cancelled()){markDynamicPartial(image,'DT_GNU_HASH traversal was cancelled');onMalformed?.();return 0;}if(--remainingSteps<0){markDynamicPartial(image,'GNU hash chain traversal exceeded the global budget');onMalformed?.();return 0;}const chain=r.u32(p);if(max==null||idx>max)max=idx;if(chain&1)break;}if(p+4>end){markDynamicPartial(image,'DT_GNU_HASH chain crosses a file-backed PT_LOAD boundary');onMalformed?.();return 0;}}
  if(malformedBucket){markDynamicPartial(image,'DT_GNU_HASH bucket points below symoffset; malformed table cannot ground exact symbol-count evidence');onMalformed?.();return 0;}
  if(max==null)onEmptyBuckets?.();
  return max==null?symOffset:max+1;
}

export function dynamicSymbolKind(type) {
  return type === 2 ? 'function' : type === 1 ? 'object' : type === 3 ? 'section' : type === 4 ? 'file' : type === 6 ? 'tls' : type === STT_GNU_IFUNC ? 'indirect-function' : `type-${type}`;
}

export function resolveDynamicSectionIndex(r, image, tags, symbolIndex, rawIndex) {
  if (rawIndex !== SHN_XINDEX) {
    if (rawIndex === SHN_UNDEF || rawIndex === SHN_ABS || rawIndex === SHN_COMMON) return { known:true, index:rawIndex, source:'st_shndx' };
    if (rawIndex > 0 && rawIndex < SHN_LORESERVE) {
      if (dynamicSectionTableAdmits(image, rawIndex)) return { known:true, index:rawIndex, source:'st_shndx' };
      return { known:false, index:null, source:'st_shndx', reason:`out-of-range-section-index-${rawIndex}` };
    }
    return { known:false, index:null, source:'st_shndx', reason:`unsupported-reserved-${rawIndex}` };
  }
  const tableVa = tags.get(DT_SYMTAB_SHNDX)?.[0] ?? null;
  if (tableVa == null) return { known:false, index:null, source:'DT_SYMTAB_SHNDX', reason:'missing-companion' };
  const range = mappedELFFileRangeForVa(image, tableVa);
  const byteOffset = symbolIndex * 4;
  if (!range || !Number.isSafeInteger(byteOffset) || byteOffset < 0 || range.start + byteOffset + 4 > range.end || range.start + byteOffset + 4 > r.length) return { known:false, index:null, source:'DT_SYMTAB_SHNDX', reason:'truncated-companion' };
  const candidate = r.u32(range.start + byteOffset);
  // SHN_XINDEX stores the *actual* 32-bit section index. Unlike the direct
  // 16-bit st_shndx field, an actual index may legitimately be >=
  // SHN_LORESERVE when the ELF has an extended section table (#4197).
  if (candidate === SHN_UNDEF) return { known:true, index:candidate, source:'DT_SYMTAB_SHNDX' };
  if ((candidate === SHN_ABS || candidate === SHN_COMMON) && dynamicSectionTableIsGenuinelySectionless(image)) {
    return { known:true, index:candidate, source:'DT_SYMTAB_SHNDX' };
  }
  if (candidate > 0 && dynamicSectionTableAdmits(image, candidate, { requireActualSection: true })) {
    return { known:true, index:candidate, source:'DT_SYMTAB_SHNDX' };
  }
  return { known:false, index:null, source:'DT_SYMTAB_SHNDX', reason:`out-of-range-section-index-${candidate}` };
}

function dynamicSectionTableAdmits(image, index, { requireActualSection = false } = {}) {
  const sections = image?.sections;
  const table = image?.metadata?.elfSectionTableAuthority;
  if (table?.declared === true && table?.valid !== true) return false;
  if (Array.isArray(sections) && sections.length > 0) {
    return sections.some((section) => section?.index === index);
  }
  if (requireActualSection) {
    // Legacy sectionless PT_DYNAMIC policy permits normal-range section
    // identities even without section headers; extended/reserved identities
    // require an actual section entry.
    return dynamicSectionTableIsGenuinelySectionless(image) && index < SHN_LORESERVE;
  }
  return dynamicSectionTableIsGenuinelySectionless(image);
}

function dynamicSectionTableIsGenuinelySectionless(image) {
  const sections = image?.sections;
  const table = image?.metadata?.elfSectionTableAuthority;
  if (table?.declared === true) return false;
  if (table?.declared === false) return true;
  return !Array.isArray(sections) || sections.length === 0;
}

export function symbolCountFromSymtabSize(sizeValue, symtabVa, syment, image) {
  if (sizeValue == null) return 0;
  if (syment <= 0n || sizeValue <= 0n || sizeValue % syment !== 0n) {
    markDynamicPartial(image, `DT_SYMTABSZ ${sizeValue} is not a positive multiple of DT_SYMENT ${syment}`);
    return 0;
  }
  const countBig = sizeValue / syment;
  if (countBig > 10_000_000n) { markDynamicPartial(image, `DT_SYMTABSZ declares too many symbols (${countBig})`); return 0; }
  const bytes = toSafeNumber(sizeValue);
  if (bytes == null || !mappedELFFileSpanForVa(image, symtabVa, bytes)) { markDynamicPartial(image, 'DT_SYMTABSZ crosses a file-backed PT_LOAD boundary'); return 0; }
  return Number(countBig);
}

function isIRelativeRelocation(machine, type) {
  return (machine === 3 && type === 42) || (machine === 62 && type === 37) || (machine === 183 && type === 1032) || (machine === 243 && type === 58);
}

export function dynamicRelocationResolutionMetadata(image, rel, sym) {
  if (sym?.kind === 'indirect-function') return { requiresRuntimeResolution:true, resolverAddress:sym.resolverAddress ?? sym.address ?? null, resolution:'ifunc-resolver-return' };
  const machine = Number(image?.metadata?.machine);
  if (rel?.symIndex === 0 && isIRelativeRelocation(machine, Number(rel?.type))) return { requiresRuntimeResolution:true, resolverAddend:rel.addend ?? null, resolution:'irelative-resolver' };
  return {};
}

function symbolCountFromRelocations(relocs) {
  let max = -1;
  for (const r of relocs) if (r.symIndex > max) max = r.symIndex;
  return max >= 0 ? max + 1 : 0;
}

function symbolCountFromLayout(symtab, strtab, syment, image, r) {
  if (strtab == null || strtab <= symtab || syment <= 0n) return 0;
  const delta = strtab - symtab;
  if (delta % syment !== 0n) return 0;
  const n = delta / syment;
  if (n <= 0n || n > 1_000_000n) return 0;
  const symRange=mappedELFFileRangeForVa(image,symtab),strRange=mappedELFFileRangeForVa(image,strtab);
  const symOff=symRange?.start??null,strOff=strRange?.start??null;
  if(symOff==null||strOff==null||symRange.segment!==strRange.segment||strOff<=symOff||strOff>symRange.end)return 0;
  if(BigInt(strOff-symOff)!==delta)return 0;
  return Number(n);
}

function markExtendedPartial(image, message) {
  image.metadata.programDynamicPartial = true;
  const list = image.metadata.programDynamicDiagnostics ||= [];
  if (!list.includes(message)) list.push(message);
  image.warnings.push('PT_DYNAMIC: ' + message);
}

function markDynamicPartial(image, message) {
  image.metadata.programDynamicPartial = true;
  const diagnostics = image.metadata.programDynamicDiagnostics ||= [];
  if (!diagnostics.includes(message)) diagnostics.push(message);
  image.warnings.push(`PT_DYNAMIC: ${message}`);
}

function vaToOffset(image, va) {
  return mappedELFFileRangeForVa(image,va)?.start ?? null;
}
function toSafeNumber(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}
