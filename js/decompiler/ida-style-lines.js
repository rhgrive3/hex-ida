// @ts-check

// JS fallback and WASM share the input line format and source tracking.
export function lineText(item) {
  return typeof item === 'string' ? item : String(item?.text ?? '');
}

// REG-IDA-BODY-INDENT (tests/wasm-phase15-ida-style-full-parity.test.mjs):
// Sending `  uint64 x8 = 0;` as depth zero prevents WASM from recognizing
// a body declaration. Decode the same input depth before either pipeline.
export function detectIndentUnit(lines) {
  if (!Array.isArray(lines)) return 4;
  let minPos = Infinity;
  for (let i = 0; i < lines.length; i++) {
    const item = lines[i];
    if (typeof item === 'object' && item && Number.isInteger(item.indent)) return 4;
    const text = lineText(item);
    if (!text || text.trim() === '') continue;
    const ws = /^\s*/.exec(text)[0];
    if (!ws || ws.includes('\t')) continue;
    if (ws.length > 0 && ws.length < minPos) minPos = ws.length;
  }
  return minPos === 2 ? 2 : 4;
}

export function lineIndent(item, text, indentUnit) {
  const unit = indentUnit === 2 ? 2 : 4;
  return typeof item === 'object' && item && Number.isInteger(item.indent)
    ? item.indent
    : Math.floor((/^\s*/.exec(text)[0].replace(/\t/g, '    ').length) / unit);
}

// Source arrays precede the line's own fields. Keep the first spelling of each
// string-equivalent value, including numeric zero and BigInt addresses.
export function createLineSourceCollector() {
  const addrList = [];
  const addrSeen = new Set();
  const rowList = [];
  const rowSeen = new Set();
  const addAddr = (a) => {
    if (a === null || a === undefined || a === '') return;
    const k = String(a);
    if (!addrSeen.has(k)) { addrSeen.add(k); addrList.push(a); }
  };
  const addRow = (r) => {
    if (r === null || r === undefined) return;
    const k = String(r);
    if (!rowSeen.has(k)) { rowSeen.add(k); rowList.push(r); }
  };
  const collect = (it) => {
    if (!it || typeof it !== 'object') return;
    if (Array.isArray(it.source?.addresses)) { for (const a of it.source.addresses) addAddr(a); }
    addAddr(it.addr);
    if (Array.isArray(it.source?.rows)) { for (const r of it.source.rows) addRow(r); }
    addRow(it.row);
  };
  return { addrList, rowList, collect };
}

/** @param {any} base @param {any[] | null} extraSrcs */
export function mergeSourceObjects(base, extraSrcs) {
  if (!Array.isArray(extraSrcs) || extraSrcs.length === 0) return base;
  const { addrList, rowList, collect } = createLineSourceCollector();
  collect(base);
  for (const s of extraSrcs) collect(s);
  if (addrList.length === 0 && rowList.length === 0) return base;
  const prevSrc = (base.source && typeof base.source === 'object') ? base.source : {};
  return { ...base, source: { ...prevSrc, addresses: addrList, rows: rowList } };
}

/**
 * REG-LINE-MAP-OPERANDS: `int v2;` and `v2 = a1[8] - a2 * a1[9];` become one
 * line. It is a declaration, and the assignment has the instructions that
 * computed the value. Regression:
 * tests/phase8/provenance/folded-declaration-source.test.mjs.
 * @param {any} declSrc @param {any} assignSrc
 */
export function foldedDeclSource(declSrc, assignSrc) {
  if (!assignSrc || typeof assignSrc !== 'object') return declSrc;
  return { ...assignSrc, kind: declSrc?.kind ?? 'decl' };
}

/** @param {any} src @param {number} indent @param {string} code @param {string} cmt @param {string} kind @param {boolean} blank @param {boolean} usesObjects @param {any[] | null} [extraSrcs] */
export function formatFinalLine(src, indent, code, cmt, kind, blank, usesObjects, extraSrcs = null) {
  const text = blank ? '' : code + (cmt ? (code ? ' ' : '') + cmt : '');
  if (!usesObjects) {
    return blank ? '' : '    '.repeat(Math.max(0, indent)) + text;
  }
  const rawBase = src && typeof src === 'object'
    ? src
    : { row: null, addr: null, note: null, _origIdx: -1 };
  const base = extraSrcs ? mergeSourceObjects(rawBase, extraSrcs) : rawBase;
  return {
    ...base,
    // Keep the decompiler's own line kind: provenance keys (`L<n>:<kind>`) depend on it.
    kind: blank ? 'blank' : (base.kind ?? kind ?? 'stmt'),
    indent,
    text,
  };
}

// Shared spelling rules for pseudocode lines and persisted edits.
const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do',
  'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline',
  'int', 'long', 'register', 'restrict', 'return', 'short', 'signed', 'sizeof',
  'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void',
  'volatile', 'while', '_Bool', '_Complex', '_Imaginary', 'bool', 'true',
  'false', 'NULL', 'nil', 'nullptr', 'class', 'namespace', 'template',
]);

const DISPLAY_RESERVED = new Set([...C_KEYWORDS, ...(
  'alignas alignof bool constexpr false nullptr static_assert thread_local true typeof typeof_unqual ' +
  '_Alignas _Alignof _Atomic _BitInt _Decimal32 _Decimal64 _Decimal128 _Generic _Imaginary _Noreturn _Static_assert _Thread_local ' +
  'and and_eq asm bitand bitor catch char8_t char16_t char32_t compl concept consteval constinit const_cast ' +
  'co_await co_return co_yield decltype delete dynamic_cast explicit export friend mutable new noexcept not not_eq ' +
  'operator or or_eq private protected public reinterpret_cast requires static_cast this throw try typeid typename using virtual wchar_t xor xor_eq'
).split(/\s+/)]);
export function isCKeyword(name) {
  return C_KEYWORDS.has(name);
}

export function isReservedIdentifier(name) {
  return DISPLAY_RESERVED.has(name);
}

// REG-VAR-ALIAS (tests/decompiler/decompile-engine-field.test.mjs): 'delete'
// and 64 ASCII bytes cannot be used as aliases. The native 64-byte field
// includes a NUL. This grammar is ASCII, so code units equal UTF-8 bytes.
export function isPseudocodeVarName(name) {
  return typeof name === 'string' && name.length <= 63 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !DISPLAY_RESERVED.has(name);
}
