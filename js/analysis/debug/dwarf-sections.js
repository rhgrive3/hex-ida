// @ts-check
/**
 * Turns the raw debug sections of an opened image into `parseDebugInfo` input.
 *
 * The production path used to accept only plain `.debug_*` bytes. Compressed
 * sections, unlinked objects and split DWARF were read as they lie in the file,
 * which gave no types at all or, for objects, names taken from offset 0 of the
 * string table (REG-DWARF-RAW-SECTIONS, tests/loader-dwarf-sections.test.mjs).
 */
import { DEBUG_DEFAULT_BUDGET, normalizeSections, parseDebugInfo } from './dwarf.js';

const REQUIRED = ['debug_info', 'debug_abbrev', 'debug_str', 'debug_str_offsets', 'debug_addr', 'debug_line_str', 'debug_rnglists'];
const OPTIONAL = ['debug_ranges', 'debug_types'];
const KEYS = new Set([...REQUIRED, ...OPTIONAL]);
const PACKAGE_KEYS = new Set(['debug_cu_index', 'debug_tu_index']);

/**
 * `{ key, dwo, optional }` of a debug section, or null for any other name.
 * Accepts `.debug_x`, `.zdebug_x`, `.debug_x.dwo`, `__debug_x` and the bare key.
 */
export function dwarfSectionKey(name, segment = null) {
  if (typeof name !== 'string') return null;
  const match = /^(?:\.z?|__DWARF,__z?|__z?)?(debug_[a-z_]+)(\.dwo)?$/.exec(name);
  if (!match) return null;
  if (name.startsWith('__') && segment && segment !== '__DWARF') return null;
  // A Mach-O section name holds 16 bytes: `__debug_str_offs` is cut.
  const key = match[1] === 'debug_str_offs' ? 'debug_str_offsets' : match[1];
  if (!KEYS.has(key) && !PACKAGE_KEYS.has(key)) return null;
  return { key, dwo:match[2] != null || PACKAGE_KEYS.has(key), optional:OPTIONAL.includes(key) };
}

// Data relocations that debug sections of an object file use, as [width, op].
const SET = 0, ADD = 1, SUB = 2;
const OBJECT_RELOCATIONS = new Map([
  [3, new Map([[1, [4, SET]]])],
  [40, new Map([[2, [4, SET]]])],
  [62, new Map([[1, [8, SET]], [10, [4, SET]], [11, [4, SET]]])],
  [183, new Map([[257, [8, SET]], [258, [4, SET]]])],
  [243, new Map([[1, [4, SET]], [2, [8, SET]], [33, [1, ADD]], [34, [2, ADD]], [35, [4, ADD]], [36, [8, ADD]],
    [37, [1, SUB]], [38, [2, SUB]], [39, [4, SUB]], [40, [8, SUB]], [54, [1, SET]], [55, [2, SET]], [56, [4, SET]]])],
]);
const ET_REL = 1, SHF_ALLOC = 2n;

function objectRelocations(image) {
  const kinds = OBJECT_RELOCATIONS.get(Number(image?.metadata?.machine));
  if (image?.format !== 'elf' || image.metadata?.type !== ET_REL || !kinds) return null;
  const debugSections = new Set(), allocated = new Set();
  for (const section of image.sections || []) {
    if (dwarfSectionKey(section.name)) debugSections.add(section.index);
    if ((BigInt(section.flags ?? 0) & SHF_ALLOC) !== 0n) allocated.add(section.index);
  }
  if (!debugSections.size) return null;
  const symbols = new Map();
  for (const symbol of image.symbols || []) if (symbol?.index != null) symbols.set(`${symbol.tableIndex}:${symbol.index}`, symbol);
  const bySection = new Map();
  for (const relocation of [...(image.relocations || []), ...(image.compressedSectionRelocations || [])]) {
    const target = relocation.sectionRelative?.sectionIndex;
    const kind = debugSections.has(target) ? kinds.get(Number(relocation.type)) : null;
    if (!kind) continue;
    const symbol = symbols.get(`${relocation.symbolTableIndex}:${relocation.symbolIndex}`);
    if (!symbol?.defined) continue;
    // Code and data move with the object's canonical address; an offset into
    // another debug section stays an offset.
    const base = allocated.has(symbol.sectionIndex) ? symbol.address : symbol.sectionRelative?.offset ?? symbol.originalValue;
    if (typeof base !== 'bigint') continue;
    const list = bySection.get(target);
    const row = { at:Number(relocation.sectionRelative.offset), width:kind[0], op:kind[1], base, addend:relocation.addend };
    if (list) list.push(row); else bySection.set(target, [row]);
  }
  return bySection;
}

function applyRelocations(bytes, rows, littleEndian) {
  const out = bytes.slice();
  const read = (at, width) => {
    let value = 0n;
    for (let i = 0; i < width; i += 1) value |= BigInt(out[at + i]) << BigInt(8 * (littleEndian ? i : width - 1 - i));
    return value;
  };
  for (const { at, width, op, base, addend } of rows) {
    if (!Number.isSafeInteger(at) || at < 0 || at + width > out.length) continue;
    const old = op === SET && addend != null ? 0n : read(at, width);
    let value = op === SUB ? old - (base + (addend ?? 0n)) : old + base + (addend ?? 0n);
    for (let i = 0; i < width; i += 1) {
      out[at + (littleEndian ? i : width - 1 - i)] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return out;
}

function concat(parts) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/**
 * @param {any} image
 * @param {Array<{name:string, segment?:string|null, index?:number, flags?:any, bytes:Uint8Array}>} rows
 * @returns {{main:Record<string, Uint8Array>|null, split:Record<string, Uint8Array>|null, diagnostics:string[]}}
 */
export function prepareDwarfSections(image, rows, { endian = 'little', maxBytes = DEBUG_DEFAULT_BUDGET.maxDecompressedBytes } = {}) {
  const diagnostics = [];
  const relocations = objectRelocations(image);
  const groups = { main:new Map(), split:new Map() };
  let left = maxBytes;
  for (const row of [...rows].sort((a, b) => Number(dwarfSectionKey(a.name)?.optional ?? false) - Number(dwarfSectionKey(b.name)?.optional ?? false))) {
    const kind = dwarfSectionKey(row.name, row.segment ?? null);
    if (!kind || !(row.bytes instanceof Uint8Array) || !row.bytes.length) continue;
    const compressed = row.name.includes('zdebug_') || (Number(row.flags ?? 0) & 0x800) !== 0;
    let bytes = compressed
      ? normalizeSections({ [`${row.name.includes('zdebug_') ? 'z' : ''}debug_info`]:{ bytes:row.bytes, flags:row.flags } }, { endian, maxBytes:left, diagnostics }).debug_info
      : row.bytes;
    if (!bytes) {
      const reason = `${row.name} could not be decompressed`;
      if (!diagnostics.includes(reason)) diagnostics.push(reason);
      continue;
    }
    if (compressed) left -= bytes.length;
    const fixes = relocations?.get(row.index);
    if (fixes) bytes = applyRelocations(bytes, fixes, endian !== 'big');
    const group = kind.dwo ? groups.split : groups.main;
    const parts = group.get(kind.key);
    // COMDAT type units give one object several `.debug_info` sections.
    if (parts) parts.push(bytes); else group.set(kind.key, [bytes]);
  }
  const join = (group) => group.size ? Object.fromEntries([...group].map(([key, parts]) => [key, concat(parts)])) : null;
  return { main:join(groups.main), split:join(groups.split), diagnostics };
}

/** Appends DWARF 4 type units, whose references are unit-relative or by signature. */
function parseWithTypes(sections, options) {
  const { debug_types:types, debug_info:info } = sections;
  if (!types?.length || !info) return parseDebugInfo(sections, options.budget, options);
  return parseDebugInfo({ ...sections, debug_info:concat([info, types]) }, options.budget, { ...options, typesOffset:info.length });
}

const DW_AT_GNU_dwo_id = 0x2131, DW_AT_GNU_addr_base = 0x2133;

/** dwo id -> what the executable's skeleton unit keeps for its split unit. */
function skeletonFacts(parsed) {
  const out = new Map();
  for (const unit of parsed.units) {
    const root = parsed.dies.get(unit.root);
    const id = unit.dwoId ?? root?.attributes.get(DW_AT_GNU_dwo_id)?.value;
    if (typeof id !== 'bigint' || out.has(id)) continue;
    const legacy = root?.attributes.get(DW_AT_GNU_addr_base)?.value;
    out.set(id, { addrBase:unit.addrBase ?? (legacy != null ? Number(legacy) : unit.version < 5 ? 0 : null) });
  }
  return out;
}

const PACKAGE_COLUMNS = { 1:'debug_info', 2:'debug_types', 3:'debug_abbrev', 6:'debug_str_offsets' };

/** Section slices of each compilation unit in a `.dwp` package, by its index. */
function* packageUnits(split, littleEndian) {
  const index = split.debug_cu_index;
  if (!index) { yield split; return; }
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  if (index.length < 16) return;
  const version = view.getUint32(0, littleEndian) === 2 ? 2 : view.getUint16(0, littleEndian);
  const columns = view.getUint32(4, littleEndian), units = view.getUint32(8, littleEndian), slots = view.getUint32(12, littleEndian);
  const ids = 16 + slots * 12, offsets = ids + columns * 4, sizes = offsets + units * columns * 4;
  if (columns > 8 || units > slots || sizes + units * columns * 4 > index.length) return;
  for (let row = 0; row < units; row += 1) {
    const slice = { debug_str:split.debug_str };
    for (let column = 0; column < columns; column += 1) {
      const id = view.getUint32(ids + column * 4, littleEndian);
      const key = version === 5 && id === 2 ? null : version === 5 && id === 8 ? 'debug_rnglists' : PACKAGE_COLUMNS[id];
      const start = view.getUint32(offsets + (row * columns + column) * 4, littleEndian);
      const size = view.getUint32(sizes + (row * columns + column) * 4, littleEndian);
      if (key && split[key] && start + size <= split[key].length) slice[key] = split[key].subarray(start, start + size);
    }
    if (slice.debug_info) yield slice;
  }
}

/**
 * Every DIE forest the sections describe: the image's own, then its split
 * units. A split unit is used only when a skeleton names its dwo id, so the
 * `.dwo` of another build contributes nothing.
 */
export function parseDwarfForests({ main, splits = [] }, { endian = 'little', budget = DEBUG_DEFAULT_BUDGET } = {}) {
  const forests = [];
  if (main?.debug_info) forests.push(parseWithTypes(main, { endian, budget }));
  if (!forests.length || !splits.some((split) => split?.debug_info)) return forests;
  const skeletons = skeletonFacts(forests[0]);
  if (!skeletons.size) return forests;
  let records = budget.maxRecords - forests[0].dies.size;
  // Files that turn out to belong to another build spend this instead.
  let refused = budget.maxRecords;
  for (const split of splits) {
    if (!split?.debug_info) continue;
    for (const unit of packageUnits(split, endian !== 'big')) {
      if (records <= 0 || refused <= 0) return forests;
      const parsed = parseWithTypes({ ...unit, debug_addr:main.debug_addr }, { endian, budget:{ ...budget, maxRecords:records }, skeletons });
      if (parsed.units.some((u) => u.dwoId != null && skeletons.has(u.dwoId))) {
        records -= parsed.dies.size;
        forests.push(parsed);
      } else refused -= parsed.dies.size + 1;
    }
  }
  return forests;
}
