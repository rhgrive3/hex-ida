import { mappedELFFileSpanForVa } from './elf-mapping.js';
import * as original from './elf-dynamic-original.js';
import { recordAarch64StartupTables } from './elf-aarch64-startup.js';

export * from './elf-dynamic-original.js';

const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const DT_STRTAB = 5n;
const DT_STRSZ = 10n;
const MAX_PT_DYNAMIC_ENTRIES = 100_000;
const MAX_INTERP_BYTES = 4096n;

export function parseProgramDynamic(r, programHeaders, image, bits, opts = {}) {
  const entrySize = BigInt(bits === 64 ? 16 : 8);
  const maxBytes = entrySize * BigInt(MAX_PT_DYNAMIC_ENTRIES);
  let capped = false;
  const boundedHeaders = (programHeaders || []).map((ph) => {
    if (ph?.type !== PT_DYNAMIC || ph.filesz == null) return ph;
    const filesz = BigInt(ph.filesz);
    if (filesz <= maxBytes) return ph;
    capped = true;
    return { ...ph, filesz: maxBytes };
  });
  if (capped) {
    image.metadata.programDynamicPartial = true;
    const diagnostics = image.metadata.programDynamicDiagnostics ||= [];
    const message = `PT_DYNAMIC entry span exceeds bootstrap materialization limit ${MAX_PT_DYNAMIC_ENTRIES}; entry records truncated before budgeted decode`;
    if (!diagnostics.includes(message)) diagnostics.push(message);
    const warning = `PT_DYNAMIC: ${message}`;
    if (!image.warnings.includes(warning)) image.warnings.push(warning);
  }
  const dynamicStrings = new Map();
  const parsed = original.parseProgramDynamic(r, boundedHeaders, image, bits, opts, dynamicStrings);
  if (parsed.tags && image.metadata?.aarch64PltResolver && !image.metadata.programDynamicPartial &&
      opts.relocations === false && boundedHeaders.filter(ph => ph?.type === PT_DYNAMIC).length === 1) {
    recordAarch64StartupTables(r, image, parsed.tags);
  }
  if (image.metadata?.elfSectionTableAuthority && !opts.signal?.aborted) {
    recordStringMetadataRanges(r, image, boundedHeaders, parsed.tags, capped, dynamicStrings);
  }
  return parsed;
}

// REG-ELF-LOAD-STRINGS (tests/reg-ui-unmapped-strings.test.mjs):
// A sectionless image can store /lib64/ld-linux and libc.so.6 alongside
// literals in one PT_LOAD. Only exclude unambiguous, file-backed spans.
function recordStringMetadataRanges(r, image, headers, tags, capped, dynamicStrings) {
  const fileSize = BigInt(r.length);
  const ranges = [];
  const dynamic = image.metadata.programDynamic;
  let validDynamic = false;
  // Allocated SHT_PROGBITS can hold the interpreter or real literals.
  // The verified interpreter span identifies it even with section headers.
  const sectionless = image.metadata.elfSectionTableAuthority.declared === false;
  for (const type of sectionless ? [PT_INTERP, PT_DYNAMIC] : [PT_INTERP]) {
    const ph = headers.find(header => header.type === type);
    if (!ph || ph.filesz <= 0n || ph.offset + ph.filesz > fileSize) continue;
    if (headers.some(header => header !== ph && header.type === type)) continue;
    // p_filesz bounds the search. Padding after either terminator can be
    // shared with program data, even when the whole header fits in the file.
    if (type === PT_INTERP) {
      // Linux checks the entire PT_INTERP declaration before using the
      // first C string. An embedded NUL cannot validate a malformed tail.
      if (ph.filesz < 2n || ph.filesz > MAX_INTERP_BYTES) continue;
      const start = Number(ph.offset);
      const limit = start + Number(ph.filesz);
      if (r.u8(limit - 1) !== 0) continue;
      const nul = r.findZero(start, limit);
      if (nul <= start) continue;
      // REG-ELF-LOAD-STRINGS: the scan minimum is unknown at open time.
      // Only a narrow alias needs lookbehind (at most 400 UTF-8 scalars).
      // The full scan decides UTF-16 spans on the original input.
      const length = Math.min(start, 400 * 4);
      const prefix = length && r.u8(start - 1) !== 0
        ? new Uint8Array(r.slice(start - length, length)) : null;
      ranges.push({ start: ph.offset, end: BigInt(nul) + 1n, prefix, interpreter: true });
    } else if (!capped && dynamic?.terminated && dynamic.entrySpanAligned) {
      // The decoder counts entries before DT_NULL, excluding DT_NULL itself.
      const size = BigInt(dynamic.entries + 1) * BigInt(dynamic.entrySize);
      ranges.push({ start: ph.offset, end: ph.offset + size });
      validDynamic = true;
    }
  }
  const addresses = tags?.get(DT_STRTAB);
  const sizes = tags?.get(DT_STRSZ);
  if (validDynamic && addresses?.length === 1 && sizes?.length === 1 && sizes[0] > 0n) {
    const span = mappedELFFileSpanForVa(image, addresses[0], sizes[0]);
    // DT_STRTAB contains multiple strings. Its first and last bytes must
    // both be NUL. spanEnd bounds the table, whereas end bounds PT_LOAD.
    if (span && span.spanEnd <= r.length && r.u8(span.start) === 0 && r.u8(span.spanEnd - 1) === 0 &&
        !overlapsLoaderStructure(r, image, headers, tags, span, ranges)) {
      // DT_STRSZ bounds lookups, but can extend through unrelated literals.
      // Reuse the loader's successful name lookups (chars includes the NUL).
      // An ELF reference may point into a suffix. Mask it only if another
      // reference establishes the full string, leaving longer runs intact.
      let last = null;
      for (const offset of [...dynamicStrings.keys()].sort((a, b) => a - b)) {
        const { value, chars } = dynamicStrings.get(offset);
        if (!value || offset === 0 || r.u8(span.start + offset - 1) !== 0) continue;
        const start = BigInt(span.start + offset);
        const end = start + BigInt(chars);
        if (last && start <= last.end) {
          if (end > last.end) last.end = end;
        } else {
          last = { start, end };
          ranges.push(last);
        }
      }
    }
  }
  if (ranges.length) image.metadata.elfStringMetadataRanges = ranges;
}

// REG-ELF-LOAD-STRINGS: DT_STRSZ can end on a NUL in an unrelated table.
// Compare half-open file spans, including aliases mapped at different VAs.
// A conflict disqualifies the entire claim; trimming it could still hide data.
function overlapsLoaderStructure(r, image, headers, tags, strings, ranges) {
  const start = BigInt(strings.start), end = BigInt(strings.spanEnd);
  const overlaps = (offset, size) => size > 0n && offset < end && offset + size > start;
  const wide = image.bits === 64;
  const phoff = wide ? r.u64(32) : BigInt(r.u32(28));
  const stride = r.u16(wide ? 54 : 42), count = r.u16(wide ? 56 : 44);
  if (start < (wide ? 64n : 52n) || overlaps(phoff, BigInt(stride * count))) return true;
  // For PT_INTERP and PT_DYNAMIC use only the verified spans above.
  if (ranges.some(range => range.start < end && range.end > start)) return true;
  // Skip containers such as PT_LOAD and PT_GNU_RELRO.
  const structures = [4, 6, 7, 0x6474e550, 0x6474e553]; // NOTE, PHDR, TLS, EH_FRAME, PROPERTY
  if (headers.some(ph => structures.includes(ph.type) && overlaps(ph.offset, ph.filesz))) return true;

  const word = wide ? 8n : 4n;
  const symbols = BigInt(Math.max(1, image.metadata.programDynamic.symbolsDeclared));
  const size = tag => tags.get(tag)?.[0] ?? 1n;
  const symbolBytes = symbols * (wide ? 24n : 16n);
  const tables = [
    [3n, word], [4n, 8n], // PLTGOT, HASH
    [6n, size(39n) > symbolBytes ? size(39n) : symbolBytes], // SYMTAB / SYMTABSZ
    [12n, 1n], [13n, 1n], // INIT, FINI entry points
    [7n, size(8n)], [17n, size(18n)], [23n, size(2n)], // RELA, REL, JMPREL
    [25n, size(27n)], [26n, size(28n)], [32n, size(33n)], // INIT, FINI, PREINIT arrays
    [34n, symbols * 4n], [36n, size(35n)], // SYMTAB_SHNDX, RELR
    [0x6000000fn, size(0x60000010n)], [0x60000011n, size(0x60000012n)], // Android REL, RELA
    [0x6ffffef5n, 16n], [0x6ffffff0n, symbols * 2n], // GNU_HASH, VERSYM
    [0x6ffffffcn, 20n], [0x6ffffffen, 16n], // VERDEF, VERNEED headers
  ];
  for (const [tag, length] of tables) {
    const addresses = tags.get(tag);
    if (!addresses) continue;
    if (addresses.length !== 1) return true;
    const table = mappedELFFileSpanForVa(image, addresses[0], 1n);
    if (!table) continue;
    const offset = BigInt(table.start);
    if (overlaps(offset, length)) return true;
    // Hash tables describe their own arrays. Read only the fixed header.
    if (tag === 4n && table.start + 8 <= table.end) {
      const words = r.u32(table.start) + r.u32(table.start + 4);
      if (overlaps(offset, 8n + 4n * BigInt(words))) return true;
    } else if (tag === 0x6ffffef5n && table.start + 16 <= table.end) {
      const buckets = BigInt(r.u32(table.start));
      const first = BigInt(r.u32(table.start + 4));
      const bloom = BigInt(r.u32(table.start + 8));
      const chains = symbols > first ? symbols - first : 0n;
      if (overlaps(offset, 16n + bloom * word + (buckets + chains) * 4n)) return true;
    }
  }
  return false;
}
