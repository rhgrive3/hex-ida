/** Exact ELF string references for display; never transform re-executable C. */
import { cStringLiteral, decodeCString, MAX_STRING_BYTES } from './string-literals.js';
import { scanLineCodeState } from './wasm-user-overlay.js';
import { relocationFieldWidth } from '../binary/elf-relocation-target.js';

const RO_DATA = /^\.rodata(?:\.|$)/;
const UNK = 'unk_[0-9a-fA-F]{1,16}';
const EXACT_ADDRESS = new RegExp(`^\\s*(?:\\(void\\s*\\*\\)\\s*)?(?:(${UNK})|\\(\\(uint64_t\\)(${UNK})\\s*\\+\\s*(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})\\))\\s*$`);
const BACKING = /^_Alignas\(16\) static const uint8_t (unk_[0-9a-fA-F]+|__hex_unk_ro_[0-9a-fA-F]+)\[\d+\] = \{/;
const HEX_BYTES = /^(?:\s*0x[0-9a-fA-F]{2},)*\s*0x[0-9a-fA-F]{2},?\s*$/;
const ALIAS = new RegExp(`^#define (${UNK}) \\(\\b(__hex_unk_ro_[0-9a-fA-F]+) \\+ \\d+\\)$`);
const NONCALLS = new Set(['if', 'for', 'while', 'switch', 'sizeof', 'return']);
const LIBC_TEXT_FIRST = new Set(['printf', 'puts']); // exact imported names, not user functions
const LOOKUP_BY_IMAGE = new WeakMap();
const MAX_ADDRESS_CHECKS = 64;
const ELF64_ADDRESS_END = 1n << 64n;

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
  if (!hit) return null;
  const matching = image.sections.filter(s => s.perms.read && spanOverlaps(s, address, address + 1n));
  if (matching.length !== 1) return null;
  const [s] = matching;
  if (!RO_DATA.test(s.name) || s.name !== hit.section || s.type !== 1 ||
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
  if (decoded !== hit.text && decoded.replace(/[\r\n\t]+$/, '') !== hit.text) return null;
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
  const conflicts = [];
  for (const rel of image.relocations) {
    if (typeof rel.address !== 'bigint') continue;
    // REG-MCP-ELF-STRING-DISPLAY: TLSDESC covers two words; text at
    // destination + 10 is relocated too. Unknown-size COPY (or an
    // otherwise unbounded relocation) cannot prove any later byte stable.
    const width = rel.type == null && rel.source === 'PT_DYNAMIC-RELR'
      ? 8n : relocationFieldWidth(183, rel.type, image.bits);
    if (width === 0n) continue;
    const end = width == null ? ELF64_ADDRESS_END : rel.address + width;
    if (rodata(rel.address, end)) conflicts.push([rel.address, end]);
  }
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
    bytes, strings, imports,
    stringAt: (address) => {
      if (!byAddress.has(address)) return null;
      if (!verified.has(address)) verified.set(address, verifiedString(image, bytes, byAddress.get(address), address, overlapsConflict));
      return verified.get(address);
    },
  };
  LOOKUP_BY_IMAGE.set(image, lookup);
  return lookup;
}

function firstOperandEnd(code, from) {
  let depth = 0;
  for (let i = from; i < code.length; ++i) {
    if (code[i] === '(' || code[i] === '[') ++depth;
    if (code[i] === ')' || code[i] === ']') {
      if (depth === 0) return i;
      --depth;
    } else if (code[i] === ',' && depth === 0) return i;
  }
  return -1;
}

function maskLine(line, state) {
  const next = scanLineCodeState(line, state.inBlockComment);
  state.inBlockComment = next.nextInBlockComment;
  return Array.from({ length: line.length }, (_, i) => next.mask[i] ? line[i] : ' ').join('');
}

// REG-MCP-ELF-STRING-DISPLAY: an ADR or ADRP+ADD passed to `puts` or
// returned from `name_of` was displayed with an ELF-header byte array in an
// AArch64 linked ELF even though search_symbols found its concrete .rodata VA.
// Only recognize complete operands from the IR v2 printer; "unk_N + runtime
// offset", memory operations, and unmatched/ambiguous VAs keep their backing.
// Regression: tests/hex-ida-mcp.test.mjs.
export function projectElfStringDisplay(code, { image, bytes, strings }) {
  if (image?.format !== 'elf' || image.arch !== 'arm64' || image.bits !== 64 ||
      (image.metadata.type !== 2 && image.metadata.type !== 3) ||
      image.metadata.programDynamicPartial === true || image.metadata.elfMetadata?.complete === false ||
      !code.includes('unk_')) return code;
  const lines = code.split('\n');
  const groups = new Map();
  const rootFor = new Map();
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
    }
  }
  if (!groups.size) return code;
  const { imports, stringAt } = lookupFor(image, bytes, strings);
  const touched = new Set();
  const checked = new Set();
  const state = { inBlockComment:false };
  let ptrReturn = false;
  let inBody = false;
  for (let i = 0; i < lines.length; i++) {
    if (declarationRows.has(i)) continue;
    const line = lines[i];
    const mask = maskLine(line, state);
    if (mask === '{' && i > 0) {
      inBody = true;
      ptrReturn = /^[\w ]+\*\s*[A-Za-z_]\w*\([^;]*\)$/.test(lines[i - 1]);
      continue;
    }
    if (!inBody || !mask.includes('unk_')) continue;
    // Comments/literals in the operand itself must not be discarded.
    const notes = [];
    const rewrite = (lo, hi, literal) => {
      const expr = line.slice(lo, hi);
      const m = EXACT_ADDRESS.exec(expr);
      if (!m) return expr;
      const ident = m[1] ?? m[2];
      const root = rootFor.get(ident);
      if (!root) return expr;
      const address = BigInt('0x' + ident.slice(4)) + (m[3] ? BigInt(m[3]) : 0n);
      if (!checked.has(address) && checked.size >= MAX_ADDRESS_CHECKS) return expr;
      checked.add(address);
      const decoded = stringAt(address);
      if (decoded == null) return expr;
      touched.add(root);
      // A known-name library call displays text but keeps its original
      // address visible too; imported symbols can still be interposed.
      notes.push(literal ? `string @ 0x${address.toString(16)}` :
        `0x${address.toString(16)}: ${cStringLiteral(decoded)}`);
      return /^\s*/.exec(expr)[0] +
        (literal ? cStringLiteral(decoded) : `(void *)0x${address.toString(16)}`) +
        /\s*$/.exec(expr)[0];
    };
    const call = /^\s*(?:return\s+)?([A-Za-z_]\w*)\s*\(/.exec(mask);
    if (call && !NONCALLS.has(call[1]) && /\);\s*$/.test(mask)) {
      const end = firstOperandEnd(mask, call[0].length);
      if (end >= 0) {
        const importedText = imports.has(call[1]) && LIBC_TEXT_FIRST.has(call[1]);
        lines[i] = line.slice(0, call[0].length) + rewrite(call[0].length, end, importedText) + line.slice(end);
      }
    } else if (ptrReturn) {
      const ret = /^\s*return\s+/.exec(mask);
      const end = mask.lastIndexOf(';');
      if (!ret || end < ret[0].length || mask.slice(end + 1).trim()) continue;
      const q = mask.indexOf('?', ret[0].length);
      const colon = mask.indexOf(':', q + 1);
      if (q >= 0 && colon > q && !/[?:]/.test(mask.slice(colon + 1, end))) {
        lines[i] = line.slice(0, q + 1) + rewrite(q + 1, colon, false) + ':' +
          rewrite(colon + 1, end, false) + line.slice(end);
      } else if (q < 0) {
        lines[i] = line.slice(0, ret[0].length) + rewrite(ret[0].length, end, false) + line.slice(end);
      }
    }
    if (notes.length) lines[i] += ` // ${notes.join('; ')}`;
  }
  if (!touched.size) return code;

  // Check uses after all rewrites, including constructor references and
  // any other aliases of the same array. One surviving use keeps the group.
  const referenced = new Set();
  state.inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    if (declarationRows.has(i)) continue;
    for (const [ident] of maskLine(lines[i], state).matchAll(/\b[A-Za-z_]\w*\b/g)) referenced.add(ident);
  }
  const hide = new Set();
  for (const root of touched) {
    const g = groups.get(root);
    if ([...g.names].some(ident => referenced.has(ident))) continue;
    for (const row of g.rows) hide.add(row);
  }
  return lines.filter((_, i) => !hide.has(i)).join('\n');
}
