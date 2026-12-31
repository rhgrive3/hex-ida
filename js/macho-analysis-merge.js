const U64_MAX = 0xffffffffffffffffn;

function namesOf(result) {
  if (Array.isArray(result?.names)) return result.names;
  if (typeof result?.names === 'string') return result.names ? result.names.split('\n') : [];
  return [];
}

function addressValue(value) {
  let address;
  if (typeof value === 'bigint') address = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) address = BigInt(value);
  else if (typeof value === 'string' && /^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(value)) {
    try { address = BigInt(value); } catch { return null; }
  } else return null;
  return address >= 0n && address <= U64_MAX ? address : null;
}

function byteValue(value, fallback = 0) {
  if (value == null) return fallback;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xff ? value : null;
}

function nameValue(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : null;
}

function stripTransfer(result) {
  if (!result || typeof result !== 'object' || !Object.hasOwn(result, '__transfer')) return result;
  const { __transfer: _transfer, ...rest } = result;
  return rest;
}

function truthFallback(reason) {
  return { source:'BinaryImage', normalized:true, complete:false, reasons:[String(reason || 'normalized-macho-analysis-unavailable')] };
}

export function markMachOSymbolTruthIncomplete(result, reason) {
  return { ...stripTransfer(result), symbolTruth: truthFallback(reason) };
}

function isAddressSequence(value) {
  return Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

export function mergeMachOAnalysisResults(legacy, normalized) {
  const hasLegacyAddrs = isAddressSequence(legacy?.addrs);
  const hasNormalizedAddrs = isAddressSequence(normalized?.addrs);
  if (!hasNormalizedAddrs) {
    if (hasLegacyAddrs) return markMachOSymbolTruthIncomplete(legacy, 'normalized-macho-analysis-unavailable');
    if (normalized == null && legacy == null) return null;
    const base = stripTransfer(normalized || legacy || {});
    return {
      ...base,
      addrs: new BigUint64Array(0),
      kinds: new Uint8Array(0),
      flags: new Uint8Array(0),
      names: [],
      nameProvenance: [],
      symbolCount: 0,
      symbolTruth: truthFallback(normalized?.addrs != null ? 'normalized-macho-symbol-record-invalid' : 'normalized-macho-analysis-unavailable'),
    };
  }
  const entries = new Map();
  let normalizedInvalid = false;
  const ingest = (result, authoritative) => {
    const names = namesOf(result);
    for (let i = 0; i < result.addrs.length; i++) {
      const addr = addressValue(result.addrs[i]);
      const name = nameValue(names[i]);
      const kind = byteValue(result.kinds?.[i]);
      const flag = byteValue(result.flags?.[i]);
      if (addr == null || name == null || kind == null || flag == null) {
        if (authoritative) normalizedInvalid = true;
        continue;
      }
      const key = addr.toString();
      const next = {
        addr, name, kind, flag, provenance:result.nameProvenance?.[i] || null,
      };
      const current = entries.get(key);
      if (!current) { entries.set(key, next); continue; }
      // PR10226: retain alias evidence across both symbol providers.
      const sharedAddress = current.provenance?.sharedAddress || next.provenance?.sharedAddress ||
        (current.kind === 0 && next.kind === 0 && current.name && name && current.name !== name);
      current.flag = (current.flag || 0) | (next.flag || 0);
      if (authoritative && next.name && (next.kind === 2 || !current.name || current.kind === 0)) {
        current.name = next.name; current.kind = next.kind; current.provenance = next.provenance;
      }
      if (sharedAddress) current.provenance = { ...current.provenance, sharedAddress:true };
    }
  };
  if (hasLegacyAddrs) ingest(legacy, false);
  ingest(normalized, true);
  const sorted = [...entries.values()].sort((a,b) => a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0);
  const addrs = new BigUint64Array(sorted.length), kinds = new Uint8Array(sorted.length), flags = new Uint8Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) { addrs[i] = sorted[i].addr; kinds[i] = sorted[i].kind; flags[i] = sorted[i].flag; }
  const dwarfExtra = {};
  if (normalized?.engineDwarfTypes instanceof Map) dwarfExtra.engineDwarfTypes = normalized.engineDwarfTypes;
  if (normalized?.dwarfTypes != null) dwarfExtra.dwarfTypes = normalized.dwarfTypes;
  else if (legacy?.dwarfTypes != null) dwarfExtra.dwarfTypes = legacy.dwarfTypes;
  if (normalized?.functionDwarfTypes != null) dwarfExtra.functionDwarfTypes = normalized.functionDwarfTypes;
  else if (legacy?.functionDwarfTypes != null) dwarfExtra.functionDwarfTypes = legacy.functionDwarfTypes;
  if (normalized?.dwarfGlobals != null) dwarfExtra.dwarfGlobals = normalized.dwarfGlobals;
  else if (legacy?.dwarfGlobals != null) dwarfExtra.dwarfGlobals = legacy.dwarfGlobals;
  if (normalized?.dwarfEnums != null) dwarfExtra.dwarfEnums = normalized.dwarfEnums;
  return {
    ...stripTransfer(hasLegacyAddrs ? legacy : normalized), ...dwarfExtra, addrs, kinds, flags, names:sorted.map((x)=>x.name), nameProvenance:sorted.map((x)=>x.provenance),
    funcPrototypes: { ...(legacy?.funcPrototypes || {}), ...(normalized?.funcPrototypes || {}) },
    symbolCount:sorted.length,
    symbolTruth:normalizedInvalid ? truthFallback('normalized-macho-symbol-record-invalid') : (normalized.symbolTruth || truthFallback('normalized-macho-completeness-unreported')),
  };
}
