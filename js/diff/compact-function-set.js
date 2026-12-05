export const COMPACT_DIFF_FUNCTION_SET_SCHEMA = 'hex.diff.compact-function-set/v1';
export const SYMMETRIC_DIFF_PROFILE = 'symmetric-symbol-fast/v1';

// Preserve legacy numeric input compatibility, but never publish fractional or
// negative array lengths. Clamp to the actual column length before allocation.
function boundedFunctionCount(value, maximum) {
  const count = Number(value);
  return Number.isNaN(count) ? 0 : Math.min(maximum, Math.max(0, Math.floor(count)));
}

const MAX_U64_ADDRESS = 0xffffffffffffffffn;

function canonicalAddressKey(value) {
  let address;
  if (typeof value === 'bigint') address = value;
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null;
    address = BigInt(value);
  } else if (typeof value === 'string') {
    const text = value.trim();
    const isHex = /^0[xX][0-9a-fA-F]+$/.test(text);
    const isDecimal = /^[0-9]+$/.test(text);
    if ((!isHex && !isDecimal) || text.length > 66) return null;
    try { address = BigInt(text); } catch { return null; }
  } else return null;
  if (address < 0n || address > MAX_U64_ADDRESS) return null;
  return address.toString();
}

function symbolColumns(addresses, names) {
  assertColumnNotDetached(addresses);
  const addressColumn = Array.isArray(addresses) || (ArrayBuffer.isView(addresses) && typeof addresses.length === 'number') ? addresses : [];
  const nameColumn = Array.isArray(names) ? names : [];
  const count = Math.min(addressColumn.length, nameColumn.length);
  let malformed = false;
  for (let i = 0; i < count; i++) {
    if (canonicalAddressKey(addressColumn[i]) == null || typeof nameColumn[i] !== 'string') { malformed = true; break; }
  }
  if (!malformed) return { addresses:addressColumn, names:nameColumn, count };
  const safeAddresses = [], safeNames = [];
  for (let i = 0; i < count; i++) {
    if (canonicalAddressKey(addressColumn[i]) == null || typeof nameColumn[i] !== 'string') continue;
    safeAddresses.push(addressColumn[i]);
    safeNames.push(nameColumn[i]);
  }
  return { addresses:safeAddresses, names:safeNames, count:safeAddresses.length };
}

function isDetachedArrayBuffer(buf) {
  if (!buf || typeof buf !== 'object') return false;
  if (buf.detached === true) return true;
  if (buf instanceof ArrayBuffer && buf.byteLength === 0) {
    try { buf.slice(0, 0); } catch { return true; }
  }
  return false;
}

function assertColumnNotDetached(column) {
  if (column instanceof ArrayBuffer && isDetachedArrayBuffer(column)) {
    throw new TypeError('diff-detached-array-buffer');
  }
  if (ArrayBuffer.isView(column) && isDetachedArrayBuffer(column.buffer)) {
    throw new TypeError('diff-detached-array-buffer');
  }
}

function snapshotColumn(column) {
  assertColumnNotDetached(column);
  if (ArrayBuffer.isView(column) && typeof column.length === 'number') return column.slice();
  if (Array.isArray(column)) return Object.freeze(column.slice());
  return Object.freeze([]);
}

export function createCompactFunctionSet(symbols, architecture, limit = 350000) {
  const rawFunctions = snapshotColumn(symbols?.funcs || []);
  const total = Number(rawFunctions.length || 0);
  let hasInvalid = false;
  for (let i = 0; i < total; i++) {
    if (canonicalAddressKey(rawFunctions[i]) == null) { hasInvalid = true; break; }
  }
  let functionAddresses = rawFunctions;
  if (hasInvalid) {
    const safeFunctions = [];
    for (let i = 0; i < total; i++) {
      if (canonicalAddressKey(rawFunctions[i]) != null) safeFunctions.push(rawFunctions[i]);
    }
    functionAddresses = Object.freeze(safeFunctions);
  }
  const count = boundedFunctionCount(limit, functionAddresses.length);
  const symbolsForIdentity = symbolColumns(symbols?.addrs, symbols?.names);
  return Object.freeze({
    schema: COMPACT_DIFF_FUNCTION_SET_SCHEMA,
    evidenceProfile: SYMMETRIC_DIFF_PROFILE,
    architecture: String(architecture || 'unknown').toLowerCase(),
    functionAddresses,
    symbolAddresses: snapshotColumn(symbolsForIdentity.addresses),
    symbolNames: snapshotColumn(symbolsForIdentity.names),
    count,
    total,
    complete: !hasInvalid && count === total && symbols?.functionStartsComplete === true,
    truncationReason: hasInvalid
      ? 'invalid-function-entry'
      : count < total
        ? 'function-budget'
        : symbols?.functionStartsComplete === true ? null : 'function-discovery-incomplete',
  });
}

export function materializeCompactFunctionSet(input) {
  assertColumnNotDetached(input);
  if (input?.schema !== COMPACT_DIFF_FUNCTION_SET_SCHEMA) return input || [];
  assertColumnNotDetached(input.functionAddresses);
  assertColumnNotDetached(input.symbolAddresses);
  const functions = input.functionAddresses || [];
  const count = boundedFunctionCount(input.count, functions.length);
  const symbolsForIdentity = symbolColumns(input.symbolAddresses, input.symbolNames);
  const names = new Map();
  for (let i = 0; i < symbolsForIdentity.count; i++) {
    const rawName = symbolsForIdentity.names[i];
    const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
    const key = canonicalAddressKey(symbolsForIdentity.addresses[i]);
    if (key != null && trimmed && !names.has(key)) names.set(key, rawName);
  }
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const address = functions[i];
    const next = i + 1 < functions.length ? functions[i + 1] : null;
    const addrKey = canonicalAddressKey(address);
    const nextKey = next != null ? canonicalAddressKey(next) : null;
    const addrBig = addrKey != null ? BigInt(addrKey) : null;
    const nextBig = nextKey != null ? BigInt(nextKey) : null;
    const diff = addrBig != null && nextBig != null && nextBig > addrBig ? (nextBig - addrBig) : 0n;
    out[i] = {
      address,
      name: names.get(addrKey) || null,
      size: diff > 0n && diff <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(diff) : 0,
      architecture: input.architecture,
      strings: [], calls: [], imports: [], semantic: { writes: [], thresholds: [] }, fieldAccessShape: [],
      evidenceProfile: input.evidenceProfile,
    };
  }
  return out;
}

export function demoteLowInformationAbsenceClaims(result) {
  const demoted = [];
  for (const change of result?.deleted || []) demoted.push({ ...change, status:'unresolved', changeType:'unresolved', confidence:0, reason:'low-information-symmetric-profile', side:'before' });
  for (const change of result?.new || []) demoted.push({ ...change, status:'unresolved', changeType:'unresolved', confidence:0, reason:'low-information-symmetric-profile', side:'after' });
  if (!demoted.length) return result;
  const keep = (result.changes || []).filter((change) => change.changeType !== 'deleted' && change.changeType !== 'new');
  return {
    ...result,
    deleted: [],
    new: [],
    unresolved: [...(result.unresolved || []), ...demoted],
    changes: [...keep, ...demoted].sort((a, b) => {
      const keyA = canonicalAddressKey(a.before?.address ?? a.after?.address);
      const keyB = canonicalAddressKey(b.before?.address ?? b.after?.address);
      const x = keyA != null ? BigInt(keyA) : 0n;
      const y = keyB != null ? BigInt(keyB) : 0n;
      return x < y ? -1 : x > y ? 1 : 0;
    }),
  };
}
