/* Source-provenance helpers shared by the decompiler UI and regression tests. */

function asBigInt(value) {
  // #9993: an unsafe numeric address is already rounded and cannot be exact provenance.
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && value.trim()) {
    try { return BigInt(value.trim()); } catch { return null; }
  }
  return null;
}

function asRowInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isSafeInteger(n) && BigInt(n) === value ? n : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function uniqueSortedBigInts(values) {
  const byText = new Map();
  for (const value of values || []) {
    const n = asBigInt(value);
    if (n != null) byText.set(n.toString(), n);
  }
  return [...byText.values()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

export function decompilerSourceAddresses(line) {
  const source = line?.source?.addresses;
  const values = Array.isArray(source) && source.length ? source : (line?.addr != null ? [line.addr] : []);
  return uniqueSortedBigInts(values);
}

export function decompilerSourceRows(line) {
  const source = line?.source?.rows;
  const values = Array.isArray(source) && source.length ? source : (line?.row != null ? [line.row] : []);
  return [...new Set(values.map(asRowInt).filter((n) => n !== null))].sort((a, b) => a - b);
}

// #10172: WASM rows can be function-relative, while viewer rows are
// region-relative. An explicit address must never be rebound by row number.
export function indexDecompilerInstructions(instructions) {
  const byAddress = new Map();
  const byRow = new Map();
  for (const insn of instructions) {
    const address = asBigInt(insn.address);
    const row = asRowInt(insn.row);
    if (address != null) byAddress.set(address, byAddress.has(address) ? null : insn);
    if (row != null) byRow.set(row, byRow.has(row) ? null : insn);
  }
  return (line) => {
    if (line?.source?.addresses?.length || line?.addr != null) {
      return decompilerSourceAddresses(line).map(address => byAddress.get(address)).filter(Boolean);
    }
    return decompilerSourceRows(line).map(row => byRow.get(row)).filter(Boolean);
  };
}

export function primaryDecompilerAddress(line) {
  return decompilerSourceAddresses(line)[0] ?? null;
}

export function groupDecompilerAddresses(lineOrAddresses, step = 4n) {
  const stepBig = BigInt(step);
  const addresses = Array.isArray(lineOrAddresses)
    ? uniqueSortedBigInts(lineOrAddresses)
    : decompilerSourceAddresses(lineOrAddresses);
  const groups = [];
  for (const address of addresses) {
    const last = groups[groups.length - 1];
    if (last && address === last.end + stepBig) last.end = address;
    else groups.push({ start: address, end: address });
  }
  return groups;
}

function hex(address, digits = 0, prefix = '') {
  const value = BigInt(address);
  const negative = value < 0n;
  const body = (negative ? -value : value).toString(16).toUpperCase();
  // `digits` is the compact display's minimum width.  It must not turn into
  // a maximum width: dropping significant high bits aliases distinct source
  // instructions in the gutter.
  const visible = digits > 0 ? body.padStart(digits, '0') : body;
  return (negative ? '-' : '') + prefix + visible;
}

function groupText(group, { digits = 6, prefix = '' } = {}) {
  const start = hex(group.start, digits, prefix);
  if (group.start === group.end) return start;
  return `${start}–${hex(group.end, digits, prefix)}`;
}

/** Compact, exact source ownership for the left gutter. Sparse ranges stay sparse. */
export function formatDecompilerSource(line, { digits = 6, maxGroups = 3 } = {}) {
  const groups = groupDecompilerAddresses(line);
  if (!groups.length) return '';
  const shown = groups.slice(0, Math.max(1, maxGroups));
  let text = shown.map((g) => groupText(g, { digits })).join(' · ');
  if (groups.length > shown.length) text += ` · +${groups.length - shown.length}`;
  return text;
}

/** Full source address text for copy/inspection; no address is silently hidden. */
export function fullDecompilerSourceText(line) {
  return groupDecompilerAddresses(line).map((g) => groupText(g, { digits: 0, prefix: '0x' })).join(', ');
}

export function hasSingleDecompilerInstruction(line) {
  return decompilerSourceAddresses(line).length === 1 && decompilerSourceRows(line).length <= 1;
}
