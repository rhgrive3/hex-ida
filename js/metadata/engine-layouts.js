// @ts-check
import { SYM_DEFINED } from '../symbols.js';

function declaration(name, index = null) {
  return { name, index, fields: [], layouts: [] };
}

export function engineTypes({ meta, records, nativeNames }, debugTypes) {
  const types = new Map(), owners = new Map();
  if (meta) {
    for (const cls of meta.classes) {
      const entry = declaration(cls.full, cls.index);
      types.set(cls.index, entry);
      owners.set(cls.name, owners.has(cls.name) ? null : entry);
    }
    for (const field of meta.fields ?? []) types.get(field.classIndex)?.fields.push(field);
  } else if (nativeNames) {
    for (const name of nativeNames) types.set(name, declaration(name));
  } else {
    for (const { name, kind, descriptor } of records) {
      // PR10226: package registrations and unresolved owner boundaries
      // provide no type identity (metadata-engine-bindings.test.mjs).
      if (descriptor.origin !== 'uht-symbol' || kind === 'module') continue;
      if ((kind === 'field' || kind === 'method') && !name.includes('::')) continue;
      const [owner, member] = name.split('::');
      if (!types.has(owner)) types.set(owner, declaration(owner));
      if (kind === 'field') types.get(owner).fields.push({ name: member });
    }
  }

  // ENGINE-LAYOUT (tests/metadata-engine-bindings.test.mjs): two namespaces
  // can both define Player. Never attach Player_t<hash> to both of them.
  const seen = new Set();
  for (const def of debugTypes?.values() ?? []) {
    if (!def || seen.has(def) || !Number.isSafeInteger(def.byteSize) || def.byteSize <= 0) continue;
    seen.add(def);
    const generated = meta && /^(.+)_t[0-9a-f]{40}(?:_StaticFields)?$/i.exec(def.name);
    const entry = meta ? generated && owners.get(generated[1]) : types.get(def.name);
    if (!entry) continue;
    const fields = [];
    for (const field of def.fields) {
      if (!Number.isSafeInteger(field.offset) || field.offset < 0 || field.offset >= def.byteSize) continue;
      if (field.size != null && (!Number.isSafeInteger(field.size) || field.size < 0 || field.offset + field.size > def.byteSize)) continue;
      fields.push(field);
    }
    entry.layouts.push({ source: def.source ?? 'DWARF', name: def.name, byteSize: def.byteSize, fields });
  }
  return [...types.values()];
}

const primitives = ['?', 'void', 'bool', 'char', 'sbyte', 'byte', 'short', 'ushort', 'int', 'uint',
  'long', 'ulong', 'float', 'double', 'string'];

// IL2CPP-TABLES (tests/metadata-engine-bindings.test.mjs). Use the two
// independent type counts and named tables from 64-bit MetadataRegistration.
// A data pointer, a metadata index and an instance offset are distinct.
export function unityRegistration(symbols) {
  const tables = new Map();
  for (let i = 0; i < symbols.names.length; i++) {
    const match = /^_?g_(MetadataRegistration|FieldOffsetTable|Il2CppTypeDefinitionSizesTable|Il2CppTypeTable)$/.exec(symbols.names[i]);
    if (!match || symbols.kinds[i] !== SYM_DEFINED) continue;
    const addr = symbols.addrs[i];
    if (tables.has(match[1]) && tables.get(match[1]) !== addr) return null;
    tables.set(match[1], addr);
  }
  return tables.size === 4 ? tables : null;
}

export async function unityLayout(entry, meta, tables, regions, read, signal) {
  if (!tables || entry.index == null || entry.fields.length > 4096) return null;
  async function data(addr, size) {
    signal?.throwIfAborted();
    if (!addr || !regions.some(r => !r.exec && !r.zerofill && addr >= r.vmAddr && addr + BigInt(size) <= r.vmAddr + r.size)) return null;
    const bytes = await read(addr, size);
    if (bytes?.byteLength !== size) return null;
    return new DataView(bytes.buffer, bytes.byteOffset, size);
  }
  const reg = await data(tables.get('MetadataRegistration'), 112);
  if (!reg) return null;
  const count = meta.classes.length;
  const table = n => reg.getBigUint64(n * 16 + 8, true);
  const length = n => reg.getUint32(n * 16, true);
  if (length(5) !== count || length(6) !== count ||
      table(5) !== tables.get('FieldOffsetTable') || table(6) !== tables.get('Il2CppTypeDefinitionSizesTable') ||
      table(3) !== tables.get('Il2CppTypeTable')) return null;
  async function record(slot, index, size) {
    if (index < 0 || index >= length(slot)) return null;
    const pointer = await data(table(slot) + BigInt(index) * 8n, 8);
    return pointer && data(pointer.getBigUint64(0, true), size);
  }
  const sizes = await record(6, entry.index, 16);
  if (!sizes) return null;
  const byteSize = sizes.getUint32(0, true), staticSize = sizes.getUint32(8, true);
  if (!byteSize || byteSize === 0xffffffff) return null;
  const fields = [];
  if (entry.fields.length) {
    const offsets = await record(5, entry.index, 4 * entry.fields.length);
    if (!offsets) return null;
    const cache = new Map();
    for (const [i, field] of entry.fields.entries()) {
      if (!cache.has(field.typeIndex)) cache.set(field.typeIndex, await record(3, field.typeIndex, 12));
      const type = cache.get(field.typeIndex);
      if (!type) return null;
      const attrs = type.getUint16(8, true), kind = type.getUint8(10);
      const isStatic = !!(attrs & 16), literal = !!(attrs & 64);
      const offset = offsets.getInt32(4 * i, true);
      if (!literal && offset >= (isStatic ? staticSize : byteSize)) return null;
      const cls = kind === 17 || kind === 18 ? meta.classes[type.getInt32(0, true)] : null;
      fields.push({ name: field.name, type: primitives[kind] ?? cls?.full ?? field.type ?? '#' + field.typeIndex,
        storage: literal ? 'const' : isStatic ? 'static' : 'instance', offset: literal || offset < 0 ? null : offset });
    }
  }
  return { source: 'IL2CPP MetadataRegistration', name: entry.name, byteSize, staticSize, fields };
}
