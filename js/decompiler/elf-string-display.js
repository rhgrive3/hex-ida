// @ts-check
/** Exact ELF string references for display; never transform re-executable C. */
import { cStringLiteral, decodeCString, MAX_STRING_BYTES } from './string-literals.js';
import { scanLineCodeState } from './wasm-user-overlay.js';
import { relocationFieldWidth } from '../binary/elf-relocation-target.js';
import { RESERVED_C_POSIX_GLOBAL_NAMES } from '../core/standard-c-headers.js';

const RO_DATA = /^\.rodata(?:\.|$)/;
const UNK = 'unk_[0-9a-fA-F]{1,16}';
const EXACT_ADDRESS = new RegExp(`^\\s*(?:\\(void\\s*\\*\\)\\s*)?(?:(${UNK})|\\(\\(uint64_t\\)(${UNK})\\s*\\+\\s*(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})\\))\\s*$`);
const INTEGER_ADDRESS = /^\s*\(uint64_t\)\s*(unk_[0-9a-fA-F]{1,16})(?:\s*\+\s*(0x[0-9a-fA-F]{1,16}|[0-9]{1,20}))?\s*$/;
const BYTE_ADDRESS = /^\s*(unk_[0-9a-fA-F]{1,16})\s*\+\s*(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})\s*$/;
const BACKING = /^_Alignas\(16\) static const uint8_t ([A-Za-z_]\w*)\[\d+\] = \{/;
const TABLE_BASE = /^(?:unk_|__hex_unk_ro_)([0-9a-fA-F]{1,16})$/;
const TABLE_CONST = /^\s*return\s+\(\(uint64_t\s*\*\)([A-Za-z_]\w*)\)\[(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})\];\s*$/;
const TABLE_MASK = /^\s*return\s+\*\(uint64_t\s*\*\)\(\(uint64_t\)([A-Za-z_]\w*)\s*\+\s*(?:(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})\s*\+\s*)?8(?:ULL)?\s*\*\s*\(([A-Za-z_]\w*)\s*&\s*(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})\)\);\s*$/;
const HEX_BYTES = /^(?:\s*0x[0-9a-fA-F]{2},)*\s*0x[0-9a-fA-F]{2},?\s*$/;
const ALIAS = /^#define ([A-Za-z_]\w*) \((__hex_unk_ro_[0-9a-fA-F]+) \+ (\d+)\)$/;
const NONCALLS = new Set(['if', 'for', 'while', 'switch', 'sizeof', 'return']);
const LIBC_TEXT_FIRST = new Set(['printf', 'puts']); // exact imported names, not user functions
const LOOKUP_BY_IMAGE = new WeakMap();
const MAX_ADDRESS_CHECKS = 64;
const ELF64_ADDRESS_END = 1n << 64n;
// REG-MCP-ELF-READONLY-COPY-DISPLAY (tests/hex-ida-mcp.test.mjs):
// the library table emits a typed memcpy; retain the earlier spelling for
// existing output without accepting arbitrary user prototypes.
const COPY_IMPORT = /^extern (?:uint64_t memcpy\(\)|void\* memcpy\(void\*, const void\*, __SIZE_TYPE__\));$/;
const COPY_CALL = /^(\s*(?:(?:return\s+|[A-Za-z_]\w*\s*=\s*))?(\(\(u?int64_t\))?memcpy\(\s*(?:\(void\s*\*\)\s*)?[A-Za-z_]\w*\s*,\s*)([A-Za-z_]\w*|\(void\s*\*\)\s*\(\(uint64_t\)unk_[0-9a-fA-F]{1,16}\s*\+\s*(?:0x[0-9a-fA-F]{1,16}|(?:0|[1-9][0-9]{0,19}))\))(\s*,\s*(0|[1-9][0-9]?)\s*\)(\))?;\s*)$/;
const COPY_STATIC_SOURCE = /^\(void\s*\*\)\s*\(\(uint64_t\)(unk_([0-9a-fA-F]{1,16}))\s*\+\s*(0x[0-9a-fA-F]{1,16}|(?:0|[1-9][0-9]{0,19}))\)$/;

function spanOverlaps(r, lo, hi) {
  return r.size > 0n && r.address < hi && r.address + r.size > lo;
}

// Prefix maxima retain overlapping spans without an O(symbols + relocations)
// scan for every decoded address.
function overlapLookup(spans) {
  spans.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  let maxEnd = 0n;
  for (const span of spans) {
    if (span[1] > maxEnd) maxEnd = span[1];
    span[1] = maxEnd;
  }
  return (start, end) => {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid][0] < end) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && spans[lo - 1][1] > start;
  };
}

function verifiedString(image, bytes, hit, address, conflicts) {
  if (hit === null) return null;
  const matching = image.sections.filter(s => s.perms.read && spanOverlaps(s, address, address + 1n));
  if (matching.length !== 1) return null;
  const [s] = matching;
  if (!RO_DATA.test(s.name) || (hit && s.name !== hit.section) || s.type !== 1 ||
      s.source !== 'section-header' || s.perms.write || s.perms.execute) return null;
  const within = address - s.address;
  const fileStart = s.fileOffset + within;
  const fileEnd = s.fileOffset + s.fileSize;
  if (within >= s.fileSize || fileEnd > BigInt(bytes.length)) return null;
  const start = Number(fileStart);
  const data = bytes.subarray(start, Math.min(Number(fileEnd), start + MAX_STRING_BYTES));
  const decoded = decodeCString(data);
  if (!decoded) return null;
  // String searches index printable runs; a C format string can end in a newline.
  if (hit && decoded !== hit.text && decoded.replace(/[\r\n\t]+$/, '') !== hit.text) return null;
  const end = address + BigInt(data.indexOf(0) + 1);
  if (end > s.address + s.size || image.sections.some(other =>
    other !== s && other.perms.read && spanOverlaps(other, address, end))) return null;
  const loads = image.segments.filter(seg => seg.source === 'PT_LOAD' && spanOverlaps(seg, address, end));
  if (loads.length !== 1) return null;
  const [seg] = loads;
  if (!seg.perms.read || seg.perms.write || address < seg.address ||
      end > seg.address + seg.fileSize || seg.fileOffset + address - seg.address !== fileStart) return null;
  if (conflicts(address, end)) return null;
  return decoded;
}

function lookupFor(image, bytes, strings) {
  const cached = LOOKUP_BY_IMAGE.get(image);
  if (cached?.bytes === bytes && cached.strings === strings) return cached;
  const byAddress = new Map();
  for (const s of strings) {
    if (s.encoding !== 'utf8' || !RO_DATA.test(s.section)) continue;
    const prev = byAddress.get(s.address);
    if (prev === undefined) byAddress.set(s.address, s);
    else if (prev && (prev.section !== s.section || prev.text !== s.text)) byAddress.set(s.address, null);
  }
  const verified = new Map();
  const imports = new Set(image.imports.map(x => x.name).filter(name => LIBC_TEXT_FIRST.has(name)));
  const rodata = overlapLookup(image.sections.filter(s => RO_DATA.test(s.name))
    .map(s => [s.address, s.address + s.size]));
  const relocations = [];
  for (const rel of image.relocations) {
    if (typeof rel.address !== 'bigint') continue;
    // REG-MCP-ELF-STRING-DISPLAY: TLSDESC covers two words; text at
    // destination + 10 is relocated too. Unknown-size COPY (or an
    // otherwise unbounded relocation) cannot prove any later byte stable.
    const width = rel.type == null && rel.source === 'PT_DYNAMIC-RELR'
      ? 8n : relocationFieldWidth(183, rel.type, image.bits);
    if (width === 0n) continue;
    const end = width == null ? ELF64_ADDRESS_END : rel.address + width;
    if (rodata(rel.address, end)) relocations.push([rel.address, end]);
  }
  const conflicts = relocations.map(span => span.slice());
  for (const sym of image.symbols) {
    if (sym.defined === true && sym.stub !== true) imports.delete(sym.name);
    // Keep named objects as data, including a printable suffix of an array.
    if (sym.defined !== false && typeof sym.address === 'bigint' && /^[A-Za-z_]\w*$/.test(sym.name)) {
      const end = sym.address + (sym.size > 0 ? BigInt(sym.size) : 1n);
      if (rodata(sym.address, end)) conflicts.push([sym.address, end]);
    }
  }
  const overlapsConflict = overlapLookup(conflicts);
  const lookup = {
    bytes, strings, imports, byAddress, overlapsRelocation:overlapLookup(relocations),
    // Short strings ("one", "two") may be below the search index cutoff.
    // Only a checked relative table supplies independent address evidence.
    tableStringAt: address => verifiedString(image, bytes, byAddress.get(address), address, overlapsConflict),
    stringAt: (address) => {
      if (!byAddress.has(address)) return null;
      if (!verified.has(address)) verified.set(address, verifiedString(image, bytes, byAddress.get(address), address, overlapsConflict));
      return verified.get(address);
    },
  };
  LOOKUP_BY_IMAGE.set(image, lookup);
  return lookup;
}

// REG-MCP-ELF-STRING-TABLE: a linked name_of loaded 8-byte pointers
// from names[2], but both single-slot and masked reads displayed surrounding
// ELF bytes. Reconstruct only a named, immutable, exactly bounded object when
// every entry is a validated string VA; never infer a runtime array index.
function boundedStringTable(read, root, aliasOffset, image, bytes, lookup) {
  if (image.metadata.type !== 2 || image.endian !== 'little') return null;
  const m = TABLE_BASE.exec(root);
  const baseVA = m ? BigInt('0x' + m[1]) : null;
  const masked = read.variable != null;
  const off = masked ? BigInt(read.offset) : BigInt(read.index) * 8n;
  const aliasesMatch = read.base !== root;
  // The generated backing identifier itself points before the ELF object
  // when its reconstructed array has a nonzero alignment prefix.
  if (!aliasesMatch && root.startsWith('__hex_unk_ro_') && baseVA != null && (baseVA & 15n) !== 0n) return null;
  const baseAddress = !m || aliasesMatch ? null : baseVA + off;
  const candidates = image.symbols.filter(sym =>
    sym.kind === 'object' && sym.defined === true && typeof sym.address === 'bigint' &&
    /^[A-Za-z_]\w*$/.test(sym.name) && typeof sym.size === 'bigint' &&
    (baseAddress != null ? (masked ? sym.address === baseAddress :
      sym.address <= baseAddress && baseAddress + 8n <= sym.address + sym.size) : sym.name === read.base));
  if (candidates.length !== 1) return null;
  const [object] = candidates;
  const { address, size, name } = object;
  if (RESERVED_C_POSIX_GLOBAL_NAMES.has(name)) return null;
  if (address % 8n !== 0n || size < 16n || size > 64n || size % 8n !== 0n) return null;
  if (aliasesMatch && (baseVA == null ||
      aliasOffset !== address - baseVA + (baseVA & 15n))) return null;
  if (baseAddress == null && masked && off !== 0n) return null;
  if (baseAddress != null && (baseAddress - BigInt(address)) % 8n !== 0n) return null;
  const index = baseAddress != null ? (baseAddress - BigInt(address)) / 8n : read.index;
  if (index < 0n || index >= size / 8n || (masked && read.index >= size / 8n)) return null;

  const end = address + size;
  if (image.symbols.some(other => other !== object && other.kind === 'object' &&
      other.defined === true && typeof other.address === 'bigint' && typeof other.size === 'bigint' &&
      spanOverlaps(other, address, end))) return null;
  const sections = image.sections.filter(sec => sec.perms.read && spanOverlaps(sec, address, end));
  if (sections.length !== 1) return null;
  const [sec] = sections;
  if (!RO_DATA.test(sec.name) || sec.type !== 1 || sec.source !== 'section-header' ||
      sec.index !== object.sectionIndex || sec.perms.execute || sec.perms.write ||
      address < sec.address || end > sec.address + sec.size || end > sec.address + sec.fileSize) return null;
  const offset = sec.fileOffset + (address - sec.address);
  if (offset + size > BigInt(bytes.length) || lookup.overlapsRelocation(address, end)) return null;
  const loads = image.segments.filter(seg => seg.source === 'PT_LOAD' && spanOverlaps(seg, address, end));
  if (loads.length !== 1) return null;
  const [seg] = loads;
  if (!seg.perms.read || seg.perms.write || address < seg.address || end > seg.address + seg.fileSize ||
      seg.fileOffset + address - seg.address !== offset) return null;
  const data = bytes.subarray(Number(offset), Number(offset + size));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const notes = [];
  const values = [];
  for (let i = 0; i < data.length / 8; i++) {
    const va = view.getBigUint64(i * 8, true);
    const text = lookup.stringAt(va);
    if (text == null) return null;
    const addr = '0x' + va.toString(16);
    values.push(addr + 'ULL');
    notes.push('[' + i + '] = ' + addr + ': ' + cStringLiteral(text));
  }
  const indexExpr = masked ? '(' + read.variable + ' & ' + read.index.toString() + ')' : index.toString();
  return {
    name,
    line:'    return ' + name + '[' + indexExpr + ']; // ' +
      name + ' @ 0x' + address.toString(16) + ' ' + notes.join('; '),
    declaration:'static const uint64_t ' + name + '[' + values.length + '] = { ' + values.join(', ') + ' };',
  };
}

// REG-ELF-REL32-STRINGS (#10101). Clang can lower a guarded string
// lookup to base + sign_extend_32(table[i]). The linker may remove even
// the table symbol. Require the complete unsigned bound and check every
// slot in the same immutable file mapping before projecting the array.
function relativeStrings(lines, i, roots, image, bytes, lookup) {
  const read = /^(\s*)return \(uint64_t\)(unk_([0-9a-fA-F]{1,16})) \+ \*\(int32_t \*\)\(\(uint64_t\)\2 \+ 4ULL \* (a\d+)\);$/.exec(lines[i]);
  if (!read || !roots.has(read[2]) || image.metadata.type !== 2 || image.endian !== 'little') return null;
  const [, indent, base, hex, arg] = read;
  const guard = /^\s*if \( (a\d+) > ([0-9]|1[0-5]) \)$/.exec(lines[i-2]);
  const fallback = /^\s*return \(uint64_t\)(unk_([0-9a-fA-F]{1,16})) \+ ([1-9]\d{0,4});$/.exec(lines[i-1]);
  if (!guard || guard[1] !== arg || !fallback || !roots.has(fallback[1]) ||
      lines[i-3] !== '{' || !lines[i-4]?.endsWith('(uint32_t ' + arg + ')') || lines[i+1] !== '}') return null;
  const count = Number(guard[2]) + 1;
  const start = BigInt('0x'+hex), end = start + BigInt(4*count);
  const other = BigInt('0x'+fallback[2]) + BigInt(fallback[3]);
  const defaultText = lookup.stringAt(other);
  if (defaultText == null || (start & 3n) || lookup.overlapsRelocation(start, end)) return null;
  const sections = image.sections.filter(s => s.perms.read && spanOverlaps(s, start, end));
  const loads = image.segments.filter(s => s.source === 'PT_LOAD' && spanOverlaps(s, start, end));
  const [s] = sections, [load] = loads;
  if (sections.length !== 1 || loads.length !== 1 || s.source !== 'section-header' ||
      !RO_DATA.test(s.name) || s.type !== 1 || s.perms.write || s.perms.execute ||
      start < s.address || end > s.address+s.size || end > s.address+s.fileSize ||
      !load.perms.read || load.perms.write || start < load.address || end > load.address+load.fileSize ||
      end > load.address+load.size || s.fileOffset-s.address !== load.fileOffset-load.address ||
      end-s.address+s.fileOffset > BigInt(bytes.length)) return null;
  const offset = Number(start-s.address+s.fileOffset);
  const view = new DataView(bytes.buffer, bytes.byteOffset+offset, count*4);
  const texts = [];
  for (let k=0; k<count; ++k) {
    const target = start + BigInt(view.getInt32(4*k, true));
    if (target >= start && target < end) return null;
    const text = lookup.tableStringAt(target);
    if (text == null) return null;
    texts.push(cStringLiteral(text));
  }
  const name = 'strings_' + hex;
  if (lines.some(l => l.includes(name))) return null;
  return { signature:lines[i-4], roots:[roots.get(base), roots.get(fallback[1])],
    declaration:'static const char *const ' + name + '[] = { ' + texts.join(', ') + ' }; // relative table @ 0x' + hex,
    fallback:indent + '    return ' + cStringLiteral(defaultText) + '; // string @ 0x' + other.toString(16),
    result:indent + 'return ' + name + '[' + arg + '];' };
}

// Split only top-level call arguments, not casts, subscripts or literals.
function callOperands(code, from) {
  const operands = [];
  let depth = 0;
  let lo = from;
  for (let i = from; i < code.length; ++i) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') ++depth;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return ch === ')' ? [...operands, [lo, i]] : [];
      --depth;
    } else if (ch === ',' && depth === 0) {
      operands.push([lo, i]);
      lo = i + 1;
    }
  }
  return [];
}

function maskLine(line, state) {
  const next = scanLineCodeState(line, state.inBlockComment);
  state.inBlockComment = next.nextInBlockComment;
  return Array.from({ length: line.length }, (_, i) => next.mask[i] ? line[i] : ' ').join('');
}


// Display only: a named object passed directly to the exact imported memcpy
// may include a text prefix and unrelated (nontext) fields. Never replace it
// with a string literal or infer a source type.
function findReadonlyCopy(lines, declarationRows, image) {
  if (image.endian !== 'little' || !image.imports.some(x => x.name === 'memcpy') ||
      image.symbols.some(s => s.name === 'memcpy' && s.defined === true && s.stub !== true)) return null;
  const state = { inBlockComment:false };
  let externRow = -1;
  let call = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mask = maskLine(line, state).trim();
    // Accept only the prelude forms that the producer emits and that we
    // recognized above. No macros, continuations, or token pasting can
    // create a call or hide another binding.
    if (/(?:\\|\?\?\/)\s*$/.test(line) || /%:|\?\?[=\/]/.test(mask)) return null;
    if (mask.startsWith('#') && !/^#include <stdint\.h>$/.test(mask)) {
      const alias = declarationRows.has(i) && ALIAS.exec(mask);
      if (!alias || !/^(?:0|[1-9]\d*)$/.test(alias[3])) return null;
    }
    if (!/\bmemcpy\b/.test(mask)) continue;
    if (externRow < 0 && !call && COPY_IMPORT.test(mask)) {
      externRow = i;
      continue;
    }
    const exact = COPY_CALL.exec(line);
    if (externRow < 0 || call || !exact || !COPY_CALL.test(mask)) return null;
    // REG-MCP-ELF-READONLY-COPY-DISPLAY: pointer results assigned to
    // X-register temporaries are printed as ((uint64_t)memcpy(...)).
    const [, head, cast, expr, tail, length, closeCast] = exact;
    if (Boolean(cast) !== Boolean(closeCast)) return null;
    const staticSource = COPY_STATIC_SOURCE.exec(expr);
    if (staticSource) {
      const [, base, va, offset] = staticSource;
      const delta = BigInt(offset);
      if (delta > 65536n) return null;
      call = { base, address:BigInt('0x' + va) + delta, offset:delta, head, tail, size:BigInt(length), row:i };
    } else {
      if (expr === 'memcpy' || /^(?:unk_|__hex_)/.test(expr)) return null;
      call = { base:expr, name:expr, size:BigInt(length), row:i };
    }
  }
  return call;
}

function boundedReadonlyCopy(read, root, group, aliasOffset, image, bytes, lookup, lines) {
  const { size } = read;
  if (size < 2n || size > 64n) return null;
  const named = image.symbols.filter(s => s.defined === true && (read.name != null
    ? s.name === read.name : s.kind === 'object' && s.address === read.address));
  if (named.length !== 1) return null;
  const [object] = named;
  const { address, name } = object;
  if (object.kind !== 'object' || typeof address !== 'bigint' || object.size !== size ||
      typeof name !== 'string' || !/^[A-Za-z_]\w*$/.test(name) ||
      /^(?:unk_|__hex_)/.test(name) || RESERVED_C_POSIX_GLOBAL_NAMES.has(name) ||
      image.symbols.some(s => s !== object && s.defined === true && s.name === name)) return null;
  const end = address + size;
  if (image.symbols.some(s => s !== object && s.kind === 'object' && s.defined === true &&
      typeof s.address === 'bigint' && typeof s.size === 'bigint' && spanOverlaps(s, address, end))) return null;
  const sections = image.sections.filter(s => s.perms.read && spanOverlaps(s, address, end));
  if (sections.length !== 1) return null;
  const [sec] = sections;
  if (!RO_DATA.test(sec.name) || sec.type !== 1 || sec.source !== 'section-header' ||
      sec.index !== object.sectionIndex || sec.perms.execute || sec.perms.write ||
      address < sec.address || end > sec.address + sec.size || end > sec.address + sec.fileSize) return null;
  const file = sec.fileOffset + address - sec.address;
  if (file < 0n || file + size > BigInt(bytes.length) || lookup.overlapsRelocation(address, end)) return null;
  const loads = image.segments.filter(seg => seg.source === 'PT_LOAD' && spanOverlaps(seg, address, end));
  if (loads.length !== 1) return null;
  const [load] = loads;
  if (!load.perms.read || load.perms.write || address < load.address ||
      end > load.address + load.fileSize || load.fileOffset + address - load.address !== file) return null;
  const data = bytes.subarray(Number(file), Number(file + size));
  const text = decodeCString(data);
  const hit = lookup.byAddress.get(address);
  if (!text || !hit || hit.section !== sec.name ||
      (hit.text !== text && hit.text !== text.replace(/[\r\n\t]+$/, ''))) return null;

  if (read.offset != null) {
    // The producer's cast may start at a page backing, not the linked object.
    // For this exact expression the displayed root has no alignment prefix.
    if (root !== read.base || aliasOffset != null || ((address - read.offset) & 15n) !== 0n) return null;
  } else if (root === name) {
    if ((address & 15n) !== 0n || aliasOffset != null) return null;
  } else {
    const base = /^__hex_unk_ro_([0-9a-fA-F]{1,16})$/.exec(root);
    if (!base || aliasOffset == null) return null;
    const start = BigInt('0x' + base[1]);
    if (start > address || aliasOffset !== address - start + (start & 15n)) return null;
  }
  const rows = [...group.rows];
  const [first] = rows;
  const head = BACKING.exec(lines[first]);
  const literalBytes = rows
    .filter(r => !ALIAS.test(lines[r]))
    .flatMap(r => (r === first ? lines[r].slice(head[0].length) : lines[r]).match(/0x[0-9a-fA-F]{2}/g) ?? []);
  const start = Number(aliasOffset ?? read.offset ?? 0n);
  const extent = /\[(0|[1-9]\d*)\] = \{$/.exec(head[0]);
  if (!extent || Number(extent[1]) !== literalBytes.length || literalBytes.length < start + data.length || data.some((byte, i) =>
    byte !== Number(literalBytes[start + i]))) return null;
  const values = Array.from(data, value => '0x' + value.toString(16).padStart(2, '0'));
  return {
    name,
    declaration:'_Alignas(16) static const uint8_t ' + name + '[' + values.length + '] = { ' +
      values.join(', ') + ' }; // source @ 0x' + address.toString(16) +
      '; NUL-terminated byte prefix: ' + cStringLiteral(text),
  };
}

// REG-MCP-ELF-STRING-DISPLAY: an ADR or ADRP+ADD passed to `puts` or
// returned from `name_of` was displayed with an ELF-header byte array in an
// AArch64 linked ELF even though search_symbols found its concrete .rodata VA.
// Only recognize complete operands from the IR v2 printer; "unk_N + runtime
// offset", memory operations, and unmatched/ambiguous VAs keep their backing.
// Regression: tests/hex-ida-mcp.test.mjs.
export function projectElfStringDisplay(code, { image, bytes, strings, textConsumers }) {
  if (image?.format !== 'elf' || image.arch !== 'arm64' || image.bits !== 64 ||
      (image.metadata.type !== 2 && image.metadata.type !== 3) ||
      image.metadata.programDynamicPartial === true || image.metadata.elfMetadata?.complete === false ||
      (!code.includes('unk_') && !code.includes('_Alignas(16) static const uint8_t '))) return code;
  const lines = code.split('\n');
  const groups = new Map();
  const rootFor = new Map();
  const aliasOffsets = new Map();
  const declarationRows = new Set();
  // Materializer emits these _Alignas arrays and contiguous #define aliases
  // in the prelude. Do not hide arbitrary user or writable declarations.
  for (let i = 0; i < lines.length && lines[i] !== '{'; i++) {
    const array = BACKING.exec(lines[i]);
    if (array) {
      let end = i;
      const first = lines[i].slice(array[0].length).trim();
      if (first.endsWith('};')) {
        if (!HEX_BYTES.test(first.slice(0, -2))) continue;
      } else {
        if (first) continue;
        while (++end < lines.length && HEX_BYTES.test(lines[end])) {}
        if (lines[end] !== '};') continue;
      }
      const root = array[1];
      if (rootFor.has(root)) return code;
      const rows = new Set();
      for (let j = i; j <= end; ++j) { rows.add(j); declarationRows.add(j); }
      groups.set(root, { rows, names: new Set([root]) });
      rootFor.set(root, root);
      i = end;
    } else {
      const alias = ALIAS.exec(lines[i]);
      if (!alias || !groups.has(alias[2])) continue;
      if (rootFor.has(alias[1])) return code;
      groups.get(alias[2]).rows.add(i);
      groups.get(alias[2]).names.add(alias[1]);
      declarationRows.add(i);
      rootFor.set(alias[1], alias[2]);
      aliasOffsets.set(alias[1], BigInt(alias[3]));
    }
  }
  if (!groups.size) return code;
  const lookup = lookupFor(image, bytes, strings);
  const { imports, stringAt } = lookup;
  const tableReads = [];
  const codeLines = code.includes('4ULL *') ? lines.slice() : null;
  let relative = null;
  const touched = new Set();
  const checked = new Set();
  const state = { inBlockComment:false };
  let ptrReturn = false;
  let inBody = false;
  const integerLocals = new Set();
  const qLocals = new Set();
  let stagedChecks = 0;
  const qCopy = /^(\s*)__hex_a64_store_q\((\(void \*\)\(\(uint64_t\)\w+ \+ \d+\)), __hex_a64_load_q\(\(void \*\)\(\(uint64_t\)(unk_([a-fA-F0-9]{1,16})) \+ (\d{1,5})\)\)\);$/;
  for (let i = 0; i < lines.length; i++) {
    if (declarationRows.has(i)) continue;
    const line = lines[i];
    const mask = maskLine(line, state);
    if (mask === '{' && i > 0) {
      inBody = true;
      integerLocals.clear();
      qLocals.clear();
      ptrReturn = /^[\w ]+\*\s*[A-Za-z_]\w*\([^;]*\)$/.test(lines[i - 1]);
      continue;
    }
    if (!inBody) continue;
    if (codeLines && !relative && mask.includes('4ULL *') && line === mask) {
      relative = relativeStrings(codeLines, i, rootFor, image, bytes, lookup);
      if (relative) {
        for (const root of relative.roots) touched.add(root);
        lines[i-1] = relative.fallback;
        lines[i] = relative.result;
        continue;
      }
    }
    // REG-ELF-Q-COPY: a single Q load/store preserves exactly 16 bytes,
    // including NUL. Never manufacture padding from a shorter string.
    let q = line === mask && qCopy.exec(mask);
    let staged = false;
    // PR10314-Q-COPY-STAGING (hex-ida-mcp): stricter integer forwarding
    // can preserve an adjacent full-width Q load/store temporary.
    // Join only the old exact qCopy spelling; keep stringAt and rootFor
    // validation identical. The private temporary has one uninitialized
    // top-level uint128 declaration, one complete definition, one complete use.
    // Count original tokens (even comments may conservatively veto).
    const qDecl = line === mask && /^    unsigned __int128 ([A-Za-z_]\w*);$/.exec(mask);
    if (qDecl) qLocals.add(qDecl[1]);
    if (!q && line === mask && stagedChecks < MAX_ADDRESS_CHECKS && i + 1 < lines.length) {
      const load = /^(    )([A-Za-z_]\w*) = (__hex_a64_load_q\(.*\));$/.exec(mask);
      const store = load && qLocals.has(load[2]) &&
        /^(\s*)__hex_a64_store_q\((.*), ([A-Za-z_]\w*)\);$/.exec(lines[i + 1]);
      if (store && store[1] === load[1] && store[3] === load[2]) {
        const joined = qCopy.exec(store[1] + '__hex_a64_store_q(' + store[2] + ', ' + load[3] + ');');
        if (joined) {
          stagedChecks++;
          const uses = new RegExp('\\b' + load[2] + '\\b', 'g');
          // Exactly three matches anywhere in the original unit; a
          // fourth, including a shadow or another read, leaves it alone.
          if (uses.test(code) && uses.test(code) && uses.test(code) && !uses.test(code)) {
            q = joined;
            staged = true;
          }
        }
      }
    }
    if (q && rootFor.has(q[3])) {
      const va = BigInt('0x'+q[4]) + BigInt(q[5]);
      const text = stringAt(va);
      if (text && /^[ -~]{15}$/.test(text)) {
        if (staged) lines[i++] = '';
        lines[i] = q[1] + '__builtin_memcpy(' + q[2] + ', ' + cStringLiteral(text) + ', 16); // source @ 0x' + va.toString(16);
        touched.add(rootFor.get(q[3]));
        continue;
      }
    }
    const indexed = TABLE_CONST.exec(mask);
    const masked = indexed ? null : TABLE_MASK.exec(mask);
    const tableBase = indexed?.[1] ?? masked?.[1];
    if (tableBase && rootFor.has(tableBase) && tableReads.length < 8) {
      tableReads.push({
        row:i, base:tableBase,
        index:BigInt(indexed?.[2] ?? masked[4]),
        ...(masked ? { variable:masked[3], offset:BigInt(masked[2] ?? 0) } : {}),
      });
    }
    const decl = /^\s*uint64_t\s+([A-Za-z_]\w*)\s*;\s*$/.exec(mask);
    if (decl) integerLocals.add(decl[1]);
    if (!mask.includes('unk_')) continue;
    // Comments/literals in the operand itself must not be discarded.
    const notes = [];
    const rewriteExact = (lo, hi, literal) => {
      const expr = line.slice(lo, hi);
      const i = INTEGER_ADDRESS.exec(expr);
      // REG-ELF-PRINTF-CONST (tests/hex-ida-mcp.test.mjs): a typed
      // printf now receives (const char *)((uint64_t)unk_0 + 941).
      // Only unwrap that single cast for a known text parameter.
      const addressExpr = literal ? expr.replace(/^\s*\(const char\s*\*\)(?=\s*(?:unk_|\(\(uint64_t\)))/, '') : expr;
      const p = i ? null : EXACT_ADDRESS.exec(addressExpr);
      const b = i || p ? null : BYTE_ADDRESS.exec(expr);
      const ident = i?.[1] ?? p?.[1] ?? p?.[2] ?? b?.[1];
      if (!ident) return expr;
      const root = rootFor.get(ident);
      if (!root) return expr;
      const offset = i?.[2] ?? p?.[3] ?? b?.[2];
      const address = BigInt('0x' + ident.slice(4)) + (offset ? BigInt(offset) : 0n);
      if (!checked.has(address) && checked.size >= MAX_ADDRESS_CHECKS) return expr;
      checked.add(address);
      const decoded = stringAt(address);
      if (decoded == null) return expr;
      touched.add(root);
      const va = '0x' + address.toString(16);
      // An O0 spill or opaque argument that was uint64_t is still a value,
      // not a guessed char pointer. Literal displays also keep their VA.
      notes.push(literal ? 'string @ ' + va : va + ': ' + cStringLiteral(decoded));
      const rendered = literal ? cStringLiteral(decoded) : (i ? '(uint64_t)' : '(void *)') + va;
      return /^\s*/.exec(expr)[0] + rendered + /\s*$/.exec(expr)[0];
    };
    const rewriteOperand = (lo, hi, literal) => {
      const operand = mask.slice(lo, hi);
      const q = operand.indexOf('?');
      const colon = operand.indexOf(':');
      if (q >= 0 && colon > q && !/[?:]/.test(operand.slice(colon + 1)) &&
          !/[?:]/.test(operand.slice(q + 1, colon))) {
        return line.slice(lo, lo + q + 1) + rewriteExact(lo + q + 1, lo + colon, false) +
          ':' + rewriteExact(lo + colon + 1, hi, false);
      }
      return rewriteExact(lo, hi, literal);
    };
    const call = /^\s*(?:return\s+|[A-Za-z_]\w*\s*=\s*)?([A-Za-z_]\w*)\s*\(/.exec(mask);
    if (call && !NONCALLS.has(call[1]) && /;\s*$/.test(mask)) {
      const argv = callOperands(mask, call[0].length);
      const at = call[1] === 'memcpy' && argv.length === 3 ? 1 : 0;
      if (argv[at]) {
        const [lo, hi] = argv[at];
        const importedText = at === 0 && (imports.has(call[1]) || textConsumers?.has(call[1]));
        lines[i] = line.slice(0, lo) + rewriteOperand(lo, hi, importedText) + line.slice(hi);
      }
    } else {
      const assignment = /^\s*([A-Za-z_]\w*)\s*=\s*/.exec(mask);
      const ret = /^\s*return\s+/.exec(mask);
      const end = mask.lastIndexOf(';');
      // REG-DISPLAY-FOLD: `return (uint64_t)unk_200000 + 349;` replaced
      // `v9 = (uint64_t)unk_200000 + 349; return v9;` and stays an integer.
      const intReturn = ret && !ptrReturn && end >= ret[0].length && INTEGER_ADDRESS.test(mask.slice(ret[0].length, end));
      const head = assignment && integerLocals.has(assignment[1]) ? assignment : ptrReturn || intReturn ? ret : null;
      if (head && end >= head[0].length && !mask.slice(end + 1).trim()) {
        lines[i] = line.slice(0, head[0].length) + rewriteOperand(head[0].length, end, false) + line.slice(end);
      }
    }
    if (notes.length) lines[i] += ` // ${notes.join('; ')}`;
  }
  const copyRead = code.includes(' memcpy(') ? findReadonlyCopy(lines, declarationRows, image) : null;
  if (!touched.size && !tableReads.length && !copyRead) return code;

  // Check uses after all rewrites, including constructor references and
  // any other aliases of the same array. One surviving use keeps the group.
  const referenced = new Map();
  state.inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    if (declarationRows.has(i)) continue;
    for (const [ident] of maskLine(lines[i], state).matchAll(/\b[A-Za-z_]\w*\b/g)) {
      referenced.set(ident, (referenced.get(ident) ?? 0) + 1);
    }
  }
  const hide = new Set();
  for (const root of touched) {
    const g = groups.get(root);
    if ([...g.names].some(ident => referenced.has(ident))) continue;
    for (const row of g.rows) hide.add(row);
  }
  for (const read of tableReads) {
    const root = rootFor.get(read.base);
    const g = groups.get(root);
    // Do not hide/rebase an object when any address escapes or another
    // member of the backing group remains live.
    if ([...g.names].some(name => (referenced.get(name) ?? 0) !== (name === read.base ? 1 : 0))) continue;
    const table = boundedStringTable(read, root, aliasOffsets.get(read.base), image, bytes, lookup);
    if (!table || (table.name !== read.base && (referenced.has(table.name) || rootFor.has(table.name)))) continue;
    const [first] = g.rows;
    if (hide.has(first)) continue;
    for (const row of g.rows) if (row !== first) hide.add(row);
    lines[first] = table.declaration;
    lines[read.row] = table.line;
  }
  if (copyRead && rootFor.has(copyRead.base)) {
    const root = rootFor.get(copyRead.base);
    const group = groups.get(root);
    const [first] = group.rows;
    if (BACKING.test(lines[first]) && !hide.has(first) && [...group.names].every(name =>
      (referenced.get(name) ?? 0) === (name === copyRead.base ? 1 : 0))) {
      const copy = boundedReadonlyCopy(copyRead, root, group, aliasOffsets.get(copyRead.base), image, bytes, lookup, lines);
      if (copy && (copy.name === copyRead.base || (!referenced.has(copy.name) && !rootFor.has(copy.name)))) {
        for (const row of group.rows) if (row !== first) hide.add(row);
        lines[first] = copy.declaration;
        if (copyRead.offset != null) lines[copyRead.row] = copyRead.head + '(void *)' + copy.name + copyRead.tail;
      }
    }
  }
  const output = lines.filter((_, i) => !hide.has(i));
  if (relative) {
    const sig = output.indexOf(relative.signature);
    if (sig >= 0) output[sig] = output[sig].replace(/^int64_t /, 'const char *');
    output.unshift(relative.declaration);
  }
  return output.join('\n');
}
