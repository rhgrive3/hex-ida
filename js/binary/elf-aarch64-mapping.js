import { markELFMetadataPartial } from './elf-budget.js';
import { sectionHasMappedAddress } from './model.js';
import { recordFallback } from '../core/wasm-telemetry.js';

const ELF_MAPPING_SYMBOL_RE = /^\$[xadtn](?:\..+)?$/;
const LINK_VISIBLE_BINDINGS = new Set(['weak', 'global', 'gnu-unique']);

function mappingKind(name) {
  if (typeof name !== 'string') return null;
  const match = /^\$(x|d)(?:\..+)?$/.exec(name);
  return match?.[1] === 'x' ? 'instruction' : match?.[1] === 'd' ? 'data' : null;
}

export function isElfMappingSymbol(symbol) {
  if (!symbol || typeof symbol.name !== 'string') return false;
  if (!ELF_MAPPING_SYMBOL_RE.test(symbol.name)) return false;
  if (symbol.binding !== 'local' || symbol.kind !== 'type-0') return false;
  try {
    return BigInt(symbol.size ?? 0) === 0n;
  } catch {
    return false;
  }
}

function symbolOutranksMappingMarker(symbol) {
  if (!symbol || symbol.defined !== true || typeof symbol.name !== 'string' || !symbol.name) return false;
  if (isElfMappingSymbol(symbol)) return false;
  if (typeof symbol.kind === 'string' && symbol.kind !== 'type-0') return true;
  if (LINK_VISIBLE_BINDINGS.has(symbol.binding)) return true;
  try {
    if (BigInt(symbol.size ?? 0) > 0n) return true;
  } catch { recordFallback('elf-aarch64-mapping:catch_L31'); }
  return false;
}

export function suppressElfMappingSymbolFunctionNames(image) {
  if (image?.format !== 'elf' || !Array.isArray(image.symbols) || !Array.isArray(image.functions) || !image.functions.length) {
    return image;
  }
  const functionAddresses = new Set();
  for (const seed of image.functions) {
    if (seed?.address == null) continue;
    try {
      functionAddresses.add(BigInt(seed.address));
    } catch { recordFallback('elf-aarch64-mapping:catch_L44'); }
  }
  if (!functionAddresses.size) return image;

  const strongNamedAddresses = new Set();
  for (const symbol of image.symbols) {
    if (symbol?.address == null || !symbolOutranksMappingMarker(symbol)) continue;
    try {
      const addr = BigInt(symbol.address);
      if (functionAddresses.has(addr)) strongNamedAddresses.add(addr);
    } catch { recordFallback('elf-aarch64-mapping:catch_L54'); }
  }
  for (const exp of image.exports || []) {
    if (exp?.address == null || typeof exp.name !== 'string' || !exp.name || ELF_MAPPING_SYMBOL_RE.test(exp.name)) continue;
    try {
      const addr = BigInt(exp.address);
      if (functionAddresses.has(addr)) strongNamedAddresses.add(addr);
    } catch { recordFallback('elf-aarch64-mapping:catch_L61'); }
  }
  for (const imp of image.imports || []) {
    if (typeof imp?.name !== 'string' || !imp.name || ELF_MAPPING_SYMBOL_RE.test(imp.name)) continue;
    for (const site of imp.sites || []) {
      if (site?.address == null) continue;
      try {
        const addr = BigInt(site.address);
        if (functionAddresses.has(addr)) strongNamedAddresses.add(addr);
      } catch { recordFallback('elf-aarch64-mapping:catch_L70'); }
    }
  }

  let changed = false;
  const filtered = image.symbols.filter((symbol) => {
    if (!isElfMappingSymbol(symbol) || symbol.address == null) return true;
    let addr;
    try {
      addr = BigInt(symbol.address);
    } catch {
      return true;
    }
    if (functionAddresses.has(addr) && !strongNamedAddresses.has(addr)) {
      changed = true;
      return false;
    }
    return true;
  });
  if (changed) image.symbols = filtered;
  return image;
}

function markPartial(image, reason, warning) {
  markELFMetadataPartial(image, reason, warning);
}

export function applyAarch64MappingSymbols(image) {
  if (image?.format !== 'elf' || image.arch !== 'arm64') return image;
  const executableSections = (image.sections || []).filter((section) =>
    section?.perms?.execute && sectionHasMappedAddress(section) && BigInt(section.size ?? 0) > 0n);
  const bySection = new Map(executableSections.map((section) => [section.index, section]));
  const mappings = [];
  for (const symbol of image.symbols || []) {
    const kind = mappingKind(symbol?.name);
    if (!kind) continue;
    // AAELF64 mapping symbols are local STT_NOTYPE zero-sized markers.
    if (symbol.binding !== 'local' || symbol.kind !== 'type-0' || BigInt(symbol.size ?? 0) !== 0n) continue;
    const section = bySection.get(symbol.sectionIndex);
    // AAELF64 emits `$d` for literal data in every section kind (.rodata,
    // .eh_frame, .data.rel.ro, notes, non-alloc .comment ...). A `$d` in an
    // existing non-executable section is ordinary toolchain output, not a
    // malformed image, and has no effect on code/data spans, so it must not
    // degrade the image to partial.
    if (!section && kind === 'data'
        && (image.sections || []).some((candidate) => candidate?.index === symbol.sectionIndex
          && !candidate?.perms?.execute)) continue;
    if (!section || symbol.address == null) {
      markPartial(image, 'aarch64-mapping-symbol-range', `ELF AArch64 mapping symbol ${symbol.name} is not inside a mapped executable section`);
      continue;
    }
    const start = BigInt(section.address), end = start + BigInt(section.size ?? 0), address = BigInt(symbol.address);
    if (address < start || address >= end) {
      markPartial(image, 'aarch64-mapping-symbol-range', `ELF AArch64 mapping symbol ${symbol.name} at 0x${address.toString(16)} is outside section ${section.index}`);
      continue;
    }
    if (address % 4n !== 0n) {
      markPartial(image, 'aarch64-mapping-symbol-alignment', `ELF AArch64 mapping symbol ${symbol.name} at 0x${address.toString(16)} is not 4-byte aligned`);
      continue;
    }
    mappings.push({ address, sectionIndex:section.index, kind, name:symbol.name, source:symbol.source });
  }
  mappings.sort((left, right) => left.sectionIndex - right.sectionIndex || (left.address < right.address ? -1 : left.address > right.address ? 1 : 0));
  const accepted = [];
  const spanEntries = [];
  for (let i = 0; i < mappings.length;) {
    let j = i + 1;
    while (j < mappings.length && mappings[j].sectionIndex === mappings[i].sectionIndex && mappings[j].address === mappings[i].address) j++;
    const group = mappings.slice(i, j);
    if (new Set(group.map((entry) => entry.kind)).size !== 1) {
      markPartial(image, 'aarch64-mapping-symbol-conflict', `ELF AArch64 mapping symbols disagree at 0x${group[0].address.toString(16)}`);
      spanEntries.push({ ...group[0], kind: 'conflict' });
    } else {
      accepted.push(group[0]);
      spanEntries.push(group[0]);
    }
    i = j;
  }
  const sections = executableSections.map((section) => ({
    sectionIndex:section.index,
    start:BigInt(section.address),
    end:BigInt(section.address) + BigInt(section.size ?? 0),
  }));
  image.metadata.aarch64MappingSymbols = { mappings:accepted, sections, evidence:accepted.length ? 'mapping-symbol' : 'missing' };

  const grouped = new Map();
  for (const mapping of spanEntries) {
    let list = grouped.get(mapping.sectionIndex);
    if (!list) grouped.set(mapping.sectionIndex, list = []);
    list.push(mapping);
  }
  for (const [sectionIndex, list] of grouped) {
    const section = bySection.get(sectionIndex);
    if (!section) continue;
    const sectionEnd = BigInt(section.address) + BigInt(section.size ?? 0);
    for (let i = 0; i < list.length; i++) {
      if (list[i].kind !== 'data') continue;
      const start = list[i].address, end = i + 1 < list.length ? list[i + 1].address : sectionEnd;
      if (end <= start) continue;
      const length = end - start;
      const fileOffset = BigInt(section.fileOffset ?? 0) + (start - BigInt(section.address));
      if (length > BigInt(Number.MAX_SAFE_INTEGER) || fileOffset > BigInt(Number.MAX_SAFE_INTEGER)) {
        markPartial(image, 'aarch64-mapping-symbol-span', `ELF AArch64 mapping data span at 0x${start.toString(16)} is too large to publish`);
        continue;
      }
      image.addDataInCodeEntry({
        offset:Number(fileOffset), length:Number(length), kind:1,
        kindName:'ELF_AARCH64_MAPPING_DATA', address:start,
      });
    }
  }
  // Symbol/function discovery precedes this post-parse ABI overlay. Remove only
  // untrusted/heuristic starts the mapping symbols prove are data; authoritative
  // function records (e.g. exact starts, symbol/relocation-backed, entrypoint) remain intact.
  if (image.dataInCode.length && Array.isArray(image.functions)) {
    image.functions = image.functions.filter((seed) => {
      if (seed?.address == null || !image.isDataInCode(seed.address)) return true;
      if (seed.exactFunctionStart === true || seed.authoritative === true) return true;
      if (seed.source === 'symbol' || seed.source === 'export' || seed.source === 'entrypoint' || seed.source === 'ifunc-resolver') return true;
      return false;
    });
  }
  return suppressElfMappingSymbolFunctionNames(image);
}
