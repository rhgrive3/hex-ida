import { sectionHasMappedAddress } from './model.js';

export { sectionHasMappedAddress } from './model.js';

function isExecutableMappedAddress(image, address) {
  const sec = image.sectionAt?.(address);
  if (sec && sectionHasMappedAddress(sec)) return Boolean(sec.perms?.execute);
  const seg = image.segmentAt?.(address);
  if (seg && seg.perms?.execute) return true;
  return false;
}

function isExecutableMappedExtent(image, address, size) {
  if (size == null || size <= 0n) return isExecutableMappedAddress(image, address);
  let cur = address;
  const end = address + size;
  while (cur < end) {
    const sec = image.sectionAt?.(cur);
    if (sec && sectionHasMappedAddress(sec)) {
      if (!sec.perms?.execute || sec.size <= 0n) return false;
      const next = sec.address + sec.size;
      if (next <= cur) return false;
      cur = next;
      continue;
    }
    const seg = image.segmentAt?.(cur);
    if (seg && seg.perms?.execute && seg.size > 0n) {
      const next = seg.address + seg.size;
      if (next <= cur) return false;
      cur = next;
      continue;
    }
    return false;
  }
  return true;
}

export function auditBinary(image) {
  const issues = [];
  const stats = {
    mappedSegments: 0,
    mappedSections: 0,
    roundTrips: 0,
    importSites: 0,
    executableFunctions: 0,
    unmappedFunctions: 0,
  };

  for (const seg of image.segments) {
    if (seg.fileSize > 0n) {
      stats.mappedSegments++;
      checkFileRange(image, seg.fileOffset, seg.fileSize, `segment ${seg.name}`, issues);
      checkRoundTrip(image, seg.address, seg.fileOffset, `segment ${seg.name}`, stats, issues);
      if (seg.fileSize > 1n) checkRoundTrip(image, seg.address + seg.fileSize - 1n, seg.fileOffset + seg.fileSize - 1n, `segment ${seg.name} end`, stats, issues);
    }
    if (seg.fileSize > seg.size) issues.push(issue('warning', 'segment-file-larger-than-vm', `${seg.name}: file size exceeds memory size`));
  }

  for (const sec of image.sections) {
    if (sec.fileSize > 0n) {
      checkFileRange(image, sec.fileOffset, sec.fileSize, `section ${sec.name}`, issues);
      if (sectionHasMappedAddress(sec)) {
        stats.mappedSections++;
        checkRoundTrip(image, sec.address, sec.fileOffset, `section ${sec.name}`, stats, issues);
      }
    }
  }

  // PR #10239 (tests/chained-imports-unwind-budget.test.mjs): avoid a
  // second string index over YWP's 293,794 sorted BigInt addresses. Check
  // ordering first so nonadjacent duplicates in arbitrary images still fail.
  const sorted = Array.isArray(image.functions) && image.functions.every((f, i, rows) =>
    typeof f.address === 'bigint' && (!i || rows[i - 1].address <= f.address));
  const functionAddresses = sorted ? null : new Set();
  let previous = null;
  for (const f of image.functions) {
    const key = sorted ? f.address : f.address.toString();
    if (functionAddresses ? functionAddresses.has(key) : previous === key) {
      issues.push(issue('error', 'duplicate-function', `duplicate function at ${hex(f.address)}`));
    }
    functionAddresses?.add(key);
    previous = key;
    if (isExecutableMappedExtent(image, f.address, f.size)) stats.executableFunctions++;
    else {
      stats.unmappedFunctions++;
      if (f.source !== 'entrypoint') issues.push(issue('warning', 'function-outside-exec', `${hex(f.address)} (${f.source}) is outside executable mapped memory`));
    }
    if (f.size != null && f.size < 0n) issues.push(issue('error', 'negative-function-size', `${hex(f.address)} has a negative size`));
  }

  for (const imp of image.imports) {
    for (const site of imp.sites || []) {
      stats.importSites++;
      if (site.address != null && image.addressToOffset(site.address) == null) {
        issues.push(issue('warning', 'unmapped-import-site', `${imp.name || '#'+imp.ordinal} site ${hex(site.address)} cannot be mapped to the file`));
      }
    }
  }

  const unprovenZeroEntrypoint = image.entrypoint === 0n
    && image.metadata?.entrypointZeroEvidence === 'zero-sentinel-unproven';
  if (image.entrypoint != null && !unprovenZeroEntrypoint) {
    if (!isExecutableMappedAddress(image, image.entrypoint)) {
      issues.push(issue('warning', 'entrypoint-not-executable', `entrypoint ${hex(image.entrypoint)} is not in executable mapped memory`));
    }
  }

  const errors = issues.filter((x) => x.level === 'error').length;
  const warnings = issues.length - errors;
  return { ok: errors === 0, errors, warnings, issues, stats, capabilities: capabilitiesOf(image) };
}

export function capabilitiesOf(image) {
  const sources = (items) => {
    const unique = new Set();
    for (const item of items || []) if (item.source) unique.add(item.source);
    return [...unique].sort();
  };
  const importSites = image.imports.reduce((n, x) => n + (x.sites ? x.sites.length : 0), 0);
  return {
    format: image.format,
    architecture: image.arch,
    endianness: image.endian,
    bits: image.bits,
    addressMapping: image.segments.some((x) => x.fileSize > 0n) || image.sections.some((x) => x.fileSize > 0n && sectionHasMappedAddress(x)),
    sections: image.sections.length,
    imports: { count: image.imports.length, sites: importSites, sources: sources(image.imports) },
    exports: { count: image.exports.length, sources: sources(image.exports) },
    symbols: { count: image.symbols.length, sources: sources(image.symbols) },
    relocations: { count: image.relocations.length, sources: sources(image.relocations) },
    functions: { count: image.functions.length, sources: sources(image.functions) },
    libraries: image.libraries.length,
  };
}

function checkFileRange(image, start, size, label, issues) {
  const fileSize = image.fileSize != null ? BigInt(image.fileSize) : BigInt(image.bytes?.length || 0);
  if (start < 0n || size < 0n || start > fileSize || size > fileSize - start) {
    issues.push(issue('error', 'file-range-outside', `${label}: [${hex(start)}, ${hex(start + size)}) exceeds file size ${hex(fileSize)}`));
  }
}

function checkRoundTrip(image, address, offset, label, stats, issues) {
  // #970: a narrower zero-fill section may intentionally shadow the tail of
  // a broader file-backed segment. That virtual address has no raw-file
  // offset by design, so it is not a failed round-trip.
  if (image.resolveVirtualMapping?.(address)?.kind === 'zero') return;
  const gotOffset = image.addressToOffset(address);
  const gotAddress = image.offsetToAddress(offset);
  stats.roundTrips++;
  if (gotOffset !== offset) issues.push(issue('error', 'address-offset-roundtrip', `${label}: ${hex(address)} -> ${hex(gotOffset)} expected ${hex(offset)}`));
  if (gotAddress !== address) issues.push(issue('error', 'offset-address-roundtrip', `${label}: ${hex(offset)} -> ${hex(gotAddress)} expected ${hex(address)}`));
}

function issue(level, code, message) { return { level, code, message }; }
function hex(v) {
  if (v == null) return 'null';
  const value = BigInt(v);
  return value < 0n ? '-0x' + (-value).toString(16).toUpperCase() : '0x' + value.toString(16).toUpperCase();
}
