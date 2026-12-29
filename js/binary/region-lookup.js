// Address → viewer region lookup shared by navigation code.
//
// ELF non-allocated sections (.debug_*, .comment, .symtab, .strtab ...) have
// sh_addr 0 and no read/write/execute permission. They are listed as regions so
// their bytes can be browsed, but they do not occupy the program's virtual
// address space. A plain `regions.find(contains(addr))` can therefore resolve a
// real code address such as 0x18d0 to `.debug_info` (0..0xb2bb) instead of
// `.text`. Navigation must prefer a mapped region and fall back to an unmapped
// one only when no mapped region covers the address.

// REG-ELF-PROGRAM-STRINGS (tests/reg-ui-unmapped-strings.test.mjs):
// .shstrtab names and even a loaded SHT_STRTAB called ".strings" describe
// the file, not program literals. Keep these sections browsable in raw scans, but
// out of the program index, even when selected as the current region.
export function isELFStringMetadata(image, section) {
  if (image?.format !== 'elf') return false;
  if (section.source === 'unmapped-section') return true;
  const flags = parseBigIntField(section.flags);
  if (section.flags != null && (flags === null || flags < 0n || !(flags & 2n))) return true; // no SHF_ALLOC, including ET_REL debug data
  // Standard section types other than SHT_PROGBITS encode structures or
  // lack a file payload. Leave unfamiliar vendor data sections eligible.
  const type = section.type;
  if (type != null && type >= 0 && type <= 19 && type !== 1) return true;
  if (type === 0x6ffffff6 || (type >= 0x6ffffffd && type <= 0x6fffffff)) return true; // GNU hash and versions
  // The section name is freely editable. An allocated SHT_PROGBITS is
  // loader metadata only when the loader accounts for its entire span.
  const start = parseBigIntField(section.fileOffset);
  const size = parseBigIntField(section.fileSize ?? section.size);
  return start != null && size > 0n && !!image.metadata?.elfStringMetadataRanges?.some(
    range => range.start <= start && start + size <= range.end);
}

export function isStringCandidate(region) {
  // Allocated ELF data can contain literals even when the selected
  // section is metadata. Never cache a selection-dependent empty scan.
  // REG-MACHO-STRUCT-STRINGS (tests/wide-text-plausibility.test.mjs): these
  // Mach-O sections hold records of pointers and distances. The texts that they
  // name are in __cstring, __objc_methname and __swift5_reflstr. Read as text,
  // the records of one 44 MB app filled 31,000 rows of the string list.
  if (/^__(?:cfstring|objc_const|constg_swiftt)$/.test(region.section || '')) return false;
  return !region.stringMetadata && ((region.section === '.data' && isMappedRegion(region) && !region.zerofill)
    || region.cstrings || region.stringMetadataRanges?.length > 0 ||
    /string|cstring|objc_methname|objc_method|objc_classname|objc_class|oslogstring|const|ustring|swift5_reflstr/i.test(region.section || ''));
}

function parseBigIntField(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return null;
    try { return BigInt(t); } catch { return null; }
  }
  return null;
}

/** True unless the region explicitly declares itself unmapped (no r/w/x and not zero-fill). */
export function isMappedRegion(region) {
  if (!region || typeof region !== 'object') return false;
  if (region.mapped === false || region.unmapped === true) return false;
  if (region.mapped === true || region.unmapped === false) return true;
  if (region.zerofill === true) return true;
  // Formats that do not report `read` (e.g. Mach-O sections) are mapped.
  if (region.read === undefined && region.write === undefined && region.exec === undefined) return true;
  return region.read === true || region.write === true || region.exec === true;
}

function covers(region, addr) {
  if (!region || region.vmAddr == null || region.size == null) return false;
  const start = parseBigIntField(region.vmAddr);
  const size = parseBigIntField(region.size);
  return start != null && size != null && size > 0n && addr >= start && addr < start + size;
}

/**
 * The region that holds `addr`, preferring mapped regions over unmapped ones.
 * `accept` filters candidates further (for example to skip zero-fill regions).
 */
export function regionContainingAddress(regions, addr, accept = null) {
  if (!Array.isArray(regions) || addr == null) return null;
  const target = parseBigIntField(addr);
  if (target == null) return null;
  let fallback = null;
  for (const region of regions) {
    if (!covers(region, target)) continue;
    if (typeof accept === 'function' && !accept(region)) continue;
    if (isMappedRegion(region)) return region;
    fallback ??= region;
  }
  return fallback;
}

/**
 * REG-UI-UNMAPPED-STRINGS: true when a region is a non-loaded file section
 * (e.g. `.shstrtab`, `.strtab`, `.comment`, `.debug_*`) that does not occupy
 * virtual address space.
 */
export function isUnmappedFileRegion(region) {
  if (!region || typeof region !== 'object') return false;
  if (region.mapped === false || region.unmapped === true) return true;
  if (region.mapped === true || region.unmapped === false) return false;
  if (region.read !== false || region.write !== false || region.exec !== false) return false;
  const va = region.vmAddr;
  if (va == null) return true;
  if (typeof va === 'bigint') return va === 0n;
  if (typeof va === 'number') return va === 0;
  if (typeof va === 'string') {
    const t = va.trim();
    return t !== '' && /^(?:0x0+|0+)$/i.test(t);
  }
  return false;
}

/**
 * REG-UI-UNMAPPED-STRINGS / PR #10074 (U18/U20): true when `region` is a
 * mapped, non-zerofill region whose file-backed byte range `[vmAddr, vmAddr + size)`
 * actually contains `addr`. Addresses in a zero-fill tail `[vmAddr + size, vmAddr + declaredSize)`
 * return false because `App.goToAddress` only navigates file-backed bytes.
 */
export function regionHasFileBackedBytesAt(region, addr) {
  if (!region || typeof region !== 'object' || addr == null) return false;
  if (region.zerofill === true || isUnmappedFileRegion(region)) return false;
  const target = parseBigIntField(addr);
  if (target == null) return false;
  return covers(region, target);
}

/**
 * Resolve a mapped, non-zerofill region whose file-backed bytes contain `addr`.
 * Matches `App.goToAddress` navigation eligibility so callers never navigate
 * into zero-fill tails or unmapped sections and hit an unmapped-address alert.
 */
export function fileBackedRegionForAddress(regions, addr) {
  return regionContainingAddress(regions, addr, (r) => !r.zerofill && !isUnmappedFileRegion(r));
}
