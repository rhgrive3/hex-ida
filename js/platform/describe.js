import { isELFStringMetadata } from '../binary/region-lookup.js';
import { cxxRuntimeSlots } from '../binary/cxx-runtime-slots.js';
import { relocatedPointerSlots } from '../binary/elf-relocation-target.js';
import { architectureCapability } from '../architecture/index.js';
import { sectionHasMappedAddress } from '../binary/audit.js';
import { DEPLOYED_CAPSTONE_SUPPORT } from './capstone-capability.js';
import { supportDisplayForTruth, supportTruthForImage } from './support-capability.js';

function displayFormat(image) {
  if (image.format === 'elf') return `ELF ${image.bits || '?'}-bit`;
  if (image.format === 'pe') return image.bits === 64 ? 'PE32+' : 'PE32';
  if (image.format === 'macho') return `Mach-O ${image.bits || '?'}-bit`;
  if (image.format === 'wasm') return 'WebAssembly';
  if (image.format === 'dex') return 'DEX';
  if (image.format === 'cil') return 'CIL (.NET)';
  if (image.format === 'jvm') return 'JVM Class';
  return String(image.format || 'Raw binary');
}

function regionFrom(item, id, kind, image = null) {
  const stringMetadata = kind === 'section' && isELFStringMetadata(image, item);
  const stringFlag = !stringMetadata && image?.format === 'elf' && (BigInt(item.flags ?? 0) & 0x20n) !== 0n; // SHF_STRINGS
  const fileSize = BigInt(item.fileSize ?? item.size ?? 0);
  const declaredSize = BigInt(item.size ?? fileSize);
  const fileOffset = BigInt(item.fileOffset ?? 0);
  // REG-ELF-PROGRAM-STRINGS: PT_INTERP may occupy only part of .rodata.
  // Keep the section navigable and pass its overlapping ranges to the scan.
  const ranges = image?.metadata?.elfStringMetadataRanges;
  const hasLoaderBytes = ranges?.some(r => r.start < fileOffset + fileSize && r.end > fileOffset);
  const section = kind === 'section' ? item.name || '' : null;
  return {
    id,
    kind,
    name: item.name || (kind === 'segment' ? `Segment ${id}` : `Section ${id}`),
    segment: item.segment || (kind === 'segment' ? item.name || null : null),
    section,
    fileOffset,
    vmAddr: BigInt(item.address ?? 0),
    size: fileSize,
    declaredSize,
    exec: !!item.perms?.execute && (kind !== 'section' || sectionHasMappedAddress(item)),
    write: !!item.perms?.write,
    read: !!item.perms?.read,
    zerofill: fileSize === 0n && declaredSize > 0n,
    truncated: false,
    ...(stringMetadata ? { stringMetadata: true } : {}),
    ...(hasLoaderBytes ? { stringMetadataRanges: ranges } : {}),
    cstrings: !stringMetadata && (stringFlag || /cstring|string|strtab|rdata|rodata/i.test(item.name || '')),
  };
}

export function regionsForImage(image, prefix = 'p0_') {
  const sections = image.sections || [];
  const usefulSections = sections.filter((s) => BigInt(s.fileSize ?? s.size ?? 0) > 0n || BigInt(s.size ?? 0n) > 0n);
  const segments = image.segments || [];

  if (!usefulSections.length) {
    const stringRanges = image.metadata?.elfStringMetadataRanges;
    return segments.map((item, index) => {
      const region = regionFrom(item, `${prefix}s${index}`, 'segment');
      return stringRanges ? { ...region, stringMetadataRanges: stringRanges } : region;
    });
  }

  const regions = usefulSections.map((item, index) => regionFrom(item, `${prefix}s${index}`, 'section', image));
  const mappedExecSections = usefulSections.filter((s) => sectionHasMappedAddress(s));

  let extraIndex = usefulSections.length;
  for (const seg of segments) {
    if (!seg.perms?.execute) continue;
    const segStart = BigInt(seg.address ?? 0);
    const segSize = BigInt(seg.size ?? seg.fileSize ?? 0);
    if (segSize <= 0n) continue;
    const segEnd = segStart + segSize;

    const coveredSpans = [];
    for (const sec of mappedExecSections) {
      const secStart = BigInt(sec.address ?? 0);
      const secSize = BigInt(sec.size ?? sec.fileSize ?? 0);
      if (secSize <= 0n) continue;
      const secEnd = secStart + secSize;
      if (secEnd <= segStart || secStart >= segEnd) continue;
      coveredSpans.push({
        start: secStart > segStart ? secStart : segStart,
        end: secEnd < segEnd ? secEnd : segEnd,
      });
    }

    coveredSpans.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    const merged = [];
    for (const span of coveredSpans) {
      if (!merged.length) {
        merged.push(span);
      } else {
        const last = merged[merged.length - 1];
        if (span.start <= last.end) {
          if (span.end > last.end) last.end = span.end;
        } else {
          merged.push(span);
        }
      }
    }

    let cursor = segStart;
    for (const span of merged) {
      if (span.start > cursor) {
        emitUncovered(cursor, span.start);
      }
      if (span.end > cursor) {
        cursor = span.end;
      }
    }
    if (cursor < segEnd) {
      emitUncovered(cursor, segEnd);
    }

    function emitUncovered(uStart, uEnd) {
      const uSize = uEnd - uStart;
      const offsetDelta = uStart - segStart;
      const fileOffset = BigInt(seg.fileOffset ?? 0) + offsetDelta;
      const segFileSize = BigInt(seg.fileSize ?? seg.size ?? 0);
      const fileSize = offsetDelta < segFileSize
        ? (segFileSize - offsetDelta < uSize ? segFileSize - offsetDelta : uSize)
        : 0n;
      const spanItem = {
        name: seg.name,
        segment: seg.name,
        address: uStart,
        size: uSize,
        fileOffset,
        fileSize,
        perms: seg.perms,
      };
      regions.push(regionFrom(spanItem, `${prefix}s${extraIndex++}`, 'segment', image));
    }
  }

  return regions;
}

export function describeBinaryImage(image, options = {}) {
  const requestedEngine = options.engine || {};
  const engine = {
    ...DEPLOYED_CAPSTONE_SUPPORT,
    ...requestedEngine,
    verified: requestedEngine.verified === true,
  };
  const managedFrontend = image.managedFrontend ?? options.managedFrontend ?? null;
  const capability = architectureCapability(image, engine);
  const support = supportTruthForImage(image, { engine, managedFrontend });
  const supportDisplay = supportDisplayForTruth(support);
  const regions = regionsForImage(image);
  const dataInCode = Array.isArray(image.dataInCode) ? image.dataInCode : [];
  for (const region of regions) {
    if (!region.exec) continue;
    const lo = BigInt(region.vmAddr), hi = lo + BigInt(region.size);
    const exclusions = dataInCode.filter((entry) => entry?.address != null && BigInt(entry.address) < hi && BigInt(entry.address) + BigInt(entry.length || 0) > lo);
    if (exclusions.length) region.dataInCode = exclusions.map((entry) => ({ ...entry }));
  }
  /**
   * @type {{
   *   cpu: string, cpuSub: string, is64: boolean, isArm64: boolean, isArm64e: boolean, isArm64ec: boolean,
   *   textVM: bigint, encrypted: boolean, endian: string, format: string,
   *   capability: typeof capability, support: typeof support, supportDisplay: typeof supportDisplay,
   *   relocations?: typeof image.relocations, relocatedSlots?: ReturnType<typeof relocatedPointerSlots>,
   *   cxxRuntimeSlots?: ReturnType<typeof cxxRuntimeSlots>, descriptor?: typeof productDescriptor
   * }}
   */
  const info = {
    cpu: image.arch || 'unknown',
    cpuSub: image.metadata?.subtypeName || (image.metadata?.subtypeBase == null ? 'all' : String(image.metadata.subtypeBase)),
    is64: image.bits === 64,
    isArm64: image.arch === 'arm64' || image.arch === 'arm64e' || image.arch === 'arm64ec',
    isArm64e: image.arch === 'arm64e',
    isArm64ec: image.arch === 'arm64ec',
    // REG-OBJC-RANGE-BASE (tests/bytesource/objc-range-reader-parity.test.mjs):
    // Mach-O textVM is the __TEXT segment base (0x100000000, matching macho.js),
    // not the first executable section __text (+0x4000). Using __text shifted
    // chained ObjC pointers into __text and caused 65-100% file reads.
    // PE/ELF keep the first executable region address for compatibility.
    textVM: ((image.format === 'macho' ? image.imageBase : null) ?? regions.find((r) => r.exec)?.vmAddr ?? image.imageBase ?? 0n),
    /* Parser evidence is the encryption authority: cryptid != 0 marks an
       encrypted (App Store FairPlay) image. Images without encryption
       metadata keep the legacy plaintext default (#4994). */
    encrypted: image.metadata?.encryption ? image.metadata.encryption.cryptid !== 0 : false,
    endian: image.endian,
    format: image.format,
    capability,
    support,
    supportDisplay,
    ...(Array.isArray(image.relocations) && image.relocations.length ? { relocations: image.relocations } : {}),
  };
  const relocatedSlots = relocatedPointerSlots(image);
  if (relocatedSlots) info.relocatedSlots = relocatedSlots;
  const runtimeSlots = cxxRuntimeSlots(image);
  if (runtimeSlots) info.cxxRuntimeSlots = runtimeSlots;
  const summary = image.summary();
  const formatMetadata = {
    format: image.format,
    arch: image.arch,
    bits: image.bits,
    endian: image.endian,
  };
  if (image.platform != null) formatMetadata.platform = image.platform;
  if (managedFrontend != null) formatMetadata.managedFrontend = managedFrontend;
  if (image.metadata?.encryption != null) formatMetadata.encryption = { ...image.metadata.encryption };
  if (image.abi != null) formatMetadata.abi = image.abi;
  if (image.entrypoint != null) formatMetadata.entrypoint = image.entrypoint;
  if (image.imageBase != null) formatMetadata.imageBase = image.imageBase;
  if (image.metadata?.riscvIsa != null) formatMetadata.riscvIsa = image.metadata.riscvIsa;
  if (image.metadata?.aarch64MappingSymbols != null) formatMetadata.aarch64MappingSymbols = image.metadata.aarch64MappingSymbols;
  const productDescriptor = {
    formatId: image.format || 'raw',
    regions,
    dependencies: [...(image.libraries || [])],
    imports: [...(image.imports || [])],
    exports: [...(image.exports || [])],
    formatMetadata,
    support,
  };
  info.descriptor = productDescriptor;
  const raw = {
    id: 'raw', kind: 'file', name: 'Whole file (raw)', fileOffset: 0n, vmAddr: 0n,
    size: image.fileSize, declaredSize: image.fileSize, exec: false, write: false, read: true,
    zerofill: false, truncated: false,
  };
  return {
    name: options.name || 'binary',
    size: image.fileSize,
    format: displayFormat(image),
    formatId: image.format,
    slices: [{ name: image.arch || 'unknown', offset: image.fileOffset || 0n, size: image.fileSize, info, capability, support, supportDisplay, regions }],
    raw,
    productDescriptor,
    warnings: [...(image.warnings || [])],
    capability,
    support,
    supportDisplay,
    platform: {
      summary,
      sourceBacked: !!image.metadata?.sourceBacked,
      sourceReads: image.metadata?.sourceReads || null,
      metadataKeys: Object.keys(image.metadata || {}).sort(),
    },
  };
}
