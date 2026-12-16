// Address → viewer region lookup shared by navigation code.
//
// ELF non-allocated sections (.debug_*, .comment, .symtab, .strtab ...) have
// sh_addr 0 and no read/write/execute permission. They are listed as regions so
// their bytes can be browsed, but they do not occupy the program's virtual
// address space. A plain `regions.find(contains(addr))` can therefore resolve a
// real code address such as 0x18d0 to `.debug_info` (0..0xb2bb) instead of
// `.text`. Navigation must prefer a mapped region and fall back to an unmapped
// one only when no mapped region covers the address.

/** True unless the region explicitly declares itself unmapped (no r/w/x and not zero-fill). */
export function isMappedRegion(region) {
  if (!region || typeof region !== 'object') return false;
  if (region.zerofill === true) return true;
  // Formats that do not report `read` (e.g. Mach-O sections) are mapped.
  if (region.read === undefined && region.write === undefined && region.exec === undefined) return true;
  return region.read === true || region.write === true || region.exec === true;
}

function covers(region, addr) {
  if (!region || region.vmAddr == null || region.size == null) return false;
  let start;
  let size;
  try {
    start = BigInt(region.vmAddr);
    size = BigInt(region.size);
  } catch {
    return false;
  }
  return size > 0n && addr >= start && addr < start + size;
}

/**
 * The region that holds `addr`, preferring mapped regions over unmapped ones.
 * `accept` filters candidates further (for example to skip zero-fill regions).
 */
export function regionContainingAddress(regions, addr, accept = null) {
  if (!Array.isArray(regions) || addr == null) return null;
  let target;
  try {
    target = BigInt(addr);
  } catch {
    return null;
  }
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
